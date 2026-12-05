#!/bin/bash
# E2E 用: テスト環境のゲートウェイだけを止める（管理画面は動かしたまま）。元に戻すには fresh.sh
pkill -f "claude gateway" 2>/dev/null
for i in $(seq 1 20); do pgrep -f "claude gateway" >/dev/null || exit 0; sleep 0.25; done
