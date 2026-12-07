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
echo "== 結果: PASS $pass / FAIL $failn"
