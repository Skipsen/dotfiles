# AGENTS.md

## Zweck dieses Repositories

Dieses Repository dient zur zentralen Verwaltung und manuellen Verteilung ausgewählter Anwendungskonfigurationen über verschiedene Betriebssysteme (**Linux**, **macOS**, **Windows**).

## Regeln und Konventionen

1. **Öffentliches Repository – keine sensiblen Daten:**
   - Niemals Passwörter, API-Keys, Tokens, SSH-Keys, E-Mail-Adressen, reale Namen, Firmeninterna oder lokale Benutzerpfade einchecken.
   - Bei Tools mit gemischten Verzeichnissen (Konfiguration + Auth/Sessions/Caches) ausschließlich reine Konfigurationsdateien aufnehmen.
2. **Struktur pro Anwendung:**
   - Jede Anwendung erhält ein eigenes Unterverzeichnis (z. B. `rio/`).
   - Keine pauschale Gesamtsynchronisation: Jede Anwendung besitzt eigene, explizite Verteilskripte pro Betriebssystem nach dem Schema:
     - `Linux-<App>.sh`
     - `macOS-<App>.sh`
     - `Windows-<App>.ps1`
3. **Kopieren statt Symlinks:**
   - Konfigurationsdateien werden durch die Skripte vollständig an den jeweiligen Zielpfad kopiert (`cp` bzw. `Copy-Item`), nicht verlinkt.
   - Zielverzeichnisse werden bei Bedarf automatisch erstellt (`mkdir -p` bzw. `New-Item -Force`).
4. **Dokumentation aktuell halten:**
   - Neue Anwendungen, ihre Skripte sowie bekannte OS-spezifische Besonderheiten (z. B. abweichende Keybindings) kurz in der `README.md` dokumentieren.
5. **Plattformübergreifende Formatierung:**
   - `.gitattributes` erzwingt `LF` für Configs/Shell-Skripte und `CRLF` für `.ps1`-Skripte.
