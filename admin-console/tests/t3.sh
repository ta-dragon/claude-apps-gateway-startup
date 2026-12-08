#!/bin/bash
# 反映（deploy.sh）の流れのテスト
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
B=http://127.0.0.1:18765; J=/tmp/ctest-cookies3; rm -f $J
bash login.sh $J >/dev/null
pass=0; failn=0
ok() { if [ "$1" = "$2" ]; then pass=$((pass+1)); echo "PASS $3"; else failn=$((failn+1)); echo "FAIL $3 (want $2 got $1)"; fi; }
A() { local m=$1 p=$2; shift 2; curl -s -o /tmp/ct3.body -w '%{http_code}' -b $J -X "$m" -H 'X-Console: 1' -H 'Content-Type: application/json' "$B/api/$p" "$@"; }
jqb() { python3 -c "import json,sys; d=json.load(open('/tmp/ct3.body')); print(eval(sys.argv[1]))" "$1"; }
# 確認画面と同じく、今の etag と反映先を送って反映を始める
AP() {
  A GET policies >/dev/null; local et=$(jqb 'd["etag"]')
  A GET apply/target >/dev/null; local tg=$(jqb 'json.dumps({k:d[k] for k in ("account","hostname","pool","region","project")})')
  A POST apply -d "{\"etag\":\"$et\",\"target\":$tg}"
}
wait_done() { for i in $(seq 1 60); do A GET apply >/dev/null; s=$(jqb 'd["state"]'); [ "$s" != running ] && echo "$s" && return; sleep 1; done; echo timeout; }
A GET policies >/dev/null; ok "$(jqb 'd["deployed"]')" None "最初は反映記録なし"
echo 0 > gw/fake-rc
ok "$(AP)" 200 "反映開始"
ok "$(AP)" 409 "実行中の二重起動は 409"
ok "$(wait_done)" ok "成功で終わる"
A GET 'apply?since=0' >/dev/null
L=$(jqb '"\n".join(d["lines"])')
echo "$L" | grep -q "stamp-config: wrote" && ok 1 1 "stamp-config を実行" || ok 0 1 "stamp-config を実行"
echo "$L" | grep -q "OK: 組み立てた gateway.yaml の policies を検査しました" && ok 1 1 "検査 OK" || ok 0 1 "検査 OK"
echo "$L" | grep -q "=== Deploy Complete ===" && ok 1 1 "deploy.sh の出力" || ok 0 1 "deploy.sh の出力"
echo "$L" | grep -q "CodeBuild（claude-gateway-console-apply）で反映を始めました" && ok 1 1 "CodeBuild で実行" || ok 0 1 "CodeBuild で実行"
echo "$L" | grep -q "管理画面で確認した版の gateway.yaml.template を取りました" && ok 1 1 "確認した版のテンプレートを使う" || ok 0 1 "確認した版のテンプレートを使う"
A GET apply >/dev/null; ok "$(jqb 'd["by"]')" admin@example.co.jp "反映した人を記録"
grep -q "dummy-not-used" <<< "$L" && ok leak noleak "ログに .env のシークレットが出ない" || ok 1 1 "ログに .env のシークレットが出ない"
A GET policies >/dev/null; ok "$(jqb 'd["pending"]')" False "反映済みになる"
# モデルを変えると未反映に戻る
A GET policies >/dev/null; ET=$(jqb 'd["etag"]')
E=$(python3 -c "import json; d=json.load(open('/tmp/ct3.body')); e=[{'src':p['src'],'groups':p['groups'],'models':p['models']} for p in d['policies']]; e[1]['models']=['claude-haiku-5-5']; print(json.dumps({'etag':d['etag'],'policies':e}))")
ok "$(A POST policies -d "$E")" 200 "保存"
A GET policies >/dev/null; ok "$(jqb 'd["pending"]')" True "未反映に戻る"
# deploy.sh が失敗
echo 1 > gw/fake-rc
AP >/dev/null; ok "$(wait_done)" ng "deploy.sh 失敗で NG"
A GET policies >/dev/null; ok "$(jqb 'd["pending"]')" True "失敗したら未反映のまま"
A GET 'apply?since=0' >/dev/null; jqb '"\n".join(d["lines"])' | grep -q "deploy.sh が終了コード 1" && ok 1 1 "失敗の表示" || ok 0 1 "失敗の表示"
# stamp-config が失敗（.env に OIDC_CLIENT_ID がない）→ deploy.sh を実行しない
cp gw/.env gw/.env.bak; sed -i '/OIDC_CLIENT_ID/d' gw/.env; echo 0 > gw/fake-rc
AP >/dev/null; ok "$(wait_done)" ng "stamp 失敗で NG"
A GET 'apply?since=0' >/dev/null; jqb '"\n".join(d["lines"])' | grep -q "Claude Gateway Deploy" && ok ran notrun "deploy.sh を実行しない" || ok 1 1 "deploy.sh を実行しない"
mv gw/.env.bak gw/.env
# テンプレートを手で壊すと反映を拒否
cp s3/claude-gateway-console-test/gateway.yaml.template /tmp/t.bak
python3 - <<'P'
import re
p="s3/claude-gateway-console-test/gateway.yaml.template"; t=open(p,encoding="utf-8").read()
t=t.replace("availableModels: [claude-haiku-5-5]","availableModels: [claude-fable-5]",1); open(p,"w",encoding="utf-8").write(t)
P
ok "$(AP)" 400 "テンプレートに NG があれば反映しない"
cp /tmp/t.bak s3/claude-gateway-console-test/gateway.yaml.template

