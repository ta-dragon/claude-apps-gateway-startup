#!/bin/bash
# 管理画面 API のテスト（up.sh 起動後に実行）
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
B=http://127.0.0.1:18765; J=/tmp/ctest-cookies; rm -f $J
pass=0; failn=0
ok() { if [ "$1" = "$2" ]; then pass=$((pass+1)); echo "PASS $3"; else failn=$((failn+1)); echo "FAIL $3 (want $2 got $1)"; fi; }
code() { curl -s -o /tmp/ct.body -w '%{http_code}' "$@"; }
A() { local m=$1 p=$2; shift 2; code -b $J -X "$m" -H 'X-Console: 1' -H 'Content-Type: application/json' "$B/api/$p" "$@"; }
body() { cat /tmp/ct.body; echo; }
jqb() { python3 -c "import json,sys; d=json.load(open('/tmp/ct.body')); print(eval(sys.argv[1]))" "$1"; }
echo "== セキュリティ"
ok "$(code $B/)" 302 "ログインしていなければ、ログインへ移る"
grep -q "^Location: /login" <(curl -s -D - -o /dev/null $B/) && ok 1 1 "移る先は /login" || ok 0 1 "移る先は /login"
ok "$(code $B/api/status)" 401 "ログインしていなければ API は 401"
ok "$(code -b 'acs=wrong' $B/api/status)" 401 "知らないセッションは 401"
ok "$(code $B/healthz)" 200 "ヘルスチェックはログインなしで返す"
ok "$(code -H 'Host: 10.0.1.23:18765' $B/healthz)" 200 "ヘルスチェックは Host を問わない"
ok "$(bash login.sh $J)" 200 "管理者グループの人はログインできる"
grep -q "Claude ゲートウェイ管理画面" /tmp/ctest-login.body && ok 1 1 "ログイン後に画面が開く" || ok 0 1 "ログイン後に画面が開く"
grep -q "#HttpOnly_127.0.0.1.*	acs	" $J && ok 1 1 "セッションのクッキーは HttpOnly" || ok 0 1 "セッションのクッキーは HttpOnly"
ok "$(code -b $J $B/)" 200 "クッキーで画面"
A GET status >/dev/null; ok "$(jqb 'd["user"]')" admin@example.co.jp "ログイン中の人"
ok "$(code -b $J -H 'Host: evil.example:8765' $B/api/status)" 421 "Host 違いは 421（DNS rebinding 対策）"
ok "$(code -b $J -X POST -H 'Content-Type: application/json' -d '{}' $B/api/limits)" 403 "X-Console なしの変更は 403"
ok "$(code -b $J -X POST -H 'X-Console: 1' -H 'Origin: http://evil.example' -H 'Content-Type: application/json' -d '{}' $B/api/limits)" 403 "他 Origin の変更は 403"
ok "$(code -b $J -X POST -H 'X-Console: 1' -H 'Content-Type: text/plain' -d '{}' $B/api/limits)" 415 "JSON 以外は 415"
ok "$(code -b $J $B/../console.py)" 404 "静的ファイルの外は 404"
ok "$(code -b $J $B/%2e%2e/console.py)" 404 "エンコードしたパス移動も 404"
A GET status >/dev/null; grep -q "$(cat /tmp/ctest-wkey)" /tmp/ct.body && ok leak noleak "status にキーが出ない" || ok 1 1 "status にキーが出ない"
echo "== ユーザー"
ok "$(A GET users)" 200 "一覧"
ok "$(jqb 'len(d["users"])')" 3 "3人"
ok "$(jqb '[u for u in d["users"] if u["email"]=="a@example.co.jp"][0]["usage"]["monthly"]["spend"]')" 173.5 "a の今月の利用額"
ok "$(jqb '[u for u in d["users"] if u["email"]=="c@example.co.jp"][0]["usage"]["daily"]["spend"]')" 0 "未利用の c は 0"
ok "$(A POST users -d '{"email":"new@example.co.jp","groups":["claude-standard"]}')" 200 "追加"
ok "$(A POST users -d '{"email":"new@example.co.jp","groups":["claude-standard"]}')" 502 "同じ人の再追加は失敗"
ok "$(jqb '"aws: [ERROR]" in d["error"]')" False "エラーの文に aws CLI v2 の前置きを出さない"
ok "$(jqb '"UsernameExistsException" in d["error"]')" True "エラーの文に理由が残る"
ok "$(A POST users -d '{"email":"x@other.com","groups":[]}')" 400 "許可ドメイン外は 400"; body
ok "$(A POST users -d '{"email":"bad","groups":[]}')" 400 "形式違いは 400"
ok "$(A POST users -d '{"email":"n2@example.co.jp","groups":["nope"]}')" 400 "存在しないグループは 400"
NU=$(python3 -c "import json;d=json.load(open('mock-state.json'));print([u['Username'] for u in d['users'].values() if u['email']=='new@example.co.jp'][0])")
ok "$(python3 -c "import json;d=json.load(open('mock-state.json'));print(d['users']['$NU']['groups'])")" "['claude-standard']" "追加した人は claude-standard"
ok "$(A POST "users/$NU/groups" -d '{"groups":["claude-power","claude-admins"]}')" 200 "グループ変更"
ok "$(python3 -c "import json;d=json.load(open('mock-state.json'));print(sorted(d['users']['$NU']['groups']))")" "['claude-admins', 'claude-power']" "変更後のグループ"
ok "$(A POST "users/$NU/disable")" 200 "無効化"
grep -q "admin-user-global-sign-out --user-pool-id ap-northeast-1_TestPool1 --username $NU" mock.log && ok 1 1 "無効化でサインアウトも実行" || ok 0 1 "無効化でサインアウトも実行"
ok "$(python3 -c "import json;d=json.load(open('mock-state.json'));print(d['users']['$NU']['Enabled'])")" False "無効になった"
ok "$(A POST "users/$NU/enable")" 200 "有効化"
ok "$(A POST "users/..%2f..%2fx/disable")" 400 "不正なユーザー名は 400"
echo "== 上限"
ok "$(A POST limits -d "{\"scope\":{\"type\":\"user\",\"user_id\":\"$NU\"},\"period\":\"daily\",\"amount\":\"500\"}")" 200 "個人の日次上限"
ok "$(A POST limits -d '{"scope":{"type":"rbac_group","rbac_group_id":"claude-standard"},"period":"monthly","amount":"10000"}')" 200 "グループの月次上限"
ok "$(A POST limits -d '{"scope":{"type":"rbac_group","rbac_group_id":"claude-admins"},"period":"weekly","amount":null}')" 200 "上限なし"
ok "$(A POST limits -d '{"scope":{"type":"organization"},"period":"monthly","amount":"5000"}')" 200 "全社の月次"
ok "$(A POST limits -d '{"scope":{"type":"user","user_id":"sub-a"},"period":"hourly","amount":"1"}')" 400 "期間違いは 400"
ok "$(A POST limits -d '{"scope":{"type":"user","user_id":"sub-a"},"period":"daily","amount":"1.5"}')" 400 "小数は 400"
ok "$(A GET limits)" 200 "上限一覧"
ok "$(jqb 'len(d["limits"])')" 4 "4件"
ok "$(jqb '[l["email"] for l in d["limits"] if l["scope"]["type"]=="user"][0]')" new@example.co.jp "個人上限にメールを付ける"
LID=$(jqb '[l["id"] for l in d["limits"] if l["scope"]["type"]=="organization"][0]')
ok "$(A DELETE "limits/$LID")" 200 "上限の削除"
ok "$(A DELETE "limits/bad-id")" 400 "不正な ID は 400"
A GET users >/dev/null
ok "$(jqb '[u for u in d["users"] if u["email"]=="b@example.co.jp"][0]["usage"]["monthly"]["limit"]')" 10000 "b にグループ上限が効く"
echo "== ユーザー削除で個人上限も消える"
ok "$(A DELETE "users/$NU")" 200 "削除"; body
A GET limits >/dev/null
ok "$(jqb 'len([l for l in d["limits"] if l["scope"]["type"]=="user"])')" 0 "個人上限が残っていない"
echo "== グループ"
ok "$(A GET groups)" 200 "グループ一覧"
ok "$(jqb '[g for g in d["groups"] if g["name"]=="claude-power"][0]["usage"]["monthly"]')" 173.5 "claude-power の今月"
ok "$(jqb '[g for g in d["groups"] if g["name"]=="claude-power"][0]["members"]')" 1 "claude-power の人数"
ok "$(A POST groups -d '{"name":"claude-sales","description":"営業","models":["claude-sonnet-5-5","claude-haiku-5-5"]}')" 200 "モデル付きで追加"; body
ok "$(A POST groups -d '{"name":"bad name"}')" 400 "不正な名前は 400"
ok "$(A POST groups -d '{"name":"claude-sales"}')" 400 "重複は 400"
ok "$(A GET policies)" 200 "ポリシー"
ok "$(jqb '[p["groups"] for p in d["policies"]]')" "[['claude-power', 'claude-admins'], ['claude-standard'], ['claude-sales'], []]" "全員向けの直前に追加"
ok "$(jqb 'd["ng"]')" "[]" "NG なし"
ok "$(A DELETE groups/claude-sales)" 400 "ポリシーで使われているグループは削除できない"; body
ok "$(A DELETE groups/claude-standard)" 400 "メンバーがいるグループは削除できない"; body
ok "$(A POST groups -d '{"name":"tmp-g"}')" 200 "モデルなしで追加"
ok "$(A POST limits -d '{"scope":{"type":"rbac_group","rbac_group_id":"tmp-g"},"period":"daily","amount":"100"}')" 200 "tmp-g に上限"
ok "$(A DELETE groups/tmp-g)" 200 "tmp-g を削除"
A GET limits >/dev/null
ok "$(jqb 'len([l for l in d["limits"] if l["scope"].get("rbac_group_id")=="tmp-g"])')" 0 "tmp-g の上限も消えた"
echo "== 利用料レポート"
S=$(date -u -d '-7 days' +%F); E=$(date -u -d tomorrow +%F)
ok "$(A GET "report?by=actor&start=$S&end=$E")" 200 "ユーザー別"
ok "$(jqb '[(r["email"], r["cents"]) for r in d["rows"]]')" "[('a@example.co.jp', 173.5), ('b@example.co.jp', 40.0)]" "ユーザー別の額"
ok "$(A GET "report?by=rbac_group_id&start=$S&end=$E")" 200 "グループ別"
ok "$(jqb '[(r["group"], r["cents"]) for r in d["rows"]]')" "[('claude-power', 173.5), ('claude-standard', 40.0)]" "グループ別の額"
ok "$(A GET "report?by=actor&start=2026-10-01&end=2026-11-15")" 400 "31日超は 400"
ok "$(A GET "report?by=bogus&start=$S&end=$E")" 400 "by 違いは 400"
echo "== 監査ログ"
grep -q '"type": "audit".*"by": "admin@example.co.jp", "action": "user.create"' console.out && ok 1 1 "監査ログに user.create と操作した人" || ok 0 1 "監査ログに user.create と操作した人"
grep -q "$(cat /tmp/ctest-wkey)" console.out && ok leak noleak "ログにキーなし" || ok 1 1 "ログにキーなし"
grep -q "$(cat /tmp/ctest-client-secret)" console.out && ok leak noleak "ログにクライアントシークレットなし" || ok 1 1 "ログにクライアントシークレットなし"
echo "== 結果: PASS $pass / FAIL $failn"
