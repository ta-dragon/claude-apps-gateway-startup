#!/bin/bash
# 状態（mock-state・S3・gw）を消さずに、管理画面だけを再起動する（ログイン中の人は、もう一度ログインが要る）
T="$(cd "$(dirname "$0")" && pwd)"; CONSOLE_DIR="$(cd "$T/.." && pwd)"
pkill -f "admin-console/console.py" 2>/dev/null; sleep 1
. "$T/env.sh"
export MOCK_ADMIN_KEY="$(cat /tmp/ctest-wkey)"
rm -f "$T/console.out"
setsid nohup python3 "$CONSOLE_DIR/console.py" > "$T/console.out" 2>&1 < /dev/null &
for i in $(seq 1 20); do grep -q '^管理画面:' "$T/console.out" 2>/dev/null && break; sleep 0.5; done
cat "$T/console.out"