echo "== 反映は依頼（S3）から EventBridge が始める。管理画面は CodeBuild を直接始めない"
grep -q "^codebuild start-build" mock.log && ok called notcalled "管理画面は StartBuild を呼ばない" || ok 1 1 "管理画面は StartBuild を呼ばない"
grep -q "put-object .*--key apply-request.json" mock.log && ok 1 1 "依頼を S3 に置く" || ok 0 1 "依頼を S3 に置く"
# 依頼の中身を書き換えても、形が違えば deploy.sh を実行しない
echo 0 > gw/fake-rc
REQ=s3/claude-gateway-console-test/apply-request.json
python3 - "$REQ" <<'P'
import json, sys
d = json.load(open(sys.argv[1])); d["hostname"] = "x; rm -rf /"; d["deadline"] = 9999999999
open("/tmp/bad-req.json", "w").write(json.dumps(d))
P
(CONSOLE_DIR="$(cd .. && pwd)"; . ./env.sh; aws s3api put-object --bucket claude-gateway-console-test --key apply-request.json --body /tmp/bad-req.json > /dev/null)
sleep 2
L=$(tail -n 3 "$(ls -t cb/*.log | head -1)")
echo "$L" | grep -q "依頼の hostname の形が正しくありません" && ok 1 1 "形の違う依頼は使わない" || ok 0 1 "形の違う依頼は使わない"
echo "$L" | grep -q "Claude Gateway Deploy" && ok ran notrun "形の違う依頼では deploy.sh を実行しない" || ok 1 1 "形の違う依頼では deploy.sh を実行しない"
# EventBridge がビルドを始めないと、締め切りを過ぎたところで失敗にする
fresh_wait() { APPLY_START_WAIT=2 bash restart-console.sh >/dev/null; rm -f $J; bash login.sh $J >/dev/null; }
fresh_wait
echo "eventbridge" > mock-fail
ok "$(AP)" 200 "反映を依頼"
A GET apply >/dev/null; ok "$(jqb 'd["state"]')" running "始まるのを待つ間は実行中"
ok "$(AP)" 409 "待つ間は二重に依頼しない"
ok "$(wait_done)" ng "始まらなければ失敗"
A GET 'apply?since=0' >/dev/null; jqb '"\n".join(d["lines"])' | grep -q "CodeBuild（claude-gateway-console-apply）が始まりませんでした" && ok 1 1 "始まらなかったと示す" || ok 0 1 "始まらなかったと示す"
A GET policies >/dev/null; ok "$(jqb 'd["pending"]')" True "始まらなければ未反映のまま"
rm -f mock-fail
# 締め切りを過ぎてから始まったビルドは、deploy.sh を実行しない
MOCK_START_DELAY_MS=10000 APPLY_START_WAIT=2 bash restart-console.sh >/dev/null; rm -f $J; bash login.sh $J >/dev/null
AP >/dev/null; ok "$(wait_done)" ng "締め切りを過ぎて始まったビルドは失敗"
A GET 'apply?since=0' >/dev/null; L=$(jqb '"\n".join(d["lines"])')
echo "$L" | grep -q "締め切りを過ぎてから始まったビルドです" && ok 1 1 "遅れたビルドだと示す" || ok 0 1 "遅れたビルドだと示す"
echo "$L" | grep -q "Claude Gateway Deploy" && ok ran notrun "遅れたビルドでは deploy.sh を実行しない" || ok 1 1 "遅れたビルドでは deploy.sh を実行しない"
echo "== 結果: PASS $pass / FAIL $failn"
