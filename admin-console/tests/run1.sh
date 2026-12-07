#!/bin/bash
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
pkill -f "scripts/deploy.sh" 2>/dev/null; pkill -f "aws/apply.sh" 2>/dev/null; rm -f mock-fail console.out
nohup bash up.sh > /dev/null 2>&1 < /dev/null &
for i in $(seq 1 60); do grep -q '^管理画面:' console.out 2>/dev/null && break; sleep 0.5; done
bash "$1" 2>&1 | grep -E "FAIL|結果"
