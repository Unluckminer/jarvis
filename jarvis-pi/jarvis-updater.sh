#!/usr/bin/env bash
# JARVIS Auto-Updater für den Raspberry Pi.
# Läuft automatisch (systemd-Timer: beim Start + alle 10 Minuten). Manuell: sudo ~/jarvis/jarvis-updater.sh
# Erzwingen (inkl. neuem venv): sudo FORCE=1 ~/jarvis/jarvis-updater.sh
#
# Ablauf: neuesten Commit bei GitHub prüfen -> bei Änderung: Dienst stoppen, alten Code löschen,
# neuen Code laden, Pakete installieren, Dienst starten. Bei Fehler: alte Version wird wiederhergestellt.
# Bleibt erhalten: data/.env (Token + API-Keys) und das Python-venv (spart Minuten).

if [ "$(id -u)" -ne 0 ]; then exec sudo "$0" "$@"; fi

BASE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
DATA="$BASE/data"; APP="$BASE/app"; LOGDIR="$BASE/logs"; VENV="$BASE/venv"
LOG="$LOGDIR/updater.log"; CONF="$DATA/updater.conf"
mkdir -p "$LOGDIR" "$DATA"
SWAPPED=0

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

rollback() {
  if [ "$SWAPPED" = 1 ]; then
    SWAPPED=0
    log "Stelle die vorherige Version wieder her …"
    systemctl stop jarvis 2>/dev/null
    rm -rf "$APP"
    if [ -d "$APP.old" ]; then mv "$APP.old" "$APP"; systemctl start jarvis 2>/dev/null; log "Alte Version läuft wieder."; fi
  fi
}

fail() { # $1 Titel, $2 Was ist passiert, $3 Was tun, $4 Details (optional)
  {
    echo ""
    echo "❌ FEHLER: $1"
    echo "   Was passiert ist:   $2"
    echo "   Was du tun kannst:  $3"
    [ -n "${4:-}" ] && { echo "   Technische Details:"; echo "$4" | sed 's/^/     /'; }
    echo ""
  } | tee -a "$LOG" >&2
  rollback
  exit 1
}

exec 9>"$BASE/.updater.lock"
flock -n 9 || { echo "Ein Update läuft bereits – übersprungen."; exit 0; }

for c in curl unzip python3; do
  command -v "$c" >/dev/null || fail "Programm '$c' fehlt" "Der Updater braucht '$c', es ist nicht installiert." "Installiere es mit:  sudo apt install -y curl unzip python3 python3-venv"
done
[ -f "$CONF" ] || fail "Konfiguration fehlt" "Die Datei $CONF existiert nicht – das Einrichtungsskript wurde nicht (vollständig) ausgeführt." "Führe pi-setup.sh erneut aus (siehe Anleitung)."
# shellcheck disable=SC1090
. "$CONF"
[ -n "${REPO:-}" ] && [ -n "${BRANCH:-}" ] && [ -n "${JUSER:-}" ] || fail "Konfiguration unvollständig" "In $CONF fehlen REPO, BRANCH oder JUSER." "Führe pi-setup.sh erneut aus."

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
HTTP_CODE=""; CURL_RC=0

http_get() { # url outfile accept timeout
  local args=(-sS -L --max-time "${4:-60}" -o "$2" -w '%{http_code}' -H "Accept: $3" -H "User-Agent: jarvis-updater" -H "X-GitHub-Api-Version: 2022-11-28")
  [ -n "${TOKEN:-}" ] && args+=(-H "Authorization: Bearer $TOKEN")
  HTTP_CODE="$(curl "${args[@]}" "$1" 2>"$TMP/curl.err")"; CURL_RC=$?
}

is_offline() { case "$CURL_RC" in 6|7|28|35|52|56) return 0;; esac; return 1; }

explain_http() {
  case "$HTTP_CODE" in
    404) fail "Repository oder Branch nicht gefunden (404)" "GitHub kennt '$REPO' mit Branch '$BRANCH' nicht – oder das Repo ist privat und der Token fehlt/ist falsch (GitHub meldet dann ebenfalls 404)." "Name und Branch prüfen. Bei privatem Repo einen Token (Contents: Read-only) erstellen und in $CONF bei TOKEN= eintragen." ;;
    401) fail "GitHub-Token ungültig (401)" "GitHub lehnt den Token ab (abgelaufen, falsch kopiert oder gelöscht)." "Neuen Token erstellen und in $CONF bei TOKEN= eintragen." ;;
    403) fail "Zugriff verweigert oder Limit erreicht (403)" "Entweder sind die 60 Abfragen/Stunde ohne Token aufgebraucht, oder der Token hat keine Rechte auf dieses Repo." "Eine Stunde warten – oder Token (Contents: Read-only) in $CONF bei TOKEN= eintragen." ;;
    *)   fail "GitHub antwortete mit Code $HTTP_CODE" "GitHub hatte ein Problem oder die Anfrage war ungültig." "In ein paar Minuten erneut versuchen (der Timer macht das automatisch)." "$(head -c 300 "$1" 2>/dev/null)" ;;
  esac
}

