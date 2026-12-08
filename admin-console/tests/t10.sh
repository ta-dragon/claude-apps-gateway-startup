#!/bin/bash
# ログインのテスト: 管理者グループの人だけが入れる・ID トークンの確かめ・ログイン CSRF・ログアウト・権限の確かめ直し
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
B=http://127.0.0.1:18765; J=/tmp/ctest-cookies10
pass=0; failn=0
ok() { if [ "$1" = "$2" ]; then pass=$((pass+1)); echo "PASS $3"; else failn=$((failn+1)); echo "FAIL $3 (want $2 got $1)"; fi; }
code() { curl -s -o /tmp/ct10.body -w '%{http_code}' "$@"; }
has() { grep -q "$1" "${2:-/tmp/ct10.body}" && echo 1 || echo 0; }
st() { code -b $J $B/api/status; }
U() { printf '{"email":"%s","username":"%s","groups":%s%s}' "$1" "$2" "$3" "${4:+,$4}"; }

echo "== 管理者グループの人だけが入れる"
ok "$(bash login.sh $J "$(U a@example.co.jp sub-a '["claude-power"]')")" 403 "管理者グループ以外は入れない"
ok "$(has '権限がありません' /tmp/ctest-login.body)" 1 "理由を出す"
ok "$(has 'claude-admins' /tmp/ctest-login.body)" 1 "どのグループに入ればよいかを示す"
ok "$(st)" 401 "セッションはできない"
ok "$(bash login.sh $J "$(U x@example.co.jp sub-x '["claude-admins"]' '"email_verified":false')")" 403 "メールアドレスが未確認なら入れない"
ok "$(bash login.sh $J)" 200 "管理者はログインできる"
ok "$(st)" 200 "API を使える"
grep -q '"action": "login".*"ok": false' console.out && ok 1 1 "断ったログインを記録" || ok 0 1 "断ったログインを記録"

echo "== ID トークンの確かめ"
ok "$(bash login.sh $J "$(U admin@example.co.jp sub-admin '["claude-admins"]' '"iss":"http://127.0.0.1:9/other"')")" 502 "発行者が違えば入れない"
ok "$(bash login.sh $J "$(U admin@example.co.jp sub-admin '["claude-admins"]' '"aud":"other-client"')")" 502 "宛先が違えば入れない"
ok "$(bash login.sh $J "$(U admin@example.co.jp sub-admin '["claude-admins"]' '"ttl":-300')")" 400 "期限切れのトークンでは入れない"

