#!/bin/bash
# 模擬の Cognito でログインし、セッションのクッキーを $1 のファイルに書く。
# 2つ目の引数に JSON を渡すと、その人でログインする（例: '{"email":"a@example.co.jp","username":"sub-a","groups":["claude-power"]}'）。
# 終わったら、ログインの結果（最後の HTTP の状態コード）を出す
T="$(cd "$(dirname "$0")" && pwd)"
J="$1"; rm -f "$J"
if [ -n "$2" ]; then printf '%s' "$2" > "$T/idp-user.json"; else rm -f "$T/idp-user.json"; fi
curl -s -L -c "$J" -b "$J" -o /tmp/ctest-login.body -w '%{http_code}' http://127.0.0.1:18765/login
rm -f "$T/idp-user.json"
