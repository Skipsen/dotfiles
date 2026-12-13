# dotfiles

Zentrale Sammlung ausgewählter Anwendungskonfigurationen für Linux, macOS und Windows.

## Repo einrichten & aktualisieren

**Linux / macOS:**
```bash
git clone https://github.com/Skipsen/dotfiles.git ~/Dev/dotfiles
# Update:
git -C ~/Dev/dotfiles pull
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/Skipsen/dotfiles.git "$HOME\Dev\dotfiles"
# Update:
git -C "$HOME\Dev\dotfiles" pull
```

## Anwendungen

### Rio Terminal (`rio/`)

* **Hinweis:** Die enthaltene `config.toml` nutzt macOS-spezifische Tastenkürzel (`super`). Unter Linux und Windows müssen die Bindings bei Bedarf lokal angepasst werden.
* **Verteilen:**
  * Linux: `./rio/Linux-Rio-Terminal.sh` (Ziel: `~/.config/rio/config.toml`)
  * macOS: `./rio/macOS-Rio-Terminal.sh` (Ziel: `~/.config/rio/config.toml`)
  * Windows: `.\rio\Windows-Rio-Terminal.ps1` (Ziel: `%LOCALAPPDATA%\rio\config.toml`)

### Ghostty (`ghostty/`)

* **Hinweis:** Die enthaltene `config.ghostty` ist auf Linux ausgerichtet (`gtk-titlebar = false`, `ctrl+c`/`ctrl+v` sowie `ctrl+shift+alt+arrow_*` für Splits). Unter macOS ggf. lokal anpassen.
* **Verteilen:**
  * Linux: `./ghostty/Linux-Ghostty.sh` (Ziel: `~/.config/ghostty/config.ghostty`)
  * macOS: `./ghostty/macOS-Ghostty.sh` (Ziel: `~/.config/ghostty/config.ghostty`)
