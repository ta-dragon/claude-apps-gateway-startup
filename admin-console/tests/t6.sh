#!/bin/bash
# 部署タグ（部・係）のテスト。up.sh 直後の状態で実行する
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
B=http://127.0.0.1:18765; J=/tmp/ck6; rm -f $J
curl -s -c $J -o /dev/null "$(grep -o 'http://127.0.0.1:18765/?t=[A-Za-z0-9_-]*' console.out)"
pass=0; failn=0
ok() { if [ "$1" = "$2" ]; then pass=$((pass+1)); echo "PASS $3"; else failn=$((failn+1)); echo "FAIL $3 (want $2 got $1)"; fi; }
A() { local m=$1 p=$2; shift 2; curl -s -o /tmp/ct6.body -w '%{http_code}' -b $J -X "$m" -H 'X-Console: 1' -H 'Content-Type: application/json' "$B/api/$p" "$@"; }
jqb() { python3 -c "import json,sys; d=json.load(open('/tmp/ct6.body')); print(eval(sys.argv[1]))" "$1"; }
groups_of() { python3 -c "import json,sys; st=json.load(open('mock-state.json')); print(','.join(sorted(st['users'][sys.argv[1]]['groups'])))" "$1"; }

echo "== 作成"
ok "$(A POST tags -d '{"label":"営業部","id":"sales","budget":"5000"}')" 200 "いちばん上の部署を作成"
ok "$(A POST tags -d '{"label":"営業一課","id":"sales-1","parent":"tag-sales"}')" 200 "2段目を作成"
ok "$(A POST tags -d '{"label":"一係","id":"sales-1-a","parent":"tag-sales-1"}')" 200 "3段目を作成"
ok "$(A POST tags -d '{"label":"一班","id":"sales-1-a-x","parent":"tag-sales-1-a"}')" 200 "4段目を作成"
ok "$(A POST tags -d '{"label":"営業部","id":"sales2"}')" 400 "表示名の重複は拒否"
ok "$(A POST tags -d '{"label":"x","id":"Sales"}')" 400 "大文字の ID は拒否"
ok "$(A POST tags -d '{"label":"x","id":"sales"}')" 400 "ID の重複は拒否"
ok "$(A POST tags -d '{"label":"y","id":"y1","parent":"tag-nothing"}')" 400 "ない上の部署は拒否"
ok "$(A POST tags -d '{"label":"z","id":"z1","budget":"12.5"}')" 400 "目安はセントの整数"
ok "$(A POST groups -d '{"name":"tag-evil"}')" 400 "tag- で始まるグループは作れない"
python3 -c "import json; st=json.load(open('mock-state.json')); d=json.loads(st['groups']['tag-sales-1-a']); print(d['parent'], d['label'])" | grep -q "tag-sales-1 一係" && ok 1 1 "説明に JSON で保存" || ok 0 1 "説明に JSON で保存"

echo "== 一覧から分ける"
A GET groups >/dev/null; ok "$(jqb 'any(g["name"].startswith("tag-") for g in d["groups"])')" False "グループ一覧に部署を出さない"
A GET policies >/dev/null; ok "$(jqb 'any(g.startswith("tag-") for g in d["knownGroups"])')" False "モデル設定の候補に部署を出さない"
A GET tags >/dev/null; ok "$(jqb 'sorted(t["name"] for t in d["tags"])')" "['tag-sales', 'tag-sales-1', 'tag-sales-1-a', 'tag-sales-1-a-x']" "部署一覧"
ok "$(jqb '[t for t in d["tags"] if t["name"]=="tag-sales"][0]["children"]')" "['tag-sales-1']" "すぐ下の部署"
ok "$(jqb '[t for t in d["tags"] if t["name"]=="tag-sales-1-a"][0]["parent"]')" "tag-sales-1" "上の部署"

