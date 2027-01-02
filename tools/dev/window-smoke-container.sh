#!/usr/bin/env bash
# The PDF renderer alone (tests/desktop/webkitgtk_export.py, seconds), then the real-window smoke
# (tests/desktop/window_smoke.py) in the gate container (T-460, D-732, T-619).
#
#   node tools/dev/gate.mjs --log <dir> <name> -- bash tools/dev/window-smoke-container.sh [--watch-seconds <n>]
#
# What the container needs that a desktop has: a display (Xvfb, started here; `xvfb-run` needs
# `xauth`, which the former Debian image lacked and the Ubuntu image has, so starting Xvfb itself works in
# both), the desktop venv with PyGObject, WebKitGTK and pywebview
# (/opt/desktop-venv, see tools/dev/gates.Dockerfile). No AppIndicator typelib is installed, so
# `import pystray` raises ValueError as on such a desktop, and the app starts without a tray icon.
set -u

export PYTHONPATH=src
export DISPLAY=:99
unset PYSTRAY_BACKEND

Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp > /tmp/xvfb.log 2>&1 &
xvfb=$!
trap 'kill "$xvfb" 2> /dev/null' EXIT

for _ in $(seq 1 50); do
  [ -S /tmp/.X11-unix/X99 ] && break
  sleep 0.2
done

/opt/desktop-venv/bin/python tests/desktop/webkitgtk_export.py || exit 1
/opt/desktop-venv/bin/python tests/desktop/window_smoke.py "$@"
