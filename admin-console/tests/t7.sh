#!/bin/bash
# レビュー指摘の再現テスト: 反映の etag・反映先・二重起動、所属変更の失敗時の戻し、グループ削除、部署 ID の再利用
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
B=http://127.0.0.1:18765; J=/tmp/ctest-cookies7
pass=0; failn=0
ok() { if [ "$1" = "$2" ]; then pass=$((pass+1)); echo "PASS $3"; else failn=$((failn+1)); echo "FAIL $3 (want $2 got $1)"; fi; }
login() { bash login.sh $J >/dev/null; }
A() { local m=$1 p=$2; shift 2; curl -s -o /tmp/ct7.body -w '%{http_code}' -b $J -X "$m" -H 'X-Console: 1' -H 'Content-Type: application/json' "$B/api/$p" "$@"; }
jqb() { python3 -c "import json,sys; d=json.load(open('/tmp/ct7.body')); print(eval(sys.argv[1]))" "$1"; }
has() { grep -q "$1" /tmp/ct7.body && echo 1 || echo 0; }
groups_of() { python3 -c "import json,sys; st=json.load(open('mock-state.json')); print(','.join(sorted(st['users'][sys.argv[1]]['groups'])))" "$1"; }
target() { A GET apply/target >/dev/null; jqb 'json.dumps({k:d[k] for k in ("account","hostname","pool","region","project")})'; }
etag() { A GET policies >/dev/null; jqb 'd["etag"]'; }
AP() { local et=$(etag) tg=$(target); A POST apply -d "{\"etag\":\"$et\",\"target\":$tg}"; }
wait_done() { for i in $(seq 1 90); do A GET apply >/dev/null; s=$(jqb 'd["state"]'); [ "$s" != running ] && echo "$s" && return; sleep 1; done; echo timeout; }
log_has() { A GET 'apply?since=0' >/dev/null; jqb '"\n".join(d["lines"])' | grep -q "$1" && echo 1 || echo 0; }
# モデル設定の2番目のポリシーのモデルを変えて保存する
save_models() { local et=$(etag); E=$(python3 -c "import json,sys; d=json.load(open('/tmp/ct7.body')); e=[{'src':p['src'],'groups':p['groups'],'models':p['models']} for p in d['policies']]; e[1]['models']=[sys.argv[1]]; print(json.dumps({'etag':d['etag'],'policies':e}))" "$1"); A POST policies -d "$E"; }
login
echo 1 > gw/fake-sleep; echo 0 > gw/fake-rc; rm -f mock-fail

echo "== 反映: 確認した内容と反映する内容"
ok "$(A POST apply -d '{}')" 409 "etag なしは反映しない"
TG=$(target)
ok "$(A POST apply -d "{\"etag\":\"$(printf 'a%.0s' $(seq 64))\",\"target\":$TG}")" 409 "古い etag は反映しない"
ok "$(has '確認画面を開いた後で、保存済みのモデル設定が変わりました')" 1 "etag 違いの説明"
BAD=$(echo "$TG" | python3 -c "import json,sys; d=json.load(sys.stdin); d['account']='999999999999'; print(json.dumps(d))")
ok "$(A POST apply -d "{\"etag\":\"$(etag)\",\"target\":$BAD}")" 409 "確認後に反映先が変わったら反映しない"
# レビューの再現: small を確認 → 別の保存で large に変える → 確認した etag で反映を押す
ok "$(save_models claude-haiku-5-5)" 200 "small を保存"
ET_SMALL=$(etag)
ok "$(save_models claude-opus-5-5)" 200 "別のタブで large に保存"
ok "$(A POST apply -d "{\"etag\":\"$ET_SMALL\",\"target\":$(target)}")" 409 "small を確認したまま large を反映しない"
# 反映中は保存できない。反映した内容（deploy.sh の入力）と記録が一致する
echo 3 > gw/fake-sleep
ok "$(AP)" 200 "反映開始"
ok "$(save_models claude-haiku-5-5)" 409 "反映中はモデル設定を保存できない"
ok "$(wait_done)" ok "反映が成功"
python3 - <<'P' && ok 1 1 "deploy.sh の入力と反映済みの記録が同じ" || ok 0 1 "deploy.sh の入力と反映済みの記録が同じ"
import json, yaml
dep = yaml.safe_load(open("/tmp/fake-gw.yaml"))["managed"]["policies"]
rec = json.load(open("s3/claude-gateway-console-test/state.json"))["deployed_policies"]
assert dep == rec, (dep, rec)
assert rec[1]["code"]["availableModels"] == ["claude-opus-5-5"], rec[1]
P

