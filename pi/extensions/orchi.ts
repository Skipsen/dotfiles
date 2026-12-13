/**
 * Orchi v2 - Dual-Phase Plan/Execute & Parallel Worker Orchestrator for Pi
 *
 * Modes:
 * - `shared` (default): Uses Pi's virtual model (`orchi/orchestrator`) to route
 *   Planner -> Executor in the same conversation with zero cold-start overhead.
 *   Planning runs read-only; `orchi_exit_plan_mode` hands off to the Executor;
 *   `orchi_hand_back`, error limits, turn budgets, and `requireReview` return
 *   control to the Planner. `orchi_worker` remains available for parallel or
 *   isolated research/verification tasks.
 * - `subprocess`: Master (Planner) runs in the main session and delegates to
 *   named, parallel-capable `orchi_worker` subprocesses with isolated contexts.
 *
 * Commands:
 *   /orchi                  Toggle Orchi mode on/off
 *   /orchi on|off           Enable or disable Orchi mode
 *   /orchi mode [m]         Switch between shared and subprocess modes
 *   /orchi plan             Force return to Plan phase (shared mode)
 *   /orchi config           Configure models, thinking levels, and guardrails
 *   /orchi status           Show configuration, phase, and worker sessions
 *   /orchi reset [name]     Clear one or all worker sessions and files
 */

