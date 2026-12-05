#!/bin/bash
# テストで使う実物のゲートウェイ（Claude Code の claude gateway）を .bin/claude に取ってくる。
# 構築手順書と同じ固定版を使い、公開されているチェックサムと照合する。
set -e
T="$(cd "$(dirname "$0")" && pwd)"
V="${CLAUDE_VERSION:-2.1.326}"
mkdir -p "$T/.bin"; cd "$T/.bin"
if [ -x claude ]; then echo "取得済みです: $T/.bin/claude"; exit 0; fi
curl -fsSL -o claude.part "https://downloads.claude.ai/claude-code-releases/$V/linux-x64/claude"
EXP=$(curl -fsSL "https://downloads.claude.ai/claude-code-releases/$V/manifest.json" | python3 -c 'import json,sys;print(json.load(sys.stdin)["platforms"]["linux-x64"]["checksum"])')
echo "$EXP  claude.part" | sha256sum -c
mv claude.part claude; chmod +x claude
echo "取得しました: $T/.bin/claude（v$V）"