echo "== 反映: 画面の接続先と反映先（CodeBuild の .env）"
A GET apply/target >/dev/null; ok "$(jqb 'd["problems"]')" "[]" "反映先に問題なし"
ok "$(jqb 'd["project"]')" claude-gateway-console-apply "反映に使う CodeBuild"
cp gw/.env gw/.env.bak; sed -i 's/^GATEWAY_HOSTNAME=.*/GATEWAY_HOSTNAME=prod-gateway.example.co.jp/' gw/.env
ok "$(AP)" 200 "反映開始"; ok "$(wait_done)" ng "ホスト名が食い違えば NG"
ok "$(log_has 'GATEWAY_HOSTNAME')" 1 "食い違いの説明"
ok "$(log_has 'Claude Gateway Deploy')" 0 "deploy.sh を実行しない"
grep -q "prod-gateway" <(A GET 'apply?since=0' >/dev/null; cat /tmp/ct7.body) && ok 1 1 "比べた値を示す" || ok 0 1 "比べた値を示す"
mv gw/.env.bak gw/.env
sed -i 's#^OIDC_ISSUER=.*#OIDC_ISSUER=https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Prod#' gw/.env
ok "$(AP)" 200 "反映開始"; ok "$(wait_done)" ng "プールとリージョンが食い違えば NG"
ok "$(log_has 'ユーザープール（OIDC_ISSUER）')" 1 "プールの食い違いの説明"
ok "$(log_has 'リージョン（OIDC_ISSUER）')" 1 "リージョンの食い違いの説明"
sed -i 's#^OIDC_ISSUER=.*#OIDC_ISSUER=https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_TestPool1#' gw/.env
A GET policies >/dev/null; ok "$(jqb 'd["pending"]')" False "失敗しても、前に反映した記録のまま"

echo "== 反映: 管理画面を再起動しても二重に反映しない"
echo 4 > gw/fake-sleep
ok "$(AP)" 200 "反映開始"
for i in $(seq 1 20); do [ "$(log_has 'Step 1/5')" = 1 ] && break; sleep 0.5; done
bash restart-console.sh >/dev/null
ok "$(curl -s -o /dev/null -w '%{http_code}' -b $J $B/api/status)" 401 "再起動するとログインし直す"
login
pgrep -f "scripts/deploy.sh" >/dev/null && ok 1 1 "管理画面を止めても deploy.sh（CodeBuild）は続く" || ok 0 1 "管理画面を止めても deploy.sh（CodeBuild）は続く"
A GET apply >/dev/null; ok "$(jqb 'd["state"]')" running "再起動後も実行中と分かる"
ok "$(AP)" 409 "再起動後も二重に反映しない"
ok "$(save_models claude-haiku-5-5)" 409 "再起動後も反映中は保存できない"
ok "$(wait_done)" ok "前の管理画面の反映の結果を記録"
A GET policies >/dev/null; ok "$(jqb 'd["pending"]')" False "反映済みになる"
ok "$(log_has 'OK: 反映が終わりました')" 1 "結果をログに書く"

echo "== 反映: 管理画面が止まっている間に、deploy.sh が失敗した"
echo 5 > gw/fake-sleep
ok "$(AP)" 200 "反映開始"
for i in $(seq 1 20); do [ "$(log_has 'Step 1/5')" = 1 ] && break; sleep 0.5; done
pkill -f "admin-console/console.py"; pkill -f "scripts/deploy.sh"; sleep 1
bash restart-console.sh >/dev/null; login
A GET apply >/dev/null; ok "$(jqb 'd["state"]')" ng "再起動後に失敗と分かる"
ok "$(log_has '反映が失敗で終わりました')" 1 "理由をログに書く"
ok "$(log_has 'deploy.sh が終了コード')" 1 "CodeBuild のログも読める"
echo 1 > gw/fake-sleep
ok "$(AP)" 200 "そのあと反映できる"
ok "$(wait_done)" ok "反映が成功"

