#!/usr/bin/env bash
# Sets this Linux up as a server of the deck: Node, Claude Code, the deck as a service, and the hub. Made for WSL's Ubuntu, where Claude's
# sessions have the GPU of the Windows PC; windows.ps1 beside this file starts it there. It can be run again at any time.
#   bash wsl.sh https://your-hub [code]
#   DECK_NO_SERVICE=1  everything but the service, the sign-in and the hub        DECK_REPO=...  your own fork
set -euo pipefail

HUB="${1:-}"
HUB="${HUB%/}"
CODE="${2:-}"
REPO="${DECK_REPO:-https://github.com/James9074/deck.git}"
D="$HOME/.local/share/deck"
C="$HOME/.config/deck"
B="$HOME/.local/bin"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }
ask() { local a; read -r -p "$1 " a < /dev/tty || return 1; printf '%s' "$a"; }
own() { local p; p="$(command -v "$1" 2>/dev/null)" || return 1; case "$p" in /mnt/*) return 1 ;; esac; } # not what Windows has on its PATH

[ -n "$HUB" ] || [ -n "${DECK_NO_SERVICE:-}" ] || die "Which hub? bash wsl.sh https://your-hub [code]"

cd "$HOME"
[ "$(id -u)" -ne 0 ] || die "This is root. Create a user of your own in Ubuntu first (the Ubuntu app asks for one when it is opened the first time), then run this again."
mkdir -p "$B" "$C"
export PATH="$B:$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/mnt/' | paste -sd: -)"

if [ -z "${DECK_NO_SERVICE:-}" ] && [ ! -d /run/systemd/system ]; then
  say "Turning systemd on"
  grep -qs '^systemd=true' /etc/wsl.conf || printf '\n[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf > /dev/null
  die "Now run this in PowerShell, and then the setup again:  wsl --shutdown"
fi

say "Packages"
missing=""
for p in git curl ca-certificates tar xz-utils build-essential python3 procps openssh-client; do dpkg -s "$p" > /dev/null 2>&1 || missing="$missing $p"; done
if [ -n "$missing" ]; then
  echo "To install:$missing (sudo asks for your Ubuntu password)"
  sudo apt-get update -qq
  # shellcheck disable=SC2086
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $missing
fi

say "Node 22"
if ! own node || ! node -e 'const [a, b] = process.versions.node.split("."); process.exit(a > 22 || (a == 22 && b >= 12) ? 0 : 1)'; then
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die "No Node for $(uname -m) here" ;; esac
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/SHASUMS256.txt" https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt
  file="$(grep -o "node-v22[0-9.]*-linux-$arch.tar.xz" "$tmp/SHASUMS256.txt" | head -1)"
  curl -fSL --progress-bar -o "$tmp/$file" "https://nodejs.org/dist/latest-v22.x/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "The download of Node is not what nodejs.org says it is."
  mkdir -p "$HOME/.local/share/node"
  tar -xJf "$tmp/$file" -C "$HOME/.local/share/node"
  for x in node npm npx; do ln -sf "$HOME/.local/share/node/${file%.tar.xz}/bin/$x" "$B/$x"; done
  rm -rf "$tmp"
  hash -r
fi
echo "node $(node --version)"

say "Claude Code"
own claude || curl -fsSL https://claude.ai/install.sh | bash
hash -r
own claude || die "claude was not found after its installer ran. Look above, then run this again."

if [ ! -f "$D/launcher.mjs" ]; then
  say "The deck"
  tmp="$(mktemp -d)"
  git clone -q --depth 1 "$REPO" "$tmp/deck" || die "$REPO cannot be cloned. Look above, then run this again."
  (cd "$tmp/deck" && node scripts/launcher.mjs install)
  rm -rf "$tmp"
fi
# Node does not look at the system's certificates by itself, and the hub may have one of your own CA
grep -qs '^NODE_EXTRA_CA_CERTS=' "$C/env" || echo 'NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt' >> "$C/env"

if [ -n "${DECK_NO_SERVICE:-}" ]; then say "Installed, without the service"; exit 0; fi

say "The service"
sudo loginctl enable-linger "$USER"
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
for _ in $(seq 1 30); do systemctl --user show-environment > /dev/null 2>&1 && break; sleep 0.5; done
systemctl --user daemon-reload
systemctl --user enable --now deck
for _ in $(seq 1 60); do curl -fsS -m 2 http://127.0.0.1:7433/healthz > /dev/null 2>&1 && break; sleep 1; done
curl -fsS -m 2 http://127.0.0.1:7433/healthz > /dev/null || die "The deck does not answer. Its log: journalctl --user -u deck -n 50"
echo "running"

say "Claude's sign-in"
if claude auth status 2> /dev/null | grep -q '"loggedIn": *true'; then echo "signed in"; else claude auth login < /dev/tty; fi

say "The GPU"
smi="$(command -v nvidia-smi || echo /usr/lib/wsl/lib/nvidia-smi)"
"$smi" -L 2> /dev/null || echo "No NVIDIA GPU to be seen. Update the NVIDIA driver in Windows; never install one in Ubuntu."

say "The hub"
# how it is with the hub, its address, and why not: "online https://... ", or "none"
hub() { { node "$D/launcher.mjs" status 2> /dev/null || true; } | node -e 'let s = ""; process.stdin.on("data", d => { s += d; }).on("end", () => { let h = null; try { h = JSON.parse(s).hub; } catch {} console.log(h ? [h.status, h.url, h.error || ""].join(" ") : "none"); });'; }
look() { local n; for n in $(seq 1 30); do read -r how url why <<< "$(hub)"; case "$how" in online | refused | none) break ;; esac; sleep 0.5; done; } # one that has just started has not asked yet
how=""; url=""; why=""; here=""
look
[ "${url#*://}" = "${HUB#*://}" ] && case "$why" in *"Join it again"*) echo "$why" ;; *) here=1 ;; esac
if [ -n "$here" ] && [ -z "$CODE" ]; then
  echo "joined before"
else
  for _ in 1 2 3 4 5; do
    if [ -z "$CODE" ]; then CODE="$(ask "Press + in the deck and type the code it shows (XXXXX-XXXXX):")" || die "There is no terminal to ask on."; fi
    if node "$D/launcher.mjs" join "$HUB" "$CODE"; then here=1; break; fi
    CODE=""
    [ -z "$here" ] || break # the hub has this machine already, and that is as good
  done
  [ -n "$here" ] || die "Not joined yet. Run this again with a new code."
  look
fi
[ "$how" = online ] || die "It is joined, and not connected: ${why:-the hub does not answer.} It goes on trying. Its log: journalctl --user -u deck -n 50"

printf '\nDone. This machine has a tab of its own in the deck: %s\n' "$HUB"
