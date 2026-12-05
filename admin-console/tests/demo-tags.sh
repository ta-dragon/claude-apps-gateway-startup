#!/bin/bash
# デモ用: 起動中のテスト環境に部署（部・課・係）と所属、部署の利用額を入れる
T="$(cd "$(dirname "$0")" && pwd)"
python3 - "$T/mock-state.json" <<'P'
import json,sys
p=sys.argv[1]; st=json.load(open(p))
d=lambda label,parent,budget: json.dumps({"label":label,"parent":parent,"budget":budget},ensure_ascii=False)
st["groups"].update({
 "tag-dev": d("開発部",None,"200"),
 "tag-dev-1": d("第一開発課","tag-dev",None),
 "tag-dev-1-a": d("開発一係","tag-dev-1",None),
 "tag-dev-1-b": d("開発二係","tag-dev-1",None),
 "tag-dev-2": d("第二開発課","tag-dev","5000"),
 "tag-sales": d("営業部",None,"5000"),
 "tag-sales-1": d("営業一課","tag-sales",None)})
st["users"]["sub-a"]["groups"] += ["tag-dev","tag-dev-1","tag-dev-1-a"]
st["users"]["sub-b"]["groups"] += ["tag-sales","tag-sales-1"]
json.dump(st,open(p,"w"),indent=1,ensure_ascii=False)
P
A='["claude-power","tag-dev","tag-dev-1","tag-dev-1-a"]'
B='["claude-standard","tag-sales","tag-sales-1"]'
PGPASSWORD=p psql -q -h 127.0.0.1 -U u claude_gateway <<SQL
UPDATE principal_groups SET groups='$A' WHERE principal='sub-a';
UPDATE principal_groups SET groups='$B' WHERE principal='sub-b';
UPDATE principal_emails SET groups='$A' WHERE principal='sub-a';
UPDATE principal_emails SET groups='$B' WHERE principal='sub-b';
SQL
echo demo tags ok
