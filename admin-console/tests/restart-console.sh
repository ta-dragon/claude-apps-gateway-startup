#!/bin/bash
# 状態（mock-state・data・gw）を消さずに、管理画面だけを再起動する
T="$(cd "$(dirname "$0")" && pwd)"; CONSOLE_DIR="$(cd "$T/.." && pwd)"
pkill -f "admin-console/console.py" 2>/dev/null; sleep 1
export MOCK_STATE="$T/mock-state.json" MOCK_LOG="$T/mock.log" MOCK_ADMIN_KEY="$(cat /tmp/ctest-wkey)"
export PATH="$T/bin:$PATH" AWS_REGION=ap-northeast-1 GATEWAY_DIR="$T/gw" GW=http://127.0.0.1:18080 CONSOLE_DATA_DIR="$T/data"
setsid nohup python3 "$CONSOLE_DIR/console.py" > "$T/console.out" 2>&1 < /dev/null &
for i in $(seq 1 20); do grep -q '?t=' "$T/console.out" 2>/dev/null && break; sleep 0.5; done
cat "$T/console.out"
