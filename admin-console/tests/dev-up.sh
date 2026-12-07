#!/bin/bash
# 開発用: 環境を作り直してデモ用の部署を入れる（up.sh を裏で動かす）
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
rm -f console.out
setsid nohup bash up.sh > /dev/null 2>&1 < /dev/null &
for i in $(seq 1 60); do grep -q '^管理画面:' console.out 2>/dev/null && break; sleep 0.5; done
bash demo-tags.sh
echo "http://127.0.0.1:18765/ を開くと、模擬の Cognito で admin@example.co.jp としてログインします"
