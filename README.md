# Jarvis – Anleitung
ENTWEDER DAS SETUP NUTZEN ODER:
Zwei Teile: `jarvis-pi/` (Server, läuft auf dem Raspberry Pi) und `jarvis-desktop/` (HUD, läuft auf dem Windows-Laptop). Verbunden über Tailscale.

## 1. Tailscale (einmalig, beide Geräte, gleicher Account)
Pi:      curl -fsSL https://tailscale.com/install.sh | sh
         sudo tailscale up
         tailscale ip -4        <- diese IP (100.x.y.z) brauchst du gleich
Laptop:  Tailscale für Windows installieren (tailscale.com/download) und mit demselben Account anmelden.

## 2. Raspberry Pi
Ordner `jarvis-pi` auf den Pi kopieren (z. B. per scp oder USB), dann:

    cd jarvis-pi
    python3 -m venv .venv
    source .venv/bin/activate
    pip install -r requirements.txt
    cp .env.example .env
    nano .env              # Token + API-Keys eintragen
    python server.py

API-Keys holen und in .env eintragen (nur die, die du nutzen willst):
- DEEPSEEK_API_KEY      -> platform.deepseek.com
- GROQ_API_KEY          -> console.groq.com
- GEMINI_API_KEY        -> aistudio.google.com/apikey
- NVIDIA_NIM_API_KEY    -> build.nvidia.com

Welches Modell wofür: MAIN_MODELS / AGENT_MODELS / VISION_MODELS in der .env (Komma = Fallback-Reihenfolge).
Modellnamen ändern sich bei den Anbietern öfter – wenn ein Modell nicht gefunden wird, den aktuellen Namen im jeweiligen Dashboard nachschauen.

Autostart: Datei `jarvis.service` anpassen (Benutzername/Pfad), dann
    sudo cp jarvis.service /etc/systemd/system/ && sudo systemctl enable --now jarvis

## 3. Laptop (Windows)
1. Node.js LTS installieren (nodejs.org)
2. `config.example.json` kopieren zu `config.json`, eintragen:
   - "server": "ws://<Tailscale-IP-vom-Pi>:8765/ws"
   - "token": derselbe wie JARVIS_TOKEN in der Pi-.env
3. `start.bat` doppelklicken (installiert beim ersten Mal alles automatisch).

## Bedienung
- Strg+Alt+Leertaste  Jarvis ein-/ausblenden
- Strg+Alt+C          Cursor-Blick für den NÄCHSTEN Befehl (einmalig, 1 kleiner Screenshot)
- Strg+Alt+K          Notbremse: alle Sub-Agenten stoppen
- Der Cursor-Blick löst auch automatisch aus bei Wörtern wie "hier", "dort", "Cursor", "Bildschirm" (abschaltbar: "autoScreenDetect": false)
- Der Cursor wird nur lokal im Speicher gemerkt, nichts wird dauerhaft gesendet.
- Fenster: Titelleiste ziehen = verschieben, am Bildschirmrand rastet es magnetisch ein (Menü wandert dann zur Innenseite), Doppelklick/Maximieren = Vollbild (Menü skaliert mit). Minimieren legt Jarvis in die Taskleiste, Schließen beendet Jarvis.
- Tabs: Chat (Sub-Agent-Netz, Hover = Aufgabe/Status) · Netz (Scan = einmalig PC, Pi, aktives Fenster, Cursor, Dienste; nur lokal) · Tools (Cursor-Tracking, Dateizugriff, Shell mit Bestätigung; bleibt gespeichert) · Modelle (Groq/NVIDIA NIM getrennt für Haupt-Agent und Sub-Agenten; wirkt sofort, die .env-Kette bleibt Fallback).

## Sicherheit
- PowerShell-Befehle (run_command) müssen immer von dir im HUD bestätigt werden ("confirmShell": true).
- Teile den Token nie und gib den Pi-Port nicht ins öffentliche Internet frei – Tailscale reicht.

## Bekannte Grenzen
- Browser-/Eintrage-Agenten arbeiten per Tastatur/Maus ohne laufende Bildschirmaufsicht (Token sparen). Sie klicken am zuverlässigsten an der Cursor-Position oder per Shortcuts.
- Nur ein Agent steuert gleichzeitig Maus/Tastatur (sonst Chaos); Recherchen laufen unbegrenzt parallel.
- Falls `npm install` bei nut-js scheitert, startet die App trotzdem; dann fehlen Klicken/Tippen (Öffnen, Recherche, Befehle gehen weiter).