echo "== ログインの CSRF・使い回し・移動先"
rm -f /tmp/ck10a /tmp/ck10b
AUTH=$(curl -s -c /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$B/login")
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTH")
ok "$(code -b /tmp/ck10b "$CB")" 400 "ログインを始めたのと別のブラウザでは入れない"
ok "$(has 'ブラウザと違います')" 1 "理由を出す"
ok "$(code -b /tmp/ck10a "$CB")" 400 "同じ state は2回使えない"
AUTH=$(curl -s -c /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$B/login?next=//evil.example/x")
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTH")
ok "$(curl -s -b /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$CB")" "$B/" "ほかのサイトへは移らない"
# \ はブラウザが / と読むため、/\evil.example は //evil.example と同じになる
AUTH=$(curl -s -c /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$B/login?next=/%5Cevil.example")
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTH")
ok "$(curl -s -b /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$CB")" "$B/" "\\ を使ってもほかのサイトへは移らない"
# 改行を含む戻り先で、応答にヘッダーを差し込めない
AUTH=$(curl -s -c /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$B/login?next=/%0d%0aX-Injected:%201")
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTH")
curl -s -b /tmp/ck10a -D /tmp/ct10.hdr -o /dev/null "$CB"
ok "$(grep -ci '^x-injected' /tmp/ct10.hdr)" 0 "戻り先からヘッダーを差し込めない"
ok "$(grep -i '^location:' /tmp/ct10.hdr | tr -d '\r')" "Location: /" "改行を含む戻り先は / にする"
AUTH=$(curl -s -c /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$B/login?next=/%E3%81%82")
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTH")
ok "$(curl -s -b /tmp/ck10a -o /dev/null -w '%{http_code} %{redirect_url}' "$CB")" "302 $B/" "日本語を含む戻り先でもログインできる"
AUTH=$(curl -s -c /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$B/login?next=%2F%23users")
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTH")
ok "$(curl -s -b /tmp/ck10a -o /dev/null -w '%{redirect_url}' "$CB")" "$B/#users" "開いていたタブに戻る"
ok "$(code "$B/oauth/callback?code=x&state=nothing")" 400 "知らない state は 400"
ok "$(code "$B/oauth/callback?error=access_denied&error_description=%E3%81%93%E3%81%A1%E3%82%89%E3%81%AB%E9%9B%BB%E8%A9%B1")" 403 "Cognito のエラー"
ok "$(has 'こちらに電話')" 0 "URL の文言は画面に出さない"
ok "$(has 'access_denied')" 1 "エラーコードは出す"

echo "== ログアウト"
bash login.sh $J >/dev/null
ok "$(code -b $J -X POST $B/api/logout)" 403 "画面以外からのログアウトは受け付けない"
ok "$(code -b $J -X POST -H 'X-Console: 1' $B/api/logout)" 200 "ログアウト"
python3 -c "import json; u=json.load(open('/tmp/ct10.body'))['url']; assert u.startswith('http://127.0.0.1:18090/logout?') and 'logout_uri=http%3A%2F%2F127.0.0.1%3A18765%2Flogged-out' in u, u" && ok 1 1 "Cognito のログアウトへ移る" || ok 0 1 "Cognito のログアウトへ移る"
ok "$(st)" 401 "ログアウトしたセッションは使えない"
ok "$(code $B/logged-out)" 200 "ログアウトの画面"
ok "$(code $B/style.css)" 200 "ログアウトの画面の見た目（ログインなしで読める）"
ok "$(code $B/app.js)" 302 "画面のスクリプトはログインが要る"

echo "== 権限の確かめ直し（無効化・管理者グループから外れた人は締め出す）"
python3 - <<'P'
import json; p = "mock-state.json"; s = json.load(open(p))
s["users"]["sub-admin"] = {"Username": "sub-admin", "sub": "sub-admin", "email": "admin@example.co.jp", "Enabled": True, "UserStatus": "CONFIRMED", "groups": ["claude-admins"]}
json.dump(s, open(p, "w"))
P
SESSION_RECHECK_MINUTES=0 bash restart-console.sh >/dev/null
bash login.sh $J >/dev/null
ok "$(st)" 200 "管理者グループにいる間は使える"
python3 -c "import json; p='mock-state.json'; s=json.load(open(p)); s['users']['sub-admin']['groups']=[]; json.dump(s, open(p,'w'))"
ok "$(st)" 401 "管理者グループから外れると締め出す"
grep -q '"action": "session.revoke"' console.out && ok 1 1 "締め出しを記録" || ok 0 1 "締め出しを記録"
python3 -c "import json; p='mock-state.json'; s=json.load(open(p)); s['users']['sub-admin']['groups']=['claude-admins']; s['users']['sub-admin']['Enabled']=False; json.dump(s, open(p,'w'))"
bash login.sh $J >/dev/null
ok "$(st)" 401 "無効化された人は締め出す"
python3 -c "import json; p='mock-state.json'; s=json.load(open(p)); s['users']['sub-admin']['Enabled']=True; json.dump(s, open(p,'w'))"
bash login.sh $J >/dev/null
echo "admin-get-user" > mock-fail
ok "$(st)" 200 "Cognito に問い合わせられないときは締め出さない"
rm -f mock-fail
# 問い合わせられない状態が SESSION_UNVERIFIED_MINUTES より長く続いたら、ログインし直してもらう
SESSION_RECHECK_MINUTES=0 SESSION_UNVERIFIED_MINUTES=0.02 bash restart-console.sh >/dev/null
bash login.sh $J >/dev/null
echo "admin-get-user" > mock-fail
ok "$(st)" 200 "問い合わせられなくても、少しの間は使える"
sleep 2
ok "$(st)" 401 "問い合わせられない状態が続いたら締め出す"
grep -q '"action": "session.revoke".*確かめられない状態が続いた' console.out && ok 1 1 "締め出した理由を記録" || ok 0 1 "締め出した理由を記録"
rm -f mock-fail
bash login.sh $J >/dev/null

echo "== Host と Origin"
ok "$(code -b $J -H 'Host: claude-admin.evil.example' $B/api/status)" 421 "Host 違いは 421"
ok "$(code -b $J -X POST -H 'X-Console: 1' -H 'Origin: https://claude-admin.evil.example' -H 'Content-Type: application/json' -d '{}' $B/api/limits)" 403 "ほかの Origin からの変更は 403"
echo "== 結果: PASS $pass / FAIL $failn"