import {
	type AssistantMessage,
	type Message,
	type Model,
	type ThinkingLevel,
	Type,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ModelRoute,
	type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const AGENT_DIR = join(homedir(), ".pi", "agent");
const CONFIG_PATH = join(AGENT_DIR, "orchi-config.json");
const WORKER_SESSIONS_DIR = join(AGENT_DIR, "orchi-sessions");
const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const CONTEXT_WARN_RATIO = 0.7;

const VIRTUAL_PROVIDER = "orchi";
const VIRTUAL_MODEL_ID = "orchestrator";
const ORCHI_TOOLS = ["orchi_exit_plan_mode", "orchi_hand_back", "orchi_worker"] as const;
const ORCHI_TOOLS_SET = new Set<string>(ORCHI_TOOLS);
const PLAN_DISABLED_TOOLS = new Set<string>(["edit", "write"]);
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type OrchiMode = "shared" | "subprocess";
type SharedPhase = "plan" | "execute";

interface ModelRef {
	provider: string;
	id: string;
}

interface OrchiConfig {
	mode: OrchiMode;
	planner?: ModelRef;
	worker?: ModelRef;
	plannerThinking: ThinkingLevel;
	workerThinking: ThinkingLevel;
	readOnlyPlanMode: boolean;
	escalateAfterErrors: number;
	maxExecuteTurns: number;
	maxWorkerTurns: number;
	previousModel?: ModelRef;
}

interface OrchiRouteState {
	phase: SharedPhase;
}

interface WorkerSessionState {
	sessionFile: string;
	model: ModelRef;
	contextTokens: number;
	contextWindow: number;
	totalTurns: number;
	lastSummary: string;
}

interface OrchiSessionEntry {
	enabled: boolean;
	mode?: OrchiMode;
	sharedPhase?: SharedPhase;
	requireFinalReview?: boolean;
	executeTurnBudget?: number;
	executeTurns?: number;
	consecutiveToolErrors?: number;
	toolsBeforeOrchi?: string[];
	workerSessions?: Record<string, WorkerSessionState>;
	/** Legacy single-worker field migrated on restore. */
	workerSession?: WorkerSessionState;
}

interface WorkerRunResult {
	exitCode: number | null;
	finalText: string;
	turns: number;
	contextTokens: number;
	usage: Usage;
	stopReason?: string;
	errorMessage?: string;
	stderr: string;
	toolCalls: string[];
	aborted: boolean;
	escalated: boolean;
	escalationReason?: string;
}

const DEFAULT_CONFIG: OrchiConfig = {
	mode: "shared",
	plannerThinking: "high",
	workerThinking: "medium",
	readOnlyPlanMode: true,
	escalateAfterErrors: 2,
	maxExecuteTurns: 15,
	maxWorkerTurns: 20,
};

function loadConfig(): OrchiConfig {
	if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
	try {
		const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<OrchiConfig>;
		return { ...DEFAULT_CONFIG, ...raw };
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function saveConfig(config: OrchiConfig): void {
	mkdirSync(dirname(CONFIG_PATH), { recursive: true });
	writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
}

function formatModelRef(ref?: ModelRef): string {
	return ref ? `${ref.provider}/${ref.id}` : "(not set)";
}

function formatContextUsage(tokens: number, windowSize: number): string {
	if (windowSize <= 0) return `${tokens.toLocaleString("en-US")} tokens`;
	const pct = ((tokens / windowSize) * 100).toFixed(1);
	return `${tokens.toLocaleString("en-US")} / ${windowSize.toLocaleString("en-US")} (${pct}%)`;
}

function sanitizeWorkerName(raw?: string): string {
	const cleaned = (raw ?? "default").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
	return cleaned || "default";
}

function createWorkerSessionPath(workerName: string): string {
	mkdirSync(WORKER_SESSIONS_DIR, { recursive: true });
	const rand = Math.random().toString(36).slice(2, 8);
	return join(WORKER_SESSIONS_DIR, `worker-${workerName}-${Date.now()}-${rand}.jsonl`);
}

function createEmptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

function addAssistantUsage(target: Usage, delta: Usage): void {
	target.input += delta.input;
	target.output += delta.output;
	target.cacheRead += delta.cacheRead;
	target.cacheWrite += delta.cacheWrite;
	if (delta.totalTokens > 0) target.totalTokens = delta.totalTokens;
	target.cost.input += delta.cost.input;
	target.cost.output += delta.cost.output;
	target.cost.cacheRead += delta.cost.cacheRead;
	target.cost.cacheWrite += delta.cost.cacheWrite;
	target.cost.total += delta.cost.total;
}

const DESTRUCTIVE_BASH_PATTERNS: RegExp[] = [
	/\b(rm|rmdir|mv|cp|mkdir|touch|chmod|chown|chgrp|ln|tee|truncate|dd|shred|install)\b/i,
	/\bsed\s+(-[a-zA-Z]*i|--in-place)/i,
	/\bperl\s+.*-[a-zA-Z]*i/i,
	/(^|[^<])>(?!>)/,
	/>>/,
	/\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|clean|stash|cherry-pick|revert|tag|init|clone|am|apply|branch\s+-[dDmM])\b/i,
	/\b(npm|yarn|pnpm|bun)\s+(install|i|add|remove|uninstall|update|ci|link|publish)\b/i,
	/\b(pip|pip3|uv\s+pip)\s+(install|uninstall)\b/i,
	/\b(apt|apt-get|dpkg|snap|brew)\s+(install|remove|purge|update|upgrade)\b/i,
	/\b(sudo|su|kill|pkill|killall|reboot|shutdown)\b/i,
	/\bsystemctl\s+(start|stop|restart|enable|disable)\b/i,
	/\b(vi|vim|nvim|nano|emacs|code|subl)\b/i,
];

const SAFE_SEGMENT_PATTERNS: RegExp[] = [
	/^(cat|head|tail|less|more|grep|rg|find|fd|ls|ll|eza|pwd|echo|printf|wc|sort|uniq|diff|file|stat|du|df|tree|which|whereis|type|env|printenv|uname|whoami|id|date|uptime|ps|free|jq|bat|awk|cut|tr|xargs|true|false|test|\[)\b/,
	/^sed\s+-n\b/,
	/^git\s+(status|log|diff|show|branch|remote|rev-parse|ls-files|ls-tree|cat-file|config\s+--get)\b/i,
	/^npm\s+(list|ls|view|info|search|outdated|audit|test)\b/i,
	/^npm\s+run\s+(test|lint|check|typecheck|build)\b/i,
	/^npx\s+(tsc\s+--noEmit|vitest|jest|eslint)\b/i,
	/^node\s+--version\b/i,
	/^python3?\s+(--version|-m\s+(pytest|unittest|py_compile))\b/i,
	/^pytest\b/i,
	/^cargo\s+(check|test|clippy|metadata)\b/i,
	/^go\s+(test|vet|list|version)\b/i,
	/^make\s+(test|check)\b/i,
];

/**
 * Checks whether a bash command is safe for read-only plan mode.
 * Benign stderr/dev-null redirections are stripped before checking redirections,
 * and every chained/piped segment must match an allowlisted read-only command.
 */
export function isSafeReadOnlyCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;

	const normalized = trimmed
		.replace(/\b[12]?>\s*\/dev\/null\b/g, "")
		.replace(/\b2>&1\b/g, "")
		.replace(/\b1>&2\b/g, "");

	if (DESTRUCTIVE_BASH_PATTERNS.some((pattern) => pattern.test(normalized))) {
		return false;
	}

	const segments = normalized
		.split(/&&|\|\||;|\|/)
		.map((s) => s.trim())
		.filter(Boolean);

	if (segments.length === 0) return false;

	return segments.every((segment) => {
		const withoutEnv = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "");
		return SAFE_SEGMENT_PATTERNS.some((pattern) => pattern.test(withoutEnv));
	});
}

/**
 * Converts cross-provider `model` `functionCall` turns that lack a Gemini `thoughtSignature`
 * (and their corresponding `user` `functionResponse` parts) into plain `text` parts so
 * Gemini 3/4 does not reject them with 400 `INVALID_ARGUMENT`, while leaving signed Gemini
 * turns untouched.
 */
export function sanitizeGeminiUnsignedToolCalls(payload: unknown): unknown | undefined {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as Record<string, unknown>;
	if (!Array.isArray(record.contents)) return undefined;

	let patched = false;
	const convertedCallIds = new Set<string>();
	let previousModelTurnConverted = false;

	const nextContents = record.contents.map((entry) => {
		if (!entry || typeof entry !== "object") {
			previousModelTurnConverted = false;
			return entry;
		}
		const content = entry as { role?: unknown; parts?: unknown };

		if (content.role === "model" && Array.isArray(content.parts)) {
			previousModelTurnConverted = false;
			let hasFunctionCall = false;
			let hasSignature = false;

			for (const part of content.parts) {
				if (!part || typeof part !== "object") continue;
				const partObj = part as { functionCall?: unknown; thoughtSignature?: unknown };
				if (partObj.functionCall) {
					hasFunctionCall = true;
					if (typeof partObj.thoughtSignature === "string" && partObj.thoughtSignature.length > 0) {
						hasSignature = true;
						break;
					}
				}
			}

			if (!hasFunctionCall || hasSignature) return entry;

			patched = true;
			previousModelTurnConverted = true;
			const nextParts = content.parts.map((part) => {
				if (!part || typeof part !== "object") return part;
				const partObj = part as { functionCall?: { id?: unknown; name?: unknown; args?: unknown } };
				if (!partObj.functionCall) return part;

				const fc = partObj.functionCall;
				if (typeof fc.id === "string" && fc.id.length > 0) {
					convertedCallIds.add(fc.id);
				}

				const name = typeof fc.name === "string" && fc.name ? fc.name : "tool";
				if (name === "orchi_exit_plan_mode") {
					return { text: "[Called tool orchi_exit_plan_mode]" };
				}

				let argsJson = "{}";
				try {
					argsJson = JSON.stringify(fc.args ?? {});
				} catch {
					argsJson = String(fc.args ?? "{}");
				}
				if (argsJson.length > 4000) {
					argsJson = `${argsJson.slice(0, 4000)}... [truncated]`;
				}
				return { text: `[Called tool ${name}: ${argsJson}]` };
			});

			return { ...content, parts: nextParts };
		}

		if (content.role === "user" && Array.isArray(content.parts)) {
			let userPatched = false;
			const nextParts: unknown[] = [];

			for (const part of content.parts) {
				if (!part || typeof part !== "object") {
					nextParts.push(part);
					continue;
				}
				const partObj = part as {
					functionResponse?: {
						id?: unknown;
						name?: unknown;
						response?: { output?: unknown; error?: unknown };
						parts?: unknown;
					};
				};
				const fr = partObj.functionResponse;
				const matchesConverted =
					Boolean(fr) &&
					(previousModelTurnConverted || (typeof fr?.id === "string" && convertedCallIds.has(fr.id)));

				if (!fr || !matchesConverted) {
					nextParts.push(part);
					continue;
				}

				userPatched = true;
				patched = true;
				const name = typeof fr.name === "string" && fr.name ? fr.name : "tool";
				const resp = fr.response;
				const isError = resp !== undefined && "error" in resp && resp.error !== undefined;
				const rawBody = isError ? resp?.error : resp?.output;
				let body = "";
				if (typeof rawBody === "string") {
					body = rawBody;
				} else if (rawBody !== undefined) {
					try {
						body = JSON.stringify(rawBody);
					} catch {
						body = String(rawBody);
					}
				}
				nextParts.push({ text: `[Tool result for ${name}${isError ? " (error)" : ""}]:\n${body}` });

				if (Array.isArray(fr.parts)) {
					for (const subPart of fr.parts) {
						if (subPart && typeof subPart === "object" && "inlineData" in subPart) {
							nextParts.push(subPart);
						}
					}
				}
			}

			previousModelTurnConverted = false;
			return userPatched ? { ...content, parts: nextParts } : entry;
		}

		previousModelTurnConverted = false;
		return entry;
	});

	return patched ? { ...record, contents: nextContents } : undefined;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

function extractTextFromAssistant(msg: AssistantMessage): string {
	return msg.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function extractToolNamesFromAssistant(msg: AssistantMessage): string[] {
	return msg.content
		.filter((block): block is { type: "toolCall"; name: string } => block.type === "toolCall")
		.map((block) => block.name);
}

function isVirtualOrchiRef(ref?: ModelRef): boolean {
	return Boolean(ref && ref.provider === VIRTUAL_PROVIDER && ref.id === VIRTUAL_MODEL_ID);
}

function resolveConfiguredModel(ctx: ExtensionContext, ref: ModelRef | undefined, role: string): Model<any> {
	if (!ref) {
		throw new Error(`Orchi: ${role} model is not configured. Run /orchi config first.`);
	}
	if (isVirtualOrchiRef(ref)) {
		throw new Error(`Orchi: ${role} model cannot point to ${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID}.`);
	}
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	if (!model) {
		throw new Error(`Orchi: ${role} model ${ref.provider}/${ref.id} was not found in the catalog.`);
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		throw new Error(`Orchi: No credentials configured for ${ref.provider}/${ref.id}.`);
	}
	return model;
}

async function collectGitReviewSnapshot(pi: ExtensionAPI, cwd: string): Promise<string> {
	try {
		const statusRes = await pi.exec("git", ["status", "--short"], { cwd, timeout: 5000 });
		if (statusRes.code !== 0) {
			return "(Git review snapshot unavailable: not a git repository or git status failed.)";
		}
		const diffStatRes = await pi.exec("git", ["diff", "--stat"], { cwd, timeout: 5000 });
		const diffRes = await pi.exec("git", ["diff"], { cwd, timeout: 5000 });

		const statusText = statusRes.stdout.trim() || "(clean working tree)";
		const statText = diffStatRes.stdout.trim() || "(no unstaged diff)";
		const rawDiff = diffRes.stdout.trim();
		const diffText =
			rawDiff.length > 6000
				? `${rawDiff.slice(0, 6000)}\n... [diff truncated at 6000 chars]`
				: rawDiff;

		return [
			"--- Git Review Snapshot ---",
			`Status:\n${statusText}`,
			`Diff stat:\n${statText}`,
			diffText ? `Diff:\n${diffText}` : "",
		]
			.filter(Boolean)
			.join("\n\n");
	} catch (err) {
		return `(Git review snapshot failed: ${err instanceof Error ? err.message : String(err)})`;
	}
}

async function pickModelInteractive(
	ctx: ExtensionCommandContext,
	title: string,
	current?: ModelRef,
): Promise<ModelRef | undefined> {
	const available = ctx.modelRegistry.getAvailable().filter((m) => !isVirtualOrchiRef(m));
	const all = ctx.modelRegistry.getAll().filter((m) => !isVirtualOrchiRef(m));

	const MANUAL = "[Enter manually (provider/modelId)]";
	const SHOW_ALL = "[Show all catalog models (including without credentials)]";

	const formatChoice = (m: Model<any>) => {
		const mark = current && m.provider === current.provider && m.id === current.id ? " *" : "";
		return `${m.provider}/${m.id} (${m.name})${mark}`;
	};

	const availableChoices = available.map(formatChoice);
	const firstOptions = [...availableChoices, SHOW_ALL, MANUAL];

	let selected = await ctx.ui.select(`${title} (current: ${formatModelRef(current)})`, firstOptions);
	if (!selected) return undefined;

	if (selected === SHOW_ALL) {
		const allChoices = all.map(formatChoice);
		selected = await ctx.ui.select(`${title} - All Models`, [...allChoices, MANUAL]);
		if (!selected) return undefined;
	}

	if (selected === MANUAL) {
		const raw = await ctx.ui.input(
			`${title} - enter provider/modelId`,
			current ? `${current.provider}/${current.id}` : "google/gemini-...",
		);
		if (!raw) return undefined;
		const slash = raw.indexOf("/");
		if (slash <= 0 || slash === raw.length - 1) {
			ctx.ui.notify("Invalid format. Expected: provider/modelId", "error");
			return undefined;
		}
		return { provider: raw.slice(0, slash).trim(), id: raw.slice(slash + 1).trim() };
	}

	const spaceIdx = selected.indexOf(" (");
	const fullId = spaceIdx > 0 ? selected.slice(0, spaceIdx) : selected;
	const slash = fullId.indexOf("/");
	if (slash <= 0) return undefined;
	return { provider: fullId.slice(0, slash), id: fullId.slice(slash + 1) };
}

async function runConfigMenu(ctx: ExtensionCommandContext): Promise<void> {
	const cfg = loadConfig();

	while (true) {
		const options = [
			`1. Mode:                   ${cfg.mode}`,
			`2. Planner (Master):       ${formatModelRef(cfg.planner)}`,
			`3. Worker (Executor):      ${formatModelRef(cfg.worker)}`,
			`4. Planner Thinking:       ${cfg.plannerThinking}`,
			`5. Worker Thinking:        ${cfg.workerThinking}`,
			`6. Read-Only Plan Mode:    ${cfg.readOnlyPlanMode ? "on" : "off"}`,
			`7. Escalate After Errors:  ${cfg.escalateAfterErrors === 0 ? "off" : cfg.escalateAfterErrors}`,
			`8. Max Execute/Worker Turns: ${cfg.maxExecuteTurns} / ${cfg.maxWorkerTurns}`,
			"Done / Save",
		];

		const choice = await ctx.ui.select("Orchi Configuration", options);
		if (!choice || choice.startsWith("Done")) {
			saveConfig(cfg);
			ctx.ui.notify(
				`Orchi saved: mode=${cfg.mode}, Planner=${formatModelRef(cfg.planner)}, Worker=${formatModelRef(cfg.worker)}`,
				"info",
			);
			return;
		}

		if (choice.startsWith("1.")) {
			const selectedMode = await ctx.ui.select("Orchestration Mode", [
				"shared (Planner & Executor in one conversation via virtual model)",
				"subprocess (Master delegates to isolated worker subprocesses)",
			]);
			if (selectedMode) {
				cfg.mode = selectedMode.startsWith("shared") ? "shared" : "subprocess";
				saveConfig(cfg);
			}
		} else if (choice.startsWith("2.")) {
			const picked = await pickModelInteractive(ctx, "Select Planner (Master) model", cfg.planner);
			if (picked) {
				cfg.planner = picked;
				saveConfig(cfg);
			}
		} else if (choice.startsWith("3.")) {
			const picked = await pickModelInteractive(ctx, "Select Worker (Executor) model", cfg.worker);
			if (picked) {
				cfg.worker = picked;
				saveConfig(cfg);
			}
		} else if (choice.startsWith("4.")) {
			const level = await ctx.ui.select("Planner Thinking Level", THINKING_LEVELS);
			if (level && THINKING_LEVELS.includes(level as ThinkingLevel)) {
				cfg.plannerThinking = level as ThinkingLevel;
				saveConfig(cfg);
			}
		} else if (choice.startsWith("5.")) {
			const level = await ctx.ui.select("Worker Thinking Level", THINKING_LEVELS);
			if (level && THINKING_LEVELS.includes(level as ThinkingLevel)) {
				cfg.workerThinking = level as ThinkingLevel;
				saveConfig(cfg);
			}
		} else if (choice.startsWith("6.")) {
			cfg.readOnlyPlanMode = !cfg.readOnlyPlanMode;
			saveConfig(cfg);
		} else if (choice.startsWith("7.")) {
			const raw = await ctx.ui.input(
				"Consecutive tool errors before escalation (0 = disabled)",
				String(cfg.escalateAfterErrors),
			);
			if (raw !== undefined) {
				const parsed = Number.parseInt(raw.trim(), 10);
				if (!Number.isNaN(parsed) && parsed >= 0) {
					cfg.escalateAfterErrors = parsed;
					saveConfig(cfg);
				} else {
					ctx.ui.notify("Expected a non-negative integer.", "error");
				}
			}
		} else if (choice.startsWith("8.")) {
			const rawExec = await ctx.ui.input(
				"Max Execute turns in shared mode before [plan review] (0 = unlimited)",
				String(cfg.maxExecuteTurns),
			);
			if (rawExec !== undefined) {
				const parsed = Number.parseInt(rawExec.trim(), 10);
				if (!Number.isNaN(parsed) && parsed >= 0) {
					cfg.maxExecuteTurns = parsed;
				}
			}
			const rawWorker = await ctx.ui.input(
				"Max Worker turns per subprocess call (0 = unlimited)",
				String(cfg.maxWorkerTurns),
			);
			if (rawWorker !== undefined) {
				const parsed = Number.parseInt(rawWorker.trim(), 10);
				if (!Number.isNaN(parsed) && parsed >= 0) {
					cfg.maxWorkerTurns = parsed;
				}
			}
			saveConfig(cfg);
		}
	}
}

async function runWorkerSubprocess(options: {
	cwd: string;
	sessionFile: string;
	workerModel: Model<any>;
	thinkingLevel: ThinkingLevel;
	instructions: string;
	readOnly: boolean;
	escalateAfterErrors: number;
	maxTurns: number;
	signal?: AbortSignal;
	onProgress: (info: { turns: number; contextTokens: number; toolCalls: string[] }) => void;
}): Promise<WorkerRunResult> {
	const workerPromptLines = [
		"You are the Orchi Worker agent executing instructions from the Master (Planner).",
		options.readOnly
			? "- You are running in READ-ONLY mode. Inspect code/tests and report findings; do not modify files."
			: "- Implement the requested changes cleanly, run relevant checks/tests, and report concise results (files changed, test output).",
		"- If requirements are ambiguous, critical context is missing, or you are blocked on a design decision, STOP editing and start your final response with:",
		"  QUESTION_FOR_MASTER: <your specific question>",
	];

	const args = [
		"--mode",
		"json",
		"-p",
		"--session",
		options.sessionFile,
		"--model",
		`${options.workerModel.provider}/${options.workerModel.id}`,
		"--thinking",
		options.thinkingLevel,
		"--append-system-prompt",
		workerPromptLines.join("\n"),
	];

	if (options.readOnly) {
		args.push("--tools", "read,grep,find,ls,bash");
	}

	const invocation = getPiInvocation(args);

	return new Promise<WorkerRunResult>((resolve) => {
		const result: WorkerRunResult = {
			exitCode: null,
			finalText: "",
			turns: 0,
			contextTokens: 0,
			usage: createEmptyUsage(),
			stderr: "",
			toolCalls: [],
			aborted: false,
			escalated: false,
		};

		let buffer = "";
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let consecutiveToolErrors = 0;
		let proc: ReturnType<typeof spawn> | undefined;

		const terminateGracefully = () => {
			if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
			proc.kill("SIGTERM");
			if (!killTimer) {
				killTimer = setTimeout(() => {
					if (proc && proc.exitCode === null && proc.signalCode === null) {
						proc.kill("SIGKILL");
					}
				}, 5000);
			}
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let event: { type?: string; message?: Message };
			try {
				event = JSON.parse(line) as { type?: string; message?: Message };
			} catch {
				return;
			}
			if (event.type !== "message_end" || !event.message) return;

			if (event.message.role === "toolResult") {
				const isToolError = Boolean((event.message as { isError?: boolean }).isError);
				consecutiveToolErrors = isToolError ? consecutiveToolErrors + 1 : 0;
				if (options.escalateAfterErrors > 0 && consecutiveToolErrors >= options.escalateAfterErrors) {
					result.escalated = true;
					result.escalationReason = `Reached ${consecutiveToolErrors} consecutive tool errors`;
					terminateGracefully();
				}
				return;
			}

			if (event.message.role !== "assistant") return;

			const assistant = event.message as AssistantMessage;
			result.turns += 1;
			addAssistantUsage(result.usage, assistant.usage);
			if (assistant.usage.totalTokens > 0) {
				result.contextTokens = assistant.usage.totalTokens;
			}
			result.stopReason = assistant.stopReason;
			if (assistant.errorMessage) result.errorMessage = assistant.errorMessage;

			const text = extractTextFromAssistant(assistant);
			if (text) result.finalText = text;

			const calls = extractToolNamesFromAssistant(assistant);
			if (calls.length > 0) result.toolCalls.push(...calls);

			options.onProgress({
				turns: result.turns,
				contextTokens: result.contextTokens,
				toolCalls: result.toolCalls,
			});

			if (options.maxTurns > 0 && result.turns >= options.maxTurns && assistant.stopReason === "toolUse") {
				result.escalated = true;
				result.escalationReason = `Reached maxTurns limit (${options.maxTurns})`;
				terminateGracefully();
			}
		};

		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			if (killTimer) clearTimeout(killTimer);
			if (options.signal) options.signal.removeEventListener("abort", onAbort);
			result.exitCode = code;
			resolve(result);
		};

		const onAbort = () => {
			result.aborted = true;
			terminateGracefully();
		};

		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd: options.cwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, ORCHI_IS_WORKER: "1" },
			});
			proc.stdin?.write(options.instructions);
			proc.stdin?.end();
		} catch (error) {
			result.errorMessage = error instanceof Error ? error.message : String(error);
			finish(null);
			return;
		}

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		proc.stdout?.on("data", (chunk: Buffer) => {
			const lines = chunk.toString().split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});

		proc.stderr?.on("data", (chunk: Buffer) => {
			result.stderr += chunk.toString();
		});

		proc.on("close", (code) => {
			if (buffer.trim()) processLine(buffer);
			finish(code);
		});

		proc.on("error", (err) => {
			result.errorMessage = err.message;
			finish(null);
		});
	});
}

