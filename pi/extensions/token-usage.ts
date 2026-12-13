/**
 * Token Usage Footer Extension
 *
 * Adds a compact, color-coded tokens/sec indicator right next to `(auto)` on
 * line 2 of the footer, e.g.:
 *   ↑157k ↓49k R321k CH94.3% $1.060 4.9%/1.0M (auto)  68ts
 *
 * - While streaming: 3-second rolling average.
 * - While idle: session average across finished responses.
 * - Colors: <60 orange, 60-119 default, 120-199 green, >=200 blue.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

const WINDOW_MS = 3000;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function colorizeTps(tps: number, text: string): string {
	if (tps < 60) return `\x1b[38;5;208m${text}\x1b[39m`; // orange
	if (tps >= 200) return `\x1b[38;5;39m${text}\x1b[39m`; // blue
	if (tps >= 120) return `\x1b[32m${text}\x1b[39m`; // green
	return text;
}

function formatCwdForFooter(cwd: string, home: string): string {
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const rel = relative(resolve(home), resolvedCwd);
	const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!insideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

function sanitizeStatusText(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function isAutoCompactionEnabled(): boolean {
	try {
		const settings = JSON.parse(readFileSync(resolve(homedir(), ".pi/agent/settings.json"), "utf8"));
		return settings?.compaction?.enabled !== false;
	} catch {
		return true;
	}
}

function estimateTokens(message: any): number {
	let chars = 0;
	for (const block of message?.content ?? []) {
		if (block.type === "text") chars += block.text?.length ?? 0;
		else if (block.type === "thinking") chars += (block.thinking ?? block.text)?.length ?? 0;
		else if (block.type === "toolCall") chars += JSON.stringify(block.arguments ?? {}).length;
	}
	return Math.ceil(chars / 4);
}

function computeTotals(ctx: ExtensionContext): { totals: UsageTotals; cacheHitRate?: number } {
	const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let cacheHitRate: number | undefined;

	for (const entry of ctx.sessionManager.getEntries() as Array<Record<string, any>>) {
		let usage: any;
		if (entry.type === "usage") {
			usage = entry.usage;
		} else if (entry.type === "message" && entry.message?.role === "assistant") {
			usage = entry.message.usage;
			if (usage) {
				const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
				cacheHitRate = promptTokens > 0 ? ((usage.cacheRead ?? 0) / promptTokens) * 100 : undefined;
			}
		} else if (entry.type === "message" && entry.message?.role === "toolResult") {
			usage = entry.message.usage;
		} else if (entry.type === "branch_summary" || entry.type === "compaction") {
			usage = entry.usage;
		}

		if (usage) {
			totals.input += usage.input ?? 0;
			totals.output += usage.output ?? 0;
			totals.cacheRead += usage.cacheRead ?? 0;
			totals.cacheWrite += usage.cacheWrite ?? 0;
			totals.cost += usage.cost?.total ?? 0;
		}
	}

	return { totals, cacheHitRate };
}

export default function (pi: ExtensionAPI) {
	let samples: Array<{ t: number; tokens: number }> = [];
	let firstTokenAt = 0;
	let liveTps: number | null = null;
	let avgTokens = 0;
	let avgSeconds = 0;
	let autoCompactionEnabled = true;
	let requestRender: (() => void) | null = null;

	pi.on("session_start", async (_event, ctx) => {
		autoCompactionEnabled = isAutoCompactionEnabled();
		samples = [];
		firstTokenAt = 0;
		liveTps = null;
		avgTokens = 0;
		avgSeconds = 0;

		let cache: { entryCount: number; leafId: string; result: ReturnType<typeof computeTotals> } | null = null;
		const getStats = () => {
			const entries = ctx.sessionManager.getEntries();
			const leafId = ctx.sessionManager.getLeafId() ?? "";
			if (cache && cache.entryCount === entries.length && cache.leafId === leafId) return cache.result;
			const result = computeTotals(ctx);
			cache = { entryCount: entries.length, leafId, result };
			return result;
		};

		ctx.ui.setFooter((tui, theme, footerData) => {
			requestRender = () => (tui as any).requestRender?.();
			return {
				render(width: number): string[] {
					const lines: string[] = [];

					// Line 1: cwd, git branch, session name
					let pwd = formatCwdForFooter(ctx.cwd, process.env.HOME || process.env.USERPROFILE || "");
					const branch = footerData.getGitBranch();
					if (branch) pwd = `${pwd} (${branch})`;
					const sessionName = ctx.sessionManager.getSessionName();
					if (sessionName) pwd = `${pwd} • ${sessionName}`;
					lines.push(truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "...")));

					// Line 2: stats + context + speed on the left, model on the right
					const { totals, cacheHitRate } = getStats();
					const parts: string[] = [];
					if (totals.input) parts.push(`↑${formatTokens(totals.input)}`);
					if (totals.output) parts.push(`↓${formatTokens(totals.output)}`);
					if (totals.cacheRead) parts.push(`R${formatTokens(totals.cacheRead)}`);
					if (totals.cacheWrite) parts.push(`W${formatTokens(totals.cacheWrite)}`);
					if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && cacheHitRate !== undefined) {
						parts.push(`CH${cacheHitRate.toFixed(1)}%`);
					}
					if (totals.cost) parts.push(`$${totals.cost.toFixed(3)}`);

					const cu = ctx.getContextUsage();
					const contextWindow = cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const percentValue = cu?.percent ?? 0;
					const percentStr = cu?.percent != null ? percentValue.toFixed(1) : "?";
					const autoIndicator = autoCompactionEnabled ? " (auto)" : "";
					const contextPlain =
						cu?.tokens != null
							? `${percentStr}%/${formatTokens(contextWindow)}${autoIndicator}`
							: `?/${formatTokens(contextWindow)}${autoIndicator}`;
					let contextColored = contextPlain;
					if (percentValue > 90) contextColored = theme.fg("error", contextPlain);
					else if (percentValue > 70) contextColored = theme.fg("warning", contextPlain);

					const tps = liveTps ?? (avgSeconds > 0 && avgTokens > 0 ? avgTokens / avgSeconds : null);
					const speedPlain = tps != null ? ` ${String(Math.round(tps)).padStart(3, " ")}ts` : "";
					const speedColored = tps != null ? ` ${colorizeTps(tps, `${String(Math.round(tps)).padStart(3, " ")}ts`)}` : "";

					const statsPlain = parts.join(" ");
					const sepStats = statsPlain ? " " : "";
					const plainLeft = `${statsPlain}${sepStats}${contextPlain}${speedPlain}`;
					const coloredLeft = `${statsPlain ? theme.fg("dim", statsPlain) : ""}${sepStats}${contextColored}${speedColored}`;
					const leftWidth = visibleWidth(plainLeft);

					let rightPlain = ctx.model?.id ?? "no-model";
					if (ctx.model?.reasoning) {
						const level = ctx.thinkingLevel ?? "off";
						rightPlain += level === "off" ? " • thinking off" : ` • ${level}`;
					}
					if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
						const withProvider = `(${ctx.model.provider}) ${rightPlain}`;
						if (leftWidth + 2 + visibleWidth(withProvider) <= width) {
							rightPlain = withProvider;
						}
					}

					if (leftWidth >= width) {
						lines.push(truncateToWidth(coloredLeft, width, ""));
					} else if (leftWidth + 2 + visibleWidth(rightPlain) <= width) {
						const pad = " ".repeat(width - leftWidth - visibleWidth(rightPlain));
						lines.push(coloredLeft + theme.fg("dim", pad + rightPlain));
					} else {
						const availRight = width - leftWidth - 2;
						const truncRight = availRight > 0 ? truncateToWidth(rightPlain, availRight, "") : "";
						const pad = " ".repeat(Math.max(0, width - leftWidth - visibleWidth(truncRight)));
						lines.push(coloredLeft + theme.fg("dim", pad + truncRight));
					}

					// Line 3: extension statuses (e.g. orchi)
					const statuses = footerData.getExtensionStatuses();
					if (statuses.size > 0) {
						const statusLine = Array.from(statuses.entries())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, text]) => sanitizeStatusText(text))
							.join(" ");
						lines.push(truncateToWidth(theme.fg("dim", statusLine), width, theme.fg("dim", "...")));
					}

					return lines;
				},
				invalidate() {},
			};
		});
	});

	pi.on("message_start", async (event) => {
		if (event.message.role !== "assistant") return;
		samples = [];
		firstTokenAt = 0;
		liveTps = null;
	});

	pi.on("message_update", async (event) => {
		if (event.message.role !== "assistant") return;
		const usageOutput = (event.message.usage as any)?.output ?? 0;
		const tokens = usageOutput > 0 ? usageOutput : estimateTokens(event.message);
		if (tokens <= 0) return;

		const now = Date.now();
		if (!firstTokenAt) firstTokenAt = now;
		samples.push({ t: now, tokens });
		while (samples.length > 2 && now - samples[1].t >= WINDOW_MS) {
			samples.shift();
		}

		const oldest = samples[0];
		const dt = (now - oldest.t) / 1000;
		const dTokens = tokens - oldest.tokens;
		if (dt >= 0.2 && dTokens > 0) {
			liveTps = dTokens / dt;
		}
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "assistant") return;
		if (firstTokenAt) {
			const elapsedSec = (Date.now() - firstTokenAt) / 1000;
			if (elapsedSec > 0.5) {
				const usageOutput = (event.message.usage as any)?.output ?? 0;
				const tokens = usageOutput > 0 ? usageOutput : estimateTokens(event.message);
				if (tokens > 0) {
					avgTokens += tokens;
					avgSeconds += elapsedSec;
				}
			}
		}
		samples = [];
		firstTokenAt = 0;
		liveTps = null;
		requestRender?.();
	});

	pi.on("agent_settled", async () => {
		samples = [];
		firstTokenAt = 0;
		liveTps = null;
		requestRender?.();
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		samples = [];
		firstTokenAt = 0;
		liveTps = null;
		requestRender = null;
		ctx.ui.setFooter(undefined);
	});

	pi.registerCommand("tokens", {
		description: "Show token usage for this session",
		handler: async (_args, ctx) => {
			const { totals, cacheHitRate } = computeTotals(ctx);
			const lines = [
				"Session totals:",
				`  input:       ${formatTokens(totals.input)}`,
				`  output:      ${formatTokens(totals.output)}`,
				`  cache read:  ${formatTokens(totals.cacheRead)}`,
				`  cache write: ${formatTokens(totals.cacheWrite)}`,
				`  cost:        ${totals.cost > 0 ? `$${totals.cost.toFixed(4)}` : "-"}`,
			];
			if (cacheHitRate !== undefined) {
				lines.push(`  cache hit:   ${cacheHitRate.toFixed(1)}%`);
			}
			if (avgSeconds > 0 && avgTokens > 0) {
				lines.push(`  avg speed:   ${Math.round(avgTokens / avgSeconds)}ts`);
			}
			const cu = ctx.getContextUsage();
			if (cu?.tokens != null) {
				const pct = cu.percent != null ? cu.percent.toFixed(1) : "?";
				lines.push(`  context:     ${formatTokens(cu.tokens)} / ${formatTokens(cu.contextWindow)} (${pct}%)`);
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
