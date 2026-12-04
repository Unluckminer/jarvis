# Jarvis – Einrichtung & Updates

## Repo-Aufbau (direkt im Hauptordner des GitHub-Repos)
```
jarvis-desktop/     jarvis-pi/     jarvis-launcher/     .github/workflows/     README.md
```

## EINMALIG
1. **Repo anlegen** (github.com → New repository, z. B. `jarvis`). Den KOMPLETTEN Inhalt dieses Ordners hochladen
   (Add file → Upload files; `.github` muss mit hoch – sonst Datei `.github/workflows/build-launcher.yml` per "Create new file" anlegen).
2. **exe bauen lassen:** Repo → Reiter *Actions* → "Jarvis-Setup.exe bauen" → *Run workflow*. Nach ~3 Min unter *Artifacts* `Jarvis-Setup` herunterladen, ZIP entpacken → `Jarvis-Setup.exe`.
3. **Pi (einmal):** Tailscale installieren (`curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`), dann (Repo öffentlich):
   ```
   curl -fsSL -H "Accept: application/vnd.github.raw" "https://api.github.com/repos/DEINNAME/jarvis/contents/jarvis-pi/pi-setup.sh?ref=main" -o pi-setup.sh
   bash pi-setup.sh DEINNAME/jarvis
   ```
   Privates Repo: zusätzlich `-H "Authorization: Bearer TOKEN"` beim curl und `bash pi-setup.sh DEINNAME/jarvis main TOKEN`.
   Am Ende zeigt der Pi **Tailscale-IP** und **Token** an – kopieren.
4. **Laptop (einmal):** Tailscale installieren, `Jarvis-Setup.exe` starten (SmartScreen: "Weitere Informationen → Trotzdem ausführen"). Im Jarvis-Fenster Repo, Pi-IP und Token eintragen → Installation läuft automatisch.

## BEI JEDEM UPDATE
Nur Repo ändern/hochladen. Laptop: Desktop-Verknüpfung "Jarvis" starten (prüft bei jedem Start). Pi: aktualisiert sich selbst (beim Start + alle 10 Min.).

## Was bleibt / was wird ersetzt
Komplett neu: Code, node_modules, Electron. Bleibt: Einstellungen (`%LOCALAPPDATA%\JarvisHUD\data`), Pi-`.env`, portables Node.js bzw. Python-venv (spart Minuten).

## Hilfe
Laptop-Log: `%LOCALAPPDATA%\JarvisHUD\logs\launcher.log` · Pi: `~/jarvis/logs/updater.log`, `journalctl -u jarvis -f`
Pi sofort updaten: `sudo ~/jarvis/jarvis-updater.sh` · komplett neu: `sudo FORCE=1 ~/jarvis/jarvis-updater.sh`
Laptop komplett neu: im Fehlerfenster "Neu installieren".
