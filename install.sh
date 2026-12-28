#!/usr/bin/env bash
# Supercharge Standalone – Installation und Update in einem Debian-/Ubuntu-Container (z. B. Proxmox-LXC).
#
#   curl -fsSL https://raw.githubusercontent.com/vogi13/supercharge-standalone/main/install.sh | bash
#
# Erneut ausführen = Update (Einstellungen, Ladekurven und Statistik bleiben erhalten).
set -euo pipefail

REPO="${SUPERCHARGE_REPO:-https://github.com/vogi13/supercharge-standalone.git}"
ZIEL="/opt/supercharge"
DATEN="/var/lib/supercharge"
NODE_MIN=22

[ "$(id -u)" -eq 0 ] || { echo "Bitte als root ausführen."; exit 1; }
command -v apt-get >/dev/null || { echo "Dieses Skript ist für Debian/Ubuntu (apt)."; exit 1; }
export DEBIAN_FRONTEND=noninteractive

echo "==> Pakete"
apt-get update -qq
apt-get install -y -qq curl ca-certificates git >/dev/null

node_ok() { command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge "$NODE_MIN" ]; }
if ! node_ok; then
  echo "==> Node.js ${NODE_MIN} (NodeSource)"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MIN}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
node_ok || { echo "Node.js ${NODE_MIN} oder neuer konnte nicht installiert werden."; exit 1; }
echo "    Node.js $(node -v)"

echo "==> Benutzer und Datenordner"
id supercharge >/dev/null 2>&1 || useradd --system --home-dir "$DATEN" --shell /usr/sbin/nologin supercharge
install -d -o supercharge -g supercharge -m 0750 "$DATEN"

if [ -d "$ZIEL/.git" ]; then
  echo "==> Update"
  git -C "$ZIEL" fetch -q origin main
  git -C "$ZIEL" reset -q --hard origin/main
else
  echo "==> Herunterladen"
  rm -rf "$ZIEL"
  git clone -q --depth 1 "$REPO" "$ZIEL"
fi
echo "    Version $(node -p "require('$ZIEL/package.json').version")"

echo "==> Dienst"
install -m 0644 "$ZIEL/supercharge.service" /etc/systemd/system/supercharge.service
systemctl daemon-reload
systemctl enable -q supercharge
systemctl restart supercharge
sleep 2
systemctl is-active -q supercharge || { echo "Der Dienst läuft nicht – Fehler anzeigen mit: journalctl -u supercharge -n 50"; exit 1; }

PORT=$(node -e "try{console.log(require('$DATEN/config.json').app.port||8095)}catch(e){console.log(8095)}")
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo
echo "Fertig. Supercharge läuft:  http://${IP:-<IP-des-Containers>}:${PORT}/"
echo "Einrichtung:                http://${IP:-<IP-des-Containers>}:${PORT}/einrichtung"
echo "Protokoll:                  journalctl -u supercharge -f"