installed() { [ -f "$DATA/version" ] && [ -f "$APP/server.py" ] && [ -x "$VENV/bin/python" ]; }

# ---------- 1) Neueste Version erfragen ----------
http_get "https://api.github.com/repos/$REPO/commits/$BRANCH" "$TMP/sha" "application/vnd.github.sha" 30
if is_offline; then
  if installed; then log "Kein Internet erreichbar – Update-Check übersprungen."; systemctl start jarvis 2>/dev/null; exit 0; fi
  fail "Keine Verbindung zu GitHub" "Der Pi hat kein Internet oder DNS funktioniert nicht." "Prüfe das Netzwerk:  ping -c2 github.com   – dann erneut:  sudo $BASE/jarvis-updater.sh" "$(cat "$TMP/curl.err")"
fi
[ "$CURL_RC" -ne 0 ] && fail "Download-Programm (curl) meldet Fehler $CURL_RC" "Die Verbindung zu GitHub ist fehlgeschlagen." "Erneut versuchen; bei Dauerproblem Netzwerk prüfen." "$(cat "$TMP/curl.err")"
[ "$HTTP_CODE" = "200" ] || explain_http "$TMP/sha"
REMOTE_SHA="$(tr -d '[:space:]' < "$TMP/sha")"
echo "$REMOTE_SHA" | grep -Eq '^[0-9a-f]{40}$' || fail "Unerwartete Antwort von GitHub" "Statt einer Versionsnummer kam etwas anderes zurück." "Später erneut versuchen." "$(head -c 200 "$TMP/sha")"

LOCAL_SHA="$(cat "$DATA/version" 2>/dev/null || true)"
if [ "${FORCE:-0}" != 1 ] && installed && [ "$LOCAL_SHA" = "$REMOTE_SHA" ]; then
  systemctl is-active --quiet jarvis || systemctl start jarvis
  log "Aktuell (${REMOTE_SHA:0:7}) – nichts zu tun."
  exit 0
fi
log "Neue Version ${REMOTE_SHA:0:7} (bisher: ${LOCAL_SHA:0:7}${LOCAL_SHA:+}) – starte Update …"

# ---------- 2) Herunterladen ----------
http_get "https://api.github.com/repos/$REPO/zipball/$BRANCH" "$TMP/src.zip" "application/vnd.github+json" 600
if is_offline; then fail "Download abgebrochen" "Die Verbindung riss während des Downloads ab." "Netzwerk prüfen; der Timer versucht es in 10 Minuten erneut." "$(cat "$TMP/curl.err")"; fi
[ "$HTTP_CODE" = "200" ] || explain_http "$TMP/src.zip"
mkdir -p "$TMP/x"
unzip -q "$TMP/src.zip" -d "$TMP/x" 2>"$TMP/unzip.err" || fail "ZIP-Datei beschädigt" "Der Download ist unvollständig oder defekt." "Erneut versuchen." "$(cat "$TMP/unzip.err")"
SRC="$(find "$TMP/x" -maxdepth 3 -type d -name jarvis-pi | head -n1)"
[ -n "$SRC" ] || fail "Ordner 'jarvis-pi' fehlt im Repository" "Der Download klappte, aber im Repo liegt kein Ordner 'jarvis-pi'." "Repo so aufbauen, dass 'jarvis-pi' und 'jarvis-desktop' direkt im Hauptordner liegen."
for f in server.py requirements.txt; do [ -f "$SRC/$f" ] || fail "Datei '$f' fehlt in jarvis-pi" "Das Repo enthält nicht alle nötigen Dateien." "Lade den kompletten Ordner jarvis-pi hoch."; done

