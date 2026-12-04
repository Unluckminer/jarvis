#!/usr/bin/env bash
# JARVIS – EINMALIGE Einrichtung auf dem Raspberry Pi.
# Aufruf:  bash pi-setup.sh benutzername/repository [branch] [github-token]
# Danach aktualisiert sich der Pi selbst (beim Start + alle 10 Min.), sobald du das Repo änderst.

REPO="${1:-}"; BRANCH="${2:-main}"; TOKEN="${3:-}"

err() { echo ""; echo "❌ FEHLER: $1"; echo "   Was passiert ist:   $2"; echo "   Was du tun kannst:  $3"; echo ""; exit 1; }
ok()  { echo "✔ $*"; }

[ -n "$REPO" ] || err "Repository fehlt" "Du hast kein Repo angegeben." "Aufruf:  bash pi-setup.sh benutzername/repository"
echo "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || err "Repo-Name ungültig" "'$REPO' hat nicht die Form benutzername/repository." "Beispiel:  bash pi-setup.sh jonas/jarvis"
[ "$(id -u)" -ne 0 ] || err "Nicht als root starten" "Das Skript legt Dateien für deinen normalen Benutzer an." "Starte es OHNE sudo:  bash pi-setup.sh $REPO   (es fragt bei Bedarf selbst nach dem Passwort)"
command -v sudo >/dev/null || err "sudo fehlt" "Ohne sudo kann das Skript keine Dienste einrichten." "Installiere sudo als root:  apt install sudo"
[ -d /run/systemd/system ] || err "systemd fehlt" "Dieses System nutzt kein systemd (z. B. Docker/WSL)." "Führe das Skript auf dem echten Raspberry Pi aus."

JUSER="$(id -un)"; BASE="$HOME/jarvis"; DATA="$BASE/data"
echo "== JARVIS Pi-Setup für Benutzer '$JUSER' in $BASE =="
sudo -v || err "Kein sudo-Zugriff" "Das Passwort war falsch oder dein Benutzer darf kein sudo." "Mit einem Benutzer mit Adminrechten (auf dem Pi meist der erste angelegte) erneut starten."

echo "== 1/5 Programme installieren =="
sudo apt-get update -qq || err "apt-get update fehlgeschlagen" "Der Pi erreicht die Paketquellen nicht (Internet/DNS)." "Teste:  ping -c2 deb.debian.org  – dann erneut starten."
sudo apt-get install -y -qq python3 python3-venv python3-pip curl unzip util-linux >/dev/null || err "Programme konnten nicht installiert werden" "apt meldete einen Fehler (Internet oder Speicher voll)." "Ausführen:  sudo apt-get install -y python3 python3-venv python3-pip curl unzip   und Fehlermeldung lesen. Speicher prüfen:  df -h"
ok "python3, venv, curl, unzip vorhanden"

mkdir -p "$DATA" "$BASE/logs"
umask 077
{ echo "REPO=$REPO"; echo "BRANCH=$BRANCH"; echo "TOKEN=$TOKEN"; echo "JUSER=$JUSER"; } > "$DATA/updater.conf"
umask 022

gh_raw() { # pfad-im-repo  ziel
  local a=(-sS -L --max-time 60 -o "$2" -w '%{http_code}' -H "Accept: application/vnd.github.raw" -H "User-Agent: jarvis-setup")
  [ -n "$TOKEN" ] && a+=(-H "Authorization: Bearer $TOKEN")
  local code; code="$(curl "${a[@]}" "https://api.github.com/repos/$REPO/contents/$1?ref=$BRANCH")" || err "Keine Verbindung zu GitHub" "curl konnte api.github.com nicht erreichen." "Internet am Pi prüfen:  ping -c2 github.com"
  case "$code" in
    200) return 0;;
    404) err "Datei '$1' nicht gefunden (404)" "Entweder stimmt Repo/Branch nicht, die Datei liegt nicht im Repo, oder das Repo ist privat und es wurde kein Token angegeben." "Prüfe '$REPO' / Branch '$BRANCH'. Die Datei muss im Repo unter $1 liegen. Privates Repo: Token als 3. Parameter angeben (bash pi-setup.sh $REPO $BRANCH DEIN_TOKEN).";;
    401|403) err "GitHub verweigert den Zugriff ($code)" "Token ungültig/ohne Leserecht – oder Abfrage-Limit erreicht." "Token neu erstellen (Fine-grained, Contents: Read-only) oder eine Stunde warten.";;
    *) err "GitHub antwortete mit Code $code" "Unerwartete Antwort." "Später erneut versuchen.";;
  esac
}