export default function orchiExtension(pi: ExtensionAPI) {
	if (process.env.ORCHI_IS_WORKER === "1") return;

	let orchiEnabled = false;
	let activeMode: OrchiMode = loadConfig().mode;
	let sharedPhase: SharedPhase = "plan";
	let requireFinalReview = false;
	let executeTurnBudget = 0;
	let executeTurns = 0;
	let consecutiveToolErrors = 0;
	let toolsBeforeOrchi: string[] | undefined;
	let workerSessions: Record<string, WorkerSessionState> = {};
	let internalModelSwitch = false;

	function persistState(): void {
		pi.appendEntry<OrchiSessionEntry>("orchi-state", {
			enabled: orchiEnabled,
			mode: activeMode,
			sharedPhase,
			requireFinalReview,
			executeTurnBudget,
			executeTurns,
			consecutiveToolErrors,
			toolsBeforeOrchi,
			workerSessions,
		});
	}

	function restoreState(ctx: ExtensionContext): void {
		const cfg = loadConfig();
		orchiEnabled = false;
		activeMode = cfg.mode;
		sharedPhase = "plan";
		requireFinalReview = false;
		executeTurnBudget = 0;
		executeTurns = 0;
		consecutiveToolErrors = 0;
		toolsBeforeOrchi = undefined;
		workerSessions = {};

		for (const entry of ctx.sessionManager.getBranch() as Array<Record<string, any>>) {
			if (entry.type === "custom" && entry.customType === "orchi-state" && entry.data) {
				const data = entry.data as OrchiSessionEntry;
				orchiEnabled = Boolean(data.enabled);
				activeMode = data.mode ?? cfg.mode;
				sharedPhase = data.sharedPhase ?? "plan";
				requireFinalReview = Boolean(data.requireFinalReview);
				executeTurnBudget = data.executeTurnBudget ?? 0;
				executeTurns = data.executeTurns ?? 0;
				consecutiveToolErrors = data.consecutiveToolErrors ?? 0;
				toolsBeforeOrchi = data.toolsBeforeOrchi;
				if (data.workerSessions) {
					workerSessions = { ...data.workerSessions };
				} else if (data.workerSession) {
					workerSessions = { default: data.workerSession };
				}
			}
		}
	}

	function pruneOldWorkerSessions(): void {
		if (!existsSync(WORKER_SESSIONS_DIR)) return;
		const activeFiles = new Set(Object.values(workerSessions).map((s) => s.sessionFile));
		const cutoff = Date.now() - SESSION_RETENTION_MS;
		try {
			for (const name of readdirSync(WORKER_SESSIONS_DIR)) {
				if (!name.endsWith(".jsonl")) continue;
				const fullPath = join(WORKER_SESSIONS_DIR, name);
				if (activeFiles.has(fullPath)) continue;
				try {
					if (statSync(fullPath).mtimeMs < cutoff) {
						unlinkSync(fullPath);
					}
				} catch {
					/* ignore individual file errors */
				}
			}
		} catch {
			/* ignore directory errors */
		}
	}

	function isReadOnlyActive(cfg: OrchiConfig): boolean {
		return orchiEnabled && cfg.readOnlyPlanMode && (activeMode === "subprocess" || sharedPhase === "plan");
	}

	function applyToolLoadout(): void {
		if (!orchiEnabled) {
			if (toolsBeforeOrchi !== undefined) {
				pi.setActiveTools(toolsBeforeOrchi.filter((t) => !ORCHI_TOOLS_SET.has(t)));
				toolsBeforeOrchi = undefined;
			} else {
				const current = pi.getActiveTools();
				if (current.some((t) => ORCHI_TOOLS_SET.has(t))) {
					pi.setActiveTools(current.filter((t) => !ORCHI_TOOLS_SET.has(t)));
				}
			}
			return;
		}

		if (toolsBeforeOrchi === undefined) {
			toolsBeforeOrchi = pi.getActiveTools().filter((t) => !ORCHI_TOOLS_SET.has(t));
		}

		const cfg = loadConfig();
		const base = [...toolsBeforeOrchi];
		let nextTools: string[];

		if (activeMode === "shared") {
			if (sharedPhase === "plan") {
				const filtered = cfg.readOnlyPlanMode
					? base.filter((t) => !PLAN_DISABLED_TOOLS.has(t))
					: base;
				nextTools = [...filtered, "orchi_exit_plan_mode", "orchi_worker"];
			} else {
				nextTools = [...base, "orchi_hand_back"];
			}
		} else {
			const filtered = cfg.readOnlyPlanMode
				? base.filter((t) => !PLAN_DISABLED_TOOLS.has(t))
				: base;
			nextTools = [...filtered, "orchi_worker"];
		}

		pi.setActiveTools([...new Set(nextTools)]);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!orchiEnabled) {
			ctx.ui.setStatus("orchi", undefined);
			return;
		}
		const cfg = loadConfig();
		const p = cfg.planner ? cfg.planner.id : "?";
		const w = cfg.worker ? cfg.worker.id : "?";
		const phaseTag = activeMode === "shared" ? `shared/${sharedPhase}` : "subprocess";
		const activeWorkers = Object.entries(workerSessions).filter(([, s]) => existsSync(s.sessionFile));
		let workerTag = "";
		if (activeWorkers.length === 1) {
			const [name, s] = activeWorkers[0];
			if (s.contextWindow > 0) {
				const pct = Math.round((s.contextTokens / s.contextWindow) * 100);
				workerTag = ` [${name}: ${pct}%]`;
			}
		} else if (activeWorkers.length > 1) {
			workerTag = ` [${activeWorkers.length} workers]`;
		}
		ctx.ui.setStatus("orchi", `orchi(${phaseTag}): ${p} -> ${w}${workerTag}`);
	}

	pi.registerVirtualModel<OrchiRouteState>({
		provider: VIRTUAL_PROVIDER,
		id: VIRTUAL_MODEL_ID,
		name: "Orchi (Plan -> Execute)",
		thinkingLevels: THINKING_LEVELS,
		contextWindow: 262_144,
		maxTokens: 32_768,
		input: ["text", "image"],
		route(request: ModelRouteRequest<OrchiRouteState>, ctx: ExtensionContext): ModelRoute<OrchiRouteState> {
			const cfg = loadConfig();

			const resolvePhysical = (ref: ModelRef | undefined, role: string): Model<any> => {
				if (!ref) throw new Error(`Orchi: ${role} model is not configured. Run /orchi config.`);
				if (isVirtualOrchiRef(ref)) {
					throw new Error(`Orchi: ${role} model cannot point to ${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID}.`);
				}
				const model = ctx.modelRegistry.find(ref.provider, ref.id);
				if (!model) throw new Error(`Orchi: ${role} model ${ref.provider}/${ref.id} not found.`);
				if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
					throw new Error(`Orchi: No credentials configured for ${ref.provider}/${ref.id}.`);
				}
				return model;
			};

			if (request.reason === "direct") {
				const model = cfg.worker ? resolvePhysical(cfg.worker, "Worker") : resolvePhysical(cfg.planner, "Planner");
				const thinkingLevel = cfg.worker ? cfg.workerThinking : cfg.plannerThinking;
				return { model, thinkingLevel };
			}

			if (request.reason === "retry" && request.failed) {
				return {
					model: request.failed.model,
					thinkingLevel: request.failed.thinkingLevel ?? cfg.plannerThinking,
					state: request.state,
				};
			}

			if (request.reason === "user") {
				sharedPhase = "plan";
				executeTurns = 0;
				consecutiveToolErrors = 0;
				requireFinalReview = false;
				applyToolLoadout();
				updateStatus(ctx);

				const plannerModel = resolvePhysical(cfg.planner, "Planner");
				const nextState = request.state?.phase === "plan" ? request.state : { phase: "plan" as const };
				return { model: plannerModel, thinkingLevel: cfg.plannerThinking, state: nextState };
			}

			if (sharedPhase === "execute") {
				const workerModel = resolvePhysical(cfg.worker, "Worker");
				const nextState = request.state?.phase === "execute" ? request.state : { phase: "execute" as const };
				return { model: workerModel, thinkingLevel: cfg.workerThinking, state: nextState };
			}

			const plannerModel = resolvePhysical(cfg.planner, "Planner");
			const nextState = request.state?.phase === "plan" ? request.state : { phase: "plan" as const };
			return { model: plannerModel, thinkingLevel: cfg.plannerThinking, state: nextState };
		},
	});

	const exitPlanModeTool = defineTool({
		name: "orchi_exit_plan_mode",
		label: "Exit Plan Mode",
		description:
			"Hand off a concrete execution plan to the Executor model in the same conversation. Switches out of read-only Plan Mode and enables edit/write tools.",
		defaultActive: false,
		parameters: Type.Object({
			plan: Type.String({
				description:
					"Complete execution hand-off: ordered steps, exact files/symbols, changes to make, verification commands & expected output, pitfalls, and a 'Re-plan if:' list.",
			}),
			requireReview: Type.Optional(
				Type.Boolean({
					description:
						"Set true to automatically capture git status/diff when execution finishes and return to the Planner with [plan review].",
				}),
			),
			reviewAfterTurns: Type.Optional(
				Type.Number({
					description:
						"Optional max execution turns before returning to the Planner for a [plan review] checkpoint (0 = unlimited).",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!orchiEnabled || activeMode !== "shared") {
				return {
					content: [{ type: "text", text: "orchi_exit_plan_mode is only available when Orchi is active in shared mode." }],
					details: { isError: true },
				};
			}

			const cfg = loadConfig();
			try {
				resolveConfiguredModel(ctx, cfg.worker, "Worker");
			} catch (err) {
				return {
					content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
					details: { isError: true },
				};
			}

			sharedPhase = "execute";
			requireFinalReview = Boolean(params.requireReview);
			executeTurns = 0;
			consecutiveToolErrors = 0;
			executeTurnBudget =
				params.reviewAfterTurns !== undefined
					? Math.max(0, Math.floor(params.reviewAfterTurns))
					: cfg.maxExecuteTurns;

			applyToolLoadout();
			persistState();
			updateStatus(ctx);

			const handoffText = [
				"Plan mode is off: this turn now runs on the Executor model.",
				"Carry out the plan below in order, verify every change as specified, and report what you did, what you ran, and what it showed.",
				"Call `orchi_hand_back` immediately if you hit a `Re-plan if:` trigger, need an unmade design decision, or get blocked.",
				"",
				"<plan>",
				params.plan,
				"</plan>",
			].join("\n");

			return {
				content: [{ type: "text", text: handoffText }],
				details: {
					phase: "execute",
					requireReview: requireFinalReview,
					reviewAfterTurns: executeTurnBudget,
				},
			};
		},
	});

	const handBackTool = defineTool({
		name: "orchi_hand_back",
		label: "Hand Back to Planner",
		description:
			"Return control from the Executor to the Planner model with a [plan review] report when blocked, needing a design decision, or hitting a 'Re-plan if:' condition.",
		defaultActive: false,
		parameters: Type.Object({
			reason: Type.Union([
				Type.Literal("decision_needed"),
				Type.Literal("replan_triggered"),
				Type.Literal("blocked"),
				Type.Literal("review_requested"),
			]),
			report: Type.String({
				description:
					"Concise status report: what is done, what was verified, what failed or triggered Re-plan if:, and the options or decision needed.",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!orchiEnabled || activeMode !== "shared") {
				return {
					content: [{ type: "text", text: "orchi_hand_back is only available when Orchi is active in shared mode." }],
					details: { isError: true },
				};
			}

			sharedPhase = "plan";
			consecutiveToolErrors = 0;
			applyToolLoadout();
			persistState();
			updateStatus(ctx);

			const text = [
				`[plan review] Control returned to Planner (reason: ${params.reason}).`,
				"",
				params.report,
				"",
				"Review the report above. Either call `orchi_exit_plan_mode` with updated/remaining steps or answer the user directly if the task is complete or blocked on user input.",
			].join("\n");

			return {
				content: [{ type: "text", text }],
				details: { phase: "plan", reason: params.reason },
			};
		},
	});

	const workerTool = defineTool({
		name: "orchi_worker",
		label: "Orchi Worker",
		description:
			"Delegate implementation, parallel codebase research, or independent verification to an isolated Worker subprocess. Use named `worker` slots for parallel/specialized workers and `readOnly: true` for safe reviewers/researchers.",
		defaultActive: false,
		executionMode: "parallel",
		parameters: Type.Object({
			mode: Type.Union([Type.Literal("new"), Type.Literal("reuse")], {
				description:
					"Use 'new' to start a clean Worker session (unrelated task, high context usage, or previous Worker stuck). Use 'reuse' to continue the named Worker slot with its existing context.",
			}),
			worker: Type.Optional(
				Type.String({
					description:
						"Optional named worker slot (e.g. 'impl', 'research', 'verifier'). Defaults to 'default'. Different names run in independent sessions.",
				}),
			),
			readOnly: Type.Optional(
				Type.Boolean({
					description:
						"Set true to restrict this worker to read-only tools (read, grep, find, ls, bash). Ideal for parallel exploration or independent verification.",
				}),
			),
			instructions: Type.String({
				description:
					"Clear, self-contained instructions for the Worker (or answer to QUESTION_FOR_MASTER when reusing).",
			}),
			requireReview: Type.Optional(
				Type.Boolean({
					description:
						"Set true to automatically capture `git status` and `git diff` after the Worker completes.",
				}),
			),
			maxTurns: Type.Optional(
				Type.Number({
					description:
						"Optional turn limit for this run before escalating back to Master (defaults to config maxWorkerTurns).",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!orchiEnabled) {
				return {
					content: [{ type: "text", text: "Orchi mode is currently disabled. Enable it with /orchi on." }],
					details: { isError: true },
				};
			}

			const cfg = loadConfig();
			let workerModel: Model<any>;
			try {
				workerModel = resolveConfiguredModel(ctx, cfg.worker, "Worker");
			} catch (err) {
				return {
					content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
					details: { isError: true },
				};
			}

			const workerName = sanitizeWorkerName(params.worker);
			const existing = workerSessions[workerName];
			const workerRef: ModelRef = { provider: workerModel.provider, id: workerModel.id };

			const sameWorkerModel =
				existing &&
				existing.model.provider === workerRef.provider &&
				existing.model.id === workerRef.id;

			const shouldCreateNew =
				params.mode === "new" || !existing || !existsSync(existing.sessionFile) || !sameWorkerModel;

			const effectiveMode: "new" | "reuse" = shouldCreateNew ? "new" : "reuse";
			const sessionFile = shouldCreateNew ? createWorkerSessionPath(workerName) : existing!.sessionFile;
			const previousTurns = shouldCreateNew ? 0 : existing!.totalTurns;
			const maxTurns =
				params.maxTurns !== undefined ? Math.max(0, Math.floor(params.maxTurns)) : cfg.maxWorkerTurns;

			const runResult = await runWorkerSubprocess({
				cwd: ctx.cwd,
				sessionFile,
				workerModel,
				thinkingLevel: cfg.workerThinking,
				instructions: params.instructions,
				readOnly: Boolean(params.readOnly),
				escalateAfterErrors: cfg.escalateAfterErrors,
				maxTurns,
				signal,
				onProgress(info) {
					const pct =
						workerModel.contextWindow > 0
							? ` (${((info.contextTokens / workerModel.contextWindow) * 100).toFixed(1)}% ctx)`
							: "";
					const recentTools = info.toolCalls.slice(-4).join(", ");
					onUpdate?.({
						content: [
							{
								type: "text",
								text: `Worker[${workerName}] (${workerModel.id}, ${effectiveMode}) - turn ${info.turns}${pct}${recentTools ? ` | tools: ${recentTools}` : ""}`,
							},
						],
						details: {
							worker: workerName,
							mode: effectiveMode,
							turns: info.turns,
							contextTokens: info.contextTokens,
						},
					});
				},
			});

			if (runResult.turns > 0) {
				pi.appendUsage({
					kind: "orchi-worker",
					provider: workerModel.provider,
					model: workerModel.id,
					usage: runResult.usage,
					note: `${workerName}:${effectiveMode}`,
				});
			}

			const effectiveContextTokens =
				runResult.contextTokens > 0 ? runResult.contextTokens : existing?.contextTokens ?? 0;

			const summarySnippet = (runResult.finalText || runResult.errorMessage || runResult.escalationReason || "")
				.replace(/\s+/g, " ")
				.slice(0, 180);

			workerSessions[workerName] = {
				sessionFile,
				model: workerRef,
				contextTokens: effectiveContextTokens,
				contextWindow: workerModel.contextWindow,
				totalTurns: previousTurns + runResult.turns,
				lastSummary: summarySnippet,
			};
			persistState();
			updateStatus(ctx);

			const contextRatio =
				workerModel.contextWindow > 0 ? effectiveContextTokens / workerModel.contextWindow : 0;
			const contextWarning =
				contextRatio >= CONTEXT_WARN_RATIO
					? `\nWARNING: Worker[${workerName}] context usage is high (${(contextRatio * 100).toFixed(1)}%). Prefer mode='new' for the next unrelated or large task.`
					: "";

			const questionMatch = runResult.finalText.match(/^\s*QUESTION_FOR_MASTER\s*:\s*(.+)/im);
			const questionCallout = questionMatch
				? `\nESCALATION / QUESTION FOR MASTER (${workerName}): ${questionMatch[1].trim()}\nAnswer via orchi_worker(worker="${workerName}", mode="reuse", ...).`
				: "";

			const escalationCallout = runResult.escalated
				? `\nESCALATION (${workerName}): ${runResult.escalationReason}. Review output and decide whether to retry with mode='new', adjust instructions, or handle directly.`
				: "";

			const gitSnapshot = params.requireReview ? `\n${await collectGitReviewSnapshot(pi, ctx.cwd)}` : "";

			const telemetry = [
				`--- Worker[${workerName}] Telemetry ---`,
				`Model: ${formatModelRef(workerRef)} | Mode: ${effectiveMode}${params.mode === "reuse" && effectiveMode === "new" ? " (fallback: no prior session)" : ""}${params.readOnly ? " | ReadOnly" : ""}`,
				`Context: ${formatContextUsage(effectiveContextTokens, workerModel.contextWindow)}`,
				`Turns (this run / session total): ${runResult.turns} / ${workerSessions[workerName].totalTurns}`,
				`Tokens: in=${runResult.usage.input} out=${runResult.usage.output} cacheR=${runResult.usage.cacheRead} cacheW=${runResult.usage.cacheWrite} | Cost: $${runResult.usage.cost.total.toFixed(4)}`,
				`Tools used: ${runResult.toolCalls.length > 0 ? runResult.toolCalls.join(", ") : "none"}`,
			].join("\n");

			const hasError =
				runResult.aborted ||
				runResult.escalated ||
				runResult.stopReason === "error" ||
				(runResult.exitCode !== null && runResult.exitCode !== 0);

			const bodyParts = [
				runResult.finalText || "(Worker produced no text output)",
				runResult.errorMessage ? `\nWorker Error: ${runResult.errorMessage}` : "",
				runResult.stderr.trim() && hasError ? `\nStderr:\n${runResult.stderr.trim().slice(0, 1500)}` : "",
				questionCallout,
				escalationCallout,
				contextWarning,
				gitSnapshot,
				`\n${telemetry}`,
			].filter(Boolean);

			return {
				content: [{ type: "text", text: bodyParts.join("\n") }],
				details: {
					isError: hasError,
					worker: workerName,
					mode: effectiveMode,
					sessionFile,
					contextTokens: effectiveContextTokens,
					contextWindow: workerModel.contextWindow,
					turns: runResult.turns,
					totalTurns: workerSessions[workerName].totalTurns,
					aborted: runResult.aborted,
					escalated: runResult.escalated,
					questionForMaster: questionMatch ? questionMatch[1].trim() : undefined,
				},
			};
		},
	});

	pi.registerTool(exitPlanModeTool);
	pi.registerTool(handBackTool);
	pi.registerTool(workerTool);

	pi.on("tool_result", (event) => {
		if (!ORCHI_TOOLS_SET.has(event.toolName)) return;
		const details = event.details as { isError?: boolean } | undefined;
		if (details?.isError) return { isError: true };
	});

	pi.on("before_provider_request", (event) => {
		if (!orchiEnabled || activeMode !== "shared") return;
		return sanitizeGeminiUnsignedToolCalls(event.payload);
	});

	pi.on("tool_call", (event) => {
		const cfg = loadConfig();
		if (!isReadOnlyActive(cfg)) return;

		if (event.toolName === "edit" || event.toolName === "write") {
			return {
				block: true,
				reason:
					activeMode === "shared"
						? "Orchi plan mode is read-only. Call `orchi_exit_plan_mode` with a plan to make file changes."
						: "Orchi Master mode is read-only. Delegate file changes via `orchi_worker`.",
			};
		}

		if (event.toolName === "bash") {
			const command = String((event.input as { command?: unknown }).command ?? "");
			if (!isSafeReadOnlyCommand(command)) {
				return {
					block: true,
					reason: `Orchi read-only plan mode blocked mutating/unlisted bash command: ${command}`,
				};
			}
		}
	});

	pi.on("context", (event) => {
		const isOrchiContext = (m: unknown): boolean =>
			typeof m === "object" && m !== null && (m as { customType?: string }).customType === "orchi-context";

		if (!orchiEnabled) {
			if (!event.messages.some(isOrchiContext)) return;
			return { messages: event.messages.filter((m) => !isOrchiContext(m)) };
		}

		let lastIdx = -1;
		for (let i = event.messages.length - 1; i >= 0; i--) {
			if (isOrchiContext(event.messages[i])) {
				lastIdx = i;
				break;
			}
		}
		if (lastIdx === -1) return;

		const filtered = event.messages.filter((m, idx) => !isOrchiContext(m) || idx === lastIdx);
		if (filtered.length !== event.messages.length) {
			return { messages: filtered };
		}
	});

	pi.on("before_agent_start", (event) => {
		if (!orchiEnabled) return;
		const cfg = loadConfig();

		const staticHint =
			activeMode === "shared"
				? [
						"",
						"<orchi_plan_execute_protocol>",
						"Orchi Shared Plan/Execute Mode is active.",
						"- Planning turns run on the Planner model (read-only). Execution turns run on the Executor model with full edit/write tools.",
						"- Adaptive depth:",
						"  1. Pure questions or read-only reviews: answer directly without exiting Plan Mode.",
						"  2. Small, clear follow-ups: hand off immediately via `orchi_exit_plan_mode` in 1-2 concise sentences without extra exploration.",
						"  3. Complex or multi-file tasks: inspect the relevant code read-only first, then call `orchi_exit_plan_mode` with ordered steps, exact files/symbols, verification commands, and a `Re-plan if:` list.",
						"- During execution: follow the plan in order, verify changes, and call `orchi_hand_back` immediately if blocked, needing an unmade design decision, or hitting a `Re-plan if:` trigger.",
						"- For parallel exploration or independent verification, you may optionally invoke `orchi_worker` (e.g. with `worker: 'research'` or `readOnly: true`).",
						"</orchi_plan_execute_protocol>",
					].join("\n")
				: [
						"",
						"<orchi_subprocess_protocol>",
						"Orchi Subprocess Master/Worker Mode is active.",
						"- You are the Master (Planner) model. Delegate exploration, file edits, builds, and tests to `orchi_worker`.",
						"- Choose `mode: 'new'` for unrelated tasks, high worker context (>=70%), or stuck workers; choose `mode: 'reuse'` when following up on the same task or answering `QUESTION_FOR_MASTER:`.",
						"- Use named `worker` slots (e.g. 'impl', 'research', 'verifier') to run parallel or specialized workers, and `readOnly: true` for safe reviewers.",
						"- Set `requireReview: true` when you want automatic `git status` / `git diff` capture returned with the worker result.",
						"</orchi_subprocess_protocol>",
					].join("\n");

		if (event.messageType !== "user") {
			return { systemPrompt: event.systemPrompt + staticHint };
		}

		const workerLines = Object.entries(workerSessions)
			.filter(([, s]) => existsSync(s.sessionFile))
			.map(([name, s]) => {
				const highCtx = s.contextWindow > 0 && s.contextTokens / s.contextWindow >= CONTEXT_WARN_RATIO;
				return `- Worker[${name}]: ${formatModelRef(s.model)} | ${formatContextUsage(s.contextTokens, s.contextWindow)}${highCtx ? " (HIGH)" : ""} | turns=${s.totalTurns}`;
			});

		const dynamicContext = [
			`[ORCHI STATUS]`,
			`Mode: ${activeMode}${activeMode === "shared" ? ` | Phase: ${sharedPhase}` : ""}`,
			`Planner: ${formatModelRef(cfg.planner)} (${cfg.plannerThinking}) | Worker: ${formatModelRef(cfg.worker)} (${cfg.workerThinking})`,
			`Guardrails: readOnlyPlan=${cfg.readOnlyPlanMode}, escalateAfterErrors=${cfg.escalateAfterErrors}, maxExecuteTurns=${cfg.maxExecuteTurns}`,
			workerLines.length > 0 ? `Active worker slots:\n${workerLines.join("\n")}` : "Active worker slots: none",
		].join("\n");

		return {
			systemPrompt: event.systemPrompt + staticHint,
			message: {
				customType: "orchi-context",
				content: dynamicContext,
				display: false,
			},
		};
	});

	pi.on("turn_end", (event, ctx) => {
		updateStatus(ctx);
		if (!orchiEnabled || activeMode !== "shared" || sharedPhase !== "execute" || event.outcome !== "completed") {
			return;
		}
		if (event.toolResults.some((tr) => tr.toolName === "orchi_exit_plan_mode")) {
			return;
		}

		const cfg = loadConfig();
		executeTurns += 1;

		for (const tr of event.toolResults) {
			if (tr.isError) {
				consecutiveToolErrors += 1;
			} else {
				consecutiveToolErrors = 0;
			}
		}

		const hitErrorLimit = cfg.escalateAfterErrors > 0 && consecutiveToolErrors >= cfg.escalateAfterErrors;
		const hitTurnBudget = executeTurnBudget > 0 && executeTurns >= executeTurnBudget;

		if (!hitErrorLimit && !hitTurnBudget) {
			persistState();
			return;
		}

		const reason = hitErrorLimit
			? `Execution hit ${consecutiveToolErrors} consecutive tool error(s).`
			: `Scheduled [plan review] checkpoint reached after ${executeTurns} execution turn(s).`;

		sharedPhase = "plan";
		consecutiveToolErrors = 0;
		applyToolLoadout();
		persistState();
		updateStatus(ctx);

		const reviewContent = [
			`[plan review] ${reason}`,
			"Review the execution progress and tool outputs above.",
			"- If more work is needed, call `orchi_exit_plan_mode` with updated/remaining steps.",
			"- If the task is complete or blocked on the user, reply concisely to the user now.",
		].join("\n");

		return {
			entries: [
				{
					type: "custom_message",
					customType: "orchi-plan-review",
					content: reviewContent,
					display: false,
				},
			],
			continue: true,
		};
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!orchiEnabled || activeMode !== "shared" || sharedPhase !== "execute") return;

		if (event.outcome === "completed" && requireFinalReview) {
			requireFinalReview = false;
			sharedPhase = "plan";
			consecutiveToolErrors = 0;
			applyToolLoadout();
			persistState();
			updateStatus(ctx);

			const snapshot = await collectGitReviewSnapshot(pi, ctx.cwd);
			const content = [
				"[plan review]",
				"Execution finished with requireReview=true.",
				snapshot,
				"Review the changes and verification output. If complete and verified, present the final summary to the user and stop. Otherwise call `orchi_exit_plan_mode` with exact fixes.",
			].join("\n\n");

			return {
				entries: [
					{
						type: "custom_message",
						customType: "orchi-plan-review",
						content,
						display: false,
					},
				],
				continue: true,
			};
		}

		sharedPhase = "plan";
		requireFinalReview = false;
		consecutiveToolErrors = 0;
		applyToolLoadout();
		persistState();
		updateStatus(ctx);
	});

	pi.on("session_start", (_event, ctx) => {
		restoreState(ctx);
		pruneOldWorkerSessions();
		if (ctx.model && isVirtualOrchiRef(ctx.model)) {
			orchiEnabled = true;
			activeMode = "shared";
		}
		applyToolLoadout();
		updateStatus(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreState(ctx);
		applyToolLoadout();
		updateStatus(ctx);
	});

	pi.on("turn_start", (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("model_select", (event, ctx) => {
		if (internalModelSwitch) return;
		const cfg = loadConfig();

		if (isVirtualOrchiRef(event.model)) {
			if (!cfg.planner || !cfg.worker) {
				ctx.ui.notify("Orchi Planner or Worker not configured yet. Run /orchi config.", "warning");
			}
			orchiEnabled = true;
			activeMode = "shared";
			sharedPhase = "plan";
			applyToolLoadout();
			persistState();
			updateStatus(ctx);
			return;
		}

		if (orchiEnabled && activeMode === "shared" && event.previousModel && isVirtualOrchiRef(event.previousModel)) {
			orchiEnabled = false;
			sharedPhase = "plan";
			applyToolLoadout();
			persistState();
			updateStatus(ctx);
			ctx.ui.notify("Orchi disabled (switched away from virtual orchestrator model).", "info");
		}
	});

	async function enableOrchi(ctx: ExtensionCommandContext): Promise<void> {
		let cfg = loadConfig();
		if (!cfg.planner || !cfg.worker) {
			ctx.ui.notify("Planner or Worker not configured yet - opening /orchi config.", "warning");
			await runConfigMenu(ctx);
			cfg = loadConfig();
		}
		if (!cfg.planner || !cfg.worker) return;

		if (ctx.model && !isVirtualOrchiRef(ctx.model)) {
			cfg.previousModel = { provider: ctx.model.provider, id: ctx.model.id };
			saveConfig(cfg);
		}

		activeMode = cfg.mode;
		sharedPhase = "plan";
		executeTurns = 0;
		consecutiveToolErrors = 0;
		requireFinalReview = false;

		if (activeMode === "shared") {
			try {
				resolveConfiguredModel(ctx, cfg.planner, "Planner");
				resolveConfiguredModel(ctx, cfg.worker, "Worker");
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}
			const virtualModel = ctx.modelRegistry.find(VIRTUAL_PROVIDER, VIRTUAL_MODEL_ID);
			if (!virtualModel) {
				ctx.ui.notify("Orchi virtual model is not registered.", "error");
				return;
			}
			internalModelSwitch = true;
			try {
				const ok = await pi.setModel(virtualModel);
				if (!ok) {
					ctx.ui.notify("Failed to switch to Orchi virtual model.", "error");
					return;
				}
			} finally {
				internalModelSwitch = false;
			}
		} else {
			let plannerModel: Model<any>;
			try {
				plannerModel = resolveConfiguredModel(ctx, cfg.planner, "Planner");
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}
			internalModelSwitch = true;
			try {
				const ok = await pi.setModel(plannerModel);
				if (!ok) {
					ctx.ui.notify(`Failed to switch to Planner model ${formatModelRef(cfg.planner)}.`, "error");
					return;
				}
			} finally {
				internalModelSwitch = false;
			}
			pi.setThinkingLevel(cfg.plannerThinking);
		}

		orchiEnabled = true;
		applyToolLoadout();
		persistState();
		updateStatus(ctx);
		ctx.ui.notify(
			`Orchi enabled (mode=${activeMode}, Planner=${formatModelRef(cfg.planner)}, Worker=${formatModelRef(cfg.worker)})`,
			"info",
		);
	}

	async function disableOrchi(ctx: ExtensionCommandContext): Promise<void> {
		const cfg = loadConfig();
		orchiEnabled = false;
		sharedPhase = "plan";
		requireFinalReview = false;
		consecutiveToolErrors = 0;
		applyToolLoadout();
		persistState();

		if (cfg.previousModel && !isVirtualOrchiRef(cfg.previousModel)) {
			const prev = ctx.modelRegistry.find(cfg.previousModel.provider, cfg.previousModel.id);
			if (prev) {
				internalModelSwitch = true;
				try {
					await pi.setModel(prev);
				} finally {
					internalModelSwitch = false;
				}
			}
		}
		updateStatus(ctx);
		ctx.ui.notify("Orchi disabled.", "info");
	}

	function deleteSessionFile(path: string): void {
		try {
			if (existsSync(path)) unlinkSync(path);
		} catch {
			/* ignore unlink errors */
		}
	}

	pi.registerCommand("orchi", {
		description: "Control Orchi orchestrator (/orchi [on|off|mode|plan|config|status|reset])",
		getArgumentCompletions(prefix: string) {
			const subs = ["on", "off", "mode", "plan", "config", "status", "reset"];
			return subs.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
		},
		async handler(args, ctx) {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "").toLowerCase();
			const arg1 = parts[1];

			if (sub === "config") {
				await runConfigMenu(ctx);
				if (orchiEnabled) {
					applyToolLoadout();
					updateStatus(ctx);
				}
				return;
			}

			if (sub === "mode") {
				const cfg = loadConfig();
				const nextMode = arg1?.toLowerCase();
				if (nextMode !== "shared" && nextMode !== "subprocess") {
					ctx.ui.notify(`Current mode: ${cfg.mode}. Usage: /orchi mode [shared|subprocess]`, "info");
					return;
				}
				cfg.mode = nextMode;
				saveConfig(cfg);
				activeMode = nextMode;
				if (orchiEnabled) {
					await enableOrchi(ctx);
				} else {
					ctx.ui.notify(`Orchi default mode set to ${nextMode}.`, "info");
				}
				return;
			}

			if (sub === "plan") {
				if (!orchiEnabled || activeMode !== "shared") {
					ctx.ui.notify("Plan phase switch applies only when Orchi is active in shared mode.", "warning");
					return;
				}
				sharedPhase = "plan";
				requireFinalReview = false;
				consecutiveToolErrors = 0;
				applyToolLoadout();
				persistState();
				updateStatus(ctx);
				ctx.ui.notify("Returned to Orchi Plan phase (read-only).", "info");
				return;
			}

			if (sub === "reset") {
				if (arg1) {
					const name = sanitizeWorkerName(arg1);
					const existing = workerSessions[name];
					if (existing) deleteSessionFile(existing.sessionFile);
					delete workerSessions[name];
					persistState();
					updateStatus(ctx);
					ctx.ui.notify(`Cleared Worker[${name}] session.`, "info");
					return;
				}
				for (const s of Object.values(workerSessions)) {
					deleteSessionFile(s.sessionFile);
				}
				workerSessions = {};
				persistState();
				updateStatus(ctx);
				ctx.ui.notify("Cleared all active Worker sessions.", "info");
				return;
			}

			if (sub === "status") {
				const cfg = loadConfig();
				const workerLines = Object.entries(workerSessions).map(([name, s]) => {
					const exists = existsSync(s.sessionFile) ? "" : " (missing file)";
					return `  - ${name}: ${formatModelRef(s.model)} | ${formatContextUsage(s.contextTokens, s.contextWindow)} | turns=${s.totalTurns}${exists}`;
				});
				ctx.ui.notify(
					[
						`Orchi: ${orchiEnabled ? "ACTIVE" : "INACTIVE"} (mode=${activeMode}${activeMode === "shared" ? `, phase=${sharedPhase}` : ""})`,
						`Planner: ${formatModelRef(cfg.planner)} (thinking: ${cfg.plannerThinking})`,
						`Worker:  ${formatModelRef(cfg.worker)} (thinking: ${cfg.workerThinking})`,
						`Guardrails: readOnlyPlan=${cfg.readOnlyPlanMode}, escalateAfterErrors=${cfg.escalateAfterErrors}, maxExecuteTurns=${cfg.maxExecuteTurns}, maxWorkerTurns=${cfg.maxWorkerTurns}`,
						workerLines.length > 0 ? `Worker sessions:\n${workerLines.join("\n")}` : "Worker sessions: (none)",
						`Config: ${CONFIG_PATH}`,
					].join("\n"),
					"info",
				);
				return;
			}

			if (sub === "on") {
				await enableOrchi(ctx);
				return;
			}
			if (sub === "off") {
				await disableOrchi(ctx);
				return;
			}
			if (sub === "") {
				if (orchiEnabled) {
					await disableOrchi(ctx);
				} else {
					await enableOrchi(ctx);
				}
				return;
			}
			ctx.ui.notify("Unknown argument. Usage: /orchi [on|off|mode|plan|config|status|reset]", "warning");
		},
	});
}