echo "== グループ変更の失敗で元のグループを失わない"
ok "$(groups_of sub-b)" "claude-standard" "変更前"
echo "admin-add-user-to-group claude-admins" > mock-fail
ok "$(A POST users/sub-b/groups -d '{"groups":["claude-power","claude-admins"]}')" 502 "追加の失敗はエラー"
ok "$(groups_of sub-b)" "claude-standard" "追加した分を戻し、元のグループのまま"
ok "$(has '今の所属: claude-standard')" 1 "今の所属を示す"
rm -f mock-fail
ok "$(A POST users/sub-b/groups -d '{"groups":["claude-power"]}')" 200 "失敗がなければ変更できる"
ok "$(groups_of sub-b)" "claude-power" "変更後"

echo "== 部署の異動の失敗で元の部署を失わない"
ok "$(A POST tags -d '{"label":"甲部","id":"ko"}')" 200 "部署を作成"
ok "$(A POST tags -d '{"label":"甲一課","id":"ko-1","parent":"tag-ko"}')" 200 "下の部署を作成"
ok "$(A POST tags -d '{"label":"乙部","id":"otsu"}')" 200 "部署を作成"
ok "$(A POST tags -d '{"label":"乙一課","id":"otsu-1","parent":"tag-otsu"}')" 200 "下の部署を作成"
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-ko-1"}')" 200 "甲一課に入れる"
echo "admin-add-user-to-group tag-otsu-1" > mock-fail
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-otsu-1"}')" 502 "異動先の追加の失敗はエラー"
ok "$(groups_of sub-c)" "tag-ko,tag-ko-1" "元の部署のまま（途中で入れた乙部も戻す）"
ok "$(has '今の所属: tag-ko, tag-ko-1')" 1 "今の所属を示す"
ok "$(A POST users/sub-c/groups -d '{"groups":[],"tag":"tag-otsu-1"}')" 502 "グループと所属の同時変更でも同じ"
ok "$(groups_of sub-c)" "tag-ko,tag-ko-1" "元の部署のまま"
rm -f mock-fail
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-otsu-1"}')" 200 "失敗がなければ異動できる"
ok "$(groups_of sub-c)" "tag-otsu,tag-otsu-1" "異動後"
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-nothing"}')" 400 "ない部署には何も変えずに止める"
ok "$(groups_of sub-c)" "tag-otsu,tag-otsu-1" "変わらない"

echo "== 削除した部署の ID と、過去の集計"
A POST users/sub-c/tag -d '{"tag":null}' >/dev/null
ok "$(A DELETE tags/tag-ko-1)" 200 "下の部署を削除"
ok "$(A POST tags -d '{"label":"新甲一課","id":"ko-1","parent":"tag-otsu"}')" 400 "削除した部署の ID は使えない"
D=$(date -u +%F); E=$(date -u -d tomorrow +%F)
A GET "report?by=rbac_group_id&start=$D&end=$E" >/dev/null
ok "$(jqb '[(t["name"],t["parent"],t["label"]) for t in d["archivedTags"]]')" "[('tag-ko-1', 'tag-ko', '甲一課')]" "削除した部署の上の部署を残す"
ok "$(jqb '(d["start"],d["end"],d["by"])')" "('$D', '$E', 'rbac_group_id')" "集計した期間を返す"

echo "== 反映済みの設定で使っているグループは削除できない"
ok "$(A POST groups -d '{"name":"tmp-team","models":["claude-haiku-5-5"]}')" 200 "モデル設定付きでグループを作成"
ok "$(AP)" 200 "反映"; ok "$(wait_done)" ok "反映が成功"
E2=$(etag >/dev/null; python3 -c "import json; d=json.load(open('/tmp/ct7.body')); e=[{'src':p['src'],'groups':p['groups'],'models':p['models']} for p in d['policies'] if 'tmp-team' not in p['groups']]; print(json.dumps({'etag':d['etag'],'policies':e}))")
ok "$(A POST policies -d "$E2")" 200 "モデル設定から外して保存（未反映）"
A GET policies >/dev/null; ok "$(jqb '"tmp-team" in d["deployedGroups"]')" True "反映済みの設定にはまだある"
ok "$(A DELETE groups/tmp-team)" 400 "反映前は削除できない"
ok "$(has '反映済みのモデル設定')" 1 "理由の説明"
ok "$(AP)" 200 "反映"; ok "$(wait_done)" ok "反映が成功"
ok "$(A DELETE groups/tmp-team)" 200 "反映後は削除できる"

echo "== 結果: PASS $pass / FAIL $failn"