echo "== 2/5 Updater und Vorlage laden =="
gh_raw "jarvis-pi/jarvis-updater.sh" "$BASE/jarvis-updater.sh"; chmod +x "$BASE/jarvis-updater.sh"
gh_raw "jarvis-pi/.env.example" "$BASE/.env.template"
ok "Updater geladen"

echo "== 3/5 Zugangsdaten =="
if [ -f "$DATA/.env" ]; then
  ok "Bestehende .env wird beibehalten ($DATA/.env)"
else
  cp "$BASE/.env.template" "$DATA/.env"; chmod 600 "$DATA/.env"
  set_env() { KEY="$1" VAL="$2" FILE="$DATA/.env" python3 - <<'PY'
import os
k, v, f = os.environ['KEY'], os.environ['VAL'], os.environ['FILE']
lines = open(f).read().split('\n'); done = False
for i, l in enumerate(lines):
    if l.startswith(k + '='):
        lines[i] = f'{k}={v}'; done = True
if not done: lines.append(f'{k}={v}')
open(f, 'w').write('\n'.join(lines))
PY
  }
  GEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
  read -r -p "JARVIS_TOKEN (Passwort zwischen Pi und Laptop) – Enter = automatisch erzeugen: " JT </dev/tty
  JT="${JT:-$GEN}"; set_env JARVIS_TOKEN "$JT"
  echo "API-Keys (nur die, die du nutzt – Enter = überspringen):"
  for K in DEEPSEEK_API_KEY GROQ_API_KEY GEMINI_API_KEY NVIDIA_NIM_API_KEY; do
    read -r -p "  $K: " V </dev/tty; [ -n "$V" ] && set_env "$K" "$V"
  done
  ok ".env angelegt"
fi

echo "== 4/5 Dienste einrichten =="
sudo tee /etc/systemd/system/jarvis.service >/dev/null <<EOF
[Unit]
Description=JARVIS Server
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
User=$JUSER
WorkingDirectory=$BASE/app
ExecStart=$BASE/venv/bin/python server.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo tee /etc/systemd/system/jarvis-updater.service >/dev/null <<EOF
[Unit]
Description=JARVIS Updater
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BASE/jarvis-updater.sh
EOF
sudo tee /etc/systemd/system/jarvis-updater.timer >/dev/null <<EOF
[Unit]
Description=JARVIS Update-Check (Start + alle 10 Minuten)

[Timer]
OnBootSec=1min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF
sudo systemctl daemon-reload || err "systemd konnte nicht neu geladen werden" "Die Dienstdateien sind fehlerhaft oder systemd reagiert nicht." "Prüfe:  systemctl status"
sudo systemctl enable jarvis.service >/dev/null 2>&1
sudo systemctl enable --now jarvis-updater.timer >/dev/null 2>&1 || err "Timer konnte nicht aktiviert werden" "systemd verweigerte das Aktivieren." "Ausführen:  sudo systemctl enable --now jarvis-updater.timer  und Meldung lesen."
ok "Dienste 'jarvis' und Update-Timer aktiv"

echo "== 5/5 Erste Installation (dauert einige Minuten) =="
sudo "$BASE/jarvis-updater.sh" || err "Erste Installation fehlgeschlagen" "Siehe die Fehlerbeschreibung direkt darüber." "Behebe das Problem und starte neu:  sudo $BASE/jarvis-updater.sh"

TJ="$(grep -E '^JARVIS_TOKEN=' "$DATA/.env" | cut -d= -f2-)"
TSIP="$(command -v tailscale >/dev/null && tailscale ip -4 2>/dev/null | head -n1)"
echo ""
echo "=============================================="
echo "✅ FERTIG. Diese zwei Werte brauchst du im Laptop-Installer:"
echo "   Pi-Adresse (Tailscale-IP): ${TSIP:-<Tailscale fehlt noch! Installieren: curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up>}"
echo "   Jarvis-Token:              $TJ"
echo "=============================================="
echo "Logs ansehen:  tail -f ~/jarvis/logs/updater.log   |   journalctl -u jarvis -f"
