#!/bin/sh
# log-dashboard-system: Linux / macOS launcher (Windows: start-lan.cmd or start-hidden.vbs)
cd "$(dirname "$0")" || exit 1
mkdir -p .tmp
export BIND="${BIND:-0.0.0.0}"
export PORT="${PORT:-7801}"
nohup node supervise.mjs >> .tmp/service.log 2>&1 &
echo "started: http://127.0.0.1:$PORT/ (pid $!)"