echo "== 所属"
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-sales-1-a-x"}')" 200 "4段目に入れる"
ok "$(groups_of sub-c)" "tag-sales,tag-sales-1,tag-sales-1-a,tag-sales-1-a-x" "上の部署すべてにも入る"
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-sales-1"}')" 200 "2段目に移す"
ok "$(groups_of sub-c)" "tag-sales,tag-sales-1" "下の部署から外れる"
ok "$(A POST users/sub-c/groups -d '{"groups":["claude-standard"]}')" 200 "グループだけ変更"
ok "$(groups_of sub-c)" "claude-standard,tag-sales,tag-sales-1" "グループ変更で所属は消えない"
ok "$(A POST users/sub-c/groups -d '{"groups":["claude-standard"],"tag":"tag-sales"}')" 200 "グループと所属を一緒に変更"
ok "$(groups_of sub-c)" "claude-standard,tag-sales" "係から部へ移すと係を外す"
ok "$(A POST users/sub-c/groups -d '{"groups":["tag-sales"]}')" 400 "グループ欄に部署は入れられない"
ok "$(A POST users/sub-c/tag -d '{"tag":"tag-nothing"}')" 400 "ない部署は拒否"
ok "$(A POST users/sub-c/tag -d '{"tag":null}')" 200 "所属を外す"
ok "$(groups_of sub-c)" "claude-standard" "所属を外すと部署がなくなる"
ok "$(A POST users -d '{"email":"d@example.co.jp","groups":["claude-standard"],"tag":"tag-sales-1-a"}')" 200 "所属付きでユーザーを作成"
D_SUB=$(python3 -c "import json; st=json.load(open('mock-state.json')); print([k for k,u in st['users'].items() if u['email']=='d@example.co.jp'][0])")
ok "$(groups_of $D_SUB)" "claude-standard,tag-sales,tag-sales-1,tag-sales-1-a" "作成時の所属（上の部署すべて）"
A GET users >/dev/null
ok "$(jqb '[(u["groups"],sorted(u["tags"])) for u in d["users"] if u["email"]=="d@example.co.jp"][0]')" "(['claude-standard'], ['tag-sales', 'tag-sales-1', 'tag-sales-1-a'])" "ユーザー一覧でグループと所属を分ける"
A GET tags >/dev/null
ok "$(jqb '[(t["members"],t["direct"]) for t in d["tags"] if t["name"]=="tag-sales"][0]')" "(1, 0)" "いちばん上の人数と直属"
ok "$(jqb '[(t["members"],t["direct"]) for t in d["tags"] if t["name"]=="tag-sales-1-a"][0]')" "(1, 1)" "3段目の人数と直属"

echo "== 上限"
ok "$(A POST limits -d '{"scope":{"type":"rbac_group","rbac_group_id":"tag-sales"},"period":"monthly","amount":"3000"}')" 200 "部署の1人あたりの上限"
A GET limits >/dev/null; ok "$(jqb 'len(d["tags"])')" 4 "上限の画面に部署の一覧"
# ゲートウェイは最後のトークンのグループで判定する。b がサインインして tag-sales を持った状態にする
PGPASSWORD=p psql -q -h 127.0.0.1 -U u claude_gateway -c "UPDATE principal_emails SET groups='[\"claude-standard\",\"tag-sales\"]' WHERE principal='sub-b'" >/dev/null
A GET users >/dev/null
ok "$(jqb '[(u["usage"]["monthly"]["limit"], u["usage"]["monthly"]["source"]["rbac_group_id"]) for u in d["users"] if u["email"]=="b@example.co.jp"][0]')" "('3000', 'tag-sales')" "所属の人に部署の上限が効く"
PGPASSWORD=p psql -q -h 127.0.0.1 -U u claude_gateway -c "UPDATE principal_emails SET groups='[\"claude-standard\"]' WHERE principal='sub-b'" >/dev/null

echo "== 編集"
ok "$(A POST tags/tag-sales -d '{"label":"第一営業部","budget":"8000"}')" 200 "表示名と目安を変更"
A GET tags >/dev/null; ok "$(jqb '[(t["label"],t["budget"]) for t in d["tags"] if t["name"]=="tag-sales"][0]')" "('第一営業部', '8000')" "変更が残る"
ok "$(A POST tags/tag-sales -d '{"budget":null}')" 200 "目安を外す"
A GET tags >/dev/null; ok "$(jqb '[t["budget"] for t in d["tags"] if t["name"]=="tag-sales"][0]')" None "目安なし"
ok "$(A POST tags/tag-sales-1 -d '{"label":"第一営業部"}')" 400 "編集でも表示名の重複は拒否"

echo "== 削除"
ok "$(A DELETE tags/tag-sales)" 400 "下に部署がある部署は削除できない"
ok "$(A DELETE tags/tag-sales-1-a-x)" 200 "人のいない4段目を削除"
ok "$(A DELETE tags/tag-sales-1-a)" 400 "人がいる部署は削除できない"
A POST users/$D_SUB/tag -d '{"tag":null}' >/dev/null
ok "$(A DELETE tags/tag-sales-1-a)" 200 "空の3段目を削除"
ok "$(A DELETE tags/tag-sales-1)" 200 "空の2段目を削除"
ok "$(A DELETE tags/tag-sales)" 200 "空のいちばん上を削除"
A GET limits >/dev/null; ok "$(jqb 'any((l["scope"].get("rbac_group_id") or "")=="tag-sales" for l in d["limits"])')" False "部署の上限も削除"
ok "$(A DELETE groups/claude-standard)" 400 "グループ削除は従来どおり"
grep -q '"tag.create"' data/audit.jsonl && grep -q '"tag.delete"' data/audit.jsonl && ok 1 1 "監査ログに記録" || ok 0 1 "監査ログに記録"
echo "== 結果: PASS $pass / FAIL $failn"