# ---------- 3) Alte Version entfernen, neue einsetzen ----------
systemctl stop jarvis 2>/dev/null
rm -rf "$APP.old"
[ -d "$APP" ] && mv "$APP" "$APP.old"
SWAPPED=1
mv "$SRC" "$APP"
if [ -f "$DATA/.env" ]; then cp "$DATA/.env" "$APP/.env"; chmod 600 "$APP/.env"
else fail ".env fehlt" "Es gibt keine Datei $DATA/.env mit Token und API-Keys." "Führe pi-setup.sh erneut aus oder lege die Datei aus .env.example an."; fi
[ "${FORCE:-0}" = 1 ] && rm -rf "$VENV"
chown -R "$JUSER:$JUSER" "$BASE"

# ---------- 4) Python-Umgebung ----------
if [ ! -x "$VENV/bin/python" ]; then
  log "Erstelle Python-Umgebung …"
  runuser -u "$JUSER" -- python3 -m venv "$VENV" 2>"$TMP/venv.err" || fail "Python-Umgebung konnte nicht erstellt werden" "Das Paket 'python3-venv' fehlt oder der Speicher ist voll." "Installiere:  sudo apt install -y python3-venv   und starte das Update erneut." "$(cat "$TMP/venv.err")"
fi
log "Installiere Python-Pakete (beim ersten Mal einige Minuten) …"
if ! runuser -u "$JUSER" -- "$VENV/bin/pip" install --disable-pip-version-check -r "$APP/requirements.txt" >"$TMP/pip.log" 2>&1; then
  if grep -qiE 'name resolution|connection|timed out|ReadTimeout' "$TMP/pip.log"; then T="Paket-Download gescheitert (Netzwerk)"; W="pip konnte pypi.org nicht erreichen."; H="Netzwerk prüfen, dann erneut:  sudo $BASE/jarvis-updater.sh"
  elif grep -qiE 'No space left' "$TMP/pip.log"; then T="Speicherkarte voll"; W="Auf der SD-Karte/SSD ist kein Platz mehr."; H="Platz schaffen (df -h zeigt die Belegung; sudo apt clean) und erneut versuchen."
  elif grep -qiE 'gcc|error: command|Failed building wheel' "$TMP/pip.log"; then T="Ein Paket konnte nicht gebaut werden"; W="Für ein Paket fehlen Build-Werkzeuge."; H="Installiere:  sudo apt install -y build-essential python3-dev   und starte erneut."
  elif grep -qiE 'No matching distribution|Could not find a version' "$TMP/pip.log"; then T="Ein Paket wurde nicht gefunden"; W="In requirements.txt steht ein Paket/eine Version, die es nicht gibt."; H="requirements.txt im Repo prüfen (Tippfehler? Version zu neu?)."
  else T="pip-Installation fehlgeschlagen"; W="Ein Python-Paket ließ sich nicht installieren."; H="Details unten ansehen oder mit FORCE=1 neu aufsetzen:  sudo FORCE=1 $BASE/jarvis-updater.sh"; fi
  fail "$T" "$W" "$H" "$(tail -n 15 "$TMP/pip.log")"
fi

# ---------- 5) Starten & prüfen ----------
systemctl start jarvis
PORT="$(grep -E '^PORT=' "$APP/.env" | tail -n1 | cut -d= -f2 | tr -d '[:space:]')"; PORT="${PORT:-8765}"
OK=0; for _ in $(seq 1 20); do sleep 1; if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then OK=1; break; fi; done
[ "$OK" = 1 ] || fail "Der neue Jarvis-Server startet nicht" "Der Dienst läuft nicht oder antwortet nicht auf Port $PORT. Meist ist ein Python-Fehler im neuen Code oder in der .env schuld." "Die neue Version wurde zurückgenommen. Fehler im Code beheben und neu hochladen." "$(journalctl -u jarvis -n 15 --no-pager 2>/dev/null)"

# ---------- 6) Fertig ----------
echo "$REMOTE_SHA" > "$DATA/version"
rm -rf "$APP.old"; SWAPPED=0
if [ -f "$APP/jarvis-updater.sh" ] && ! cmp -s "$APP/jarvis-updater.sh" "$BASE/jarvis-updater.sh"; then
  install -m 755 "$APP/jarvis-updater.sh" "$BASE/jarvis-updater.sh.new" && mv -f "$BASE/jarvis-updater.sh.new" "$BASE/jarvis-updater.sh"
  log "Updater selbst aktualisiert."
fi
chown -R "$JUSER:$JUSER" "$BASE"
log "✅ Update auf ${REMOTE_SHA:0:7} erfolgreich. Jarvis läuft."
exit 0
