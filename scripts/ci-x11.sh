#!/usr/bin/env bash
# Linux-only opt-in check. Requires xvfb, xauth, x11vnc and python3-tk.
set -euo pipefail

if [[ ${DESKPORT_REAL_VNC:-} != 1 || $(uname -s) != Linux ]]; then
  echo 'Run on Linux with DESKPORT_REAL_VNC=1.' >&2
  exit 2
fi

cd "$(dirname "$0")/.."
if [[ ${1:-} != --inside-xvfb ]]; then
  exec xvfb-run -a -s '-screen 0 800x600x24 -nolisten tcp' bash scripts/ci-x11.sh --inside-xvfb
fi

umask 077
scratch=$(mktemp -d -t deskport-x11.XXXXXXXX)
app_pid=''
vnc_pid=''
cleanup() {
  if [[ -n $vnc_pid ]]; then kill "$vnc_pid" 2>/dev/null || true; wait "$vnc_pid" 2>/dev/null || true; fi
  if [[ -n $app_pid ]]; then kill "$app_pid" 2>/dev/null || true; wait "$app_pid" 2>/dev/null || true; fi
  rm -f -- "$scratch/pass" "$scratch/result" "$scratch/ready" "$scratch/server.log"
  rmdir -- "$scratch"
}
trap cleanup EXIT

export DESKPORT_X11_PASSWORD_FILE="$scratch/pass"
export DESKPORT_X11_RESULT="$scratch/result"
export DESKPORT_X11_READY="$scratch/ready"
export DESKPORT_SCREEN_ORIGIN='http://127.0.0.1:4176'
export DESKPORT_VNC_HOST='127.0.0.1'
unset DESKPORT_CONFIG DESKPORT_TOKEN
python3 -c 'import secrets; print(secrets.token_hex(4))' > "$DESKPORT_X11_PASSWORD_FILE"
touch "$DESKPORT_X11_RESULT"
python3 e2e/fixtures/x11-window.py &
app_pid=$!
for _ in {1..100}; do
  [[ -f $DESKPORT_X11_READY ]] && break
  kill -0 "$app_pid"
  sleep .1
done
[[ -f $DESKPORT_X11_READY ]] || { echo 'X11 test window failed to initialize.' >&2; exit 1; }

# x11vnc chooses a free port, reports it on stdout, and listens only on loopback.
x11vnc -norc -display "$DISPLAY" -localhost -no6 -listen 127.0.0.1 -autoport 25889 \
  -passwdfile "$DESKPORT_X11_PASSWORD_FILE" -forever -noxdamage > "$scratch/server.log" 2>&1 &
vnc_pid=$!
port=''
for _ in {1..100}; do
  port=$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "$scratch/server.log")
  [[ -n $port ]] && break
  kill -0 "$vnc_pid" || { cat "$scratch/server.log" >&2; exit 1; }
  sleep .1
done
[[ $port =~ ^[0-9]+$ ]] || { echo 'x11vnc failed to report its listening port.' >&2; exit 1; }
export DESKPORT_VNC_PORT="$port"
npm run test:browser -- e2e/linux-desktop.spec.js --project=desktop-chromium --workers=1
