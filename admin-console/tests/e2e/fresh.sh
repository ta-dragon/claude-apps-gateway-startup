#!/bin/bash
# E2E 用: テスト環境を作り直し、管理画面の URL を出す。
# up.sh を裏で起動したまま戻る（ゲートウェイと管理画面は動き続ける）
T="$(cd "$(dirname "$0")/.." && pwd)"; cd "$T"
pkill -f "scripts/deploy.sh" 2>/dev/null; pkill -f "aws/apply.sh" 2>/dev/null
rm -f gwdir/fake-sleep gwdir/fake-rc mock-fail console.out
setsid nohup bash up.sh > /dev/null 2>&1 < /dev/null &
for i in $(seq 1 120); do grep -q '^管理画面:' console.out 2>/dev/null && break; sleep 0.25; done
grep -q '^管理画面:' console.out && echo http://127.0.0.1:18765/ || { echo "管理画面が起動しませんでした" >&2; cat console.out >&2; exit 1; }
