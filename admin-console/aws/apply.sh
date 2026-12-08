#!/bin/bash
# 反映: 管理画面の「反映する」で、CodeBuild の中で実行する。
# 管理画面は CodeBuild を直接始めず、S3 に反映の依頼（apply-request.json）を置く。EventBridge がその版の番号
# （REQUEST_VERSION）だけを渡してビルドを始める。このスクリプトは、anthropic-on-aws の claude-apps-gateway/cdk
# （GATEWAY_DIR）で、次の順に進める。
#   0. 依頼を S3 から取り、形と締め切りを確かめる
#   1. 管理画面が確認した版の gateway.yaml.template を S3 から取る
#   2. .env（Secrets Manager から書き出したもの）と、管理画面の反映先が同じか確かめる
#   3. stamp-config.sh で gateway.yaml を組み立て、policies が確認画面の内容と同じか確かめる
#   4. ./scripts/deploy.sh を実行する
# 途中で問題があれば NG の行を出して止まり、deploy.sh は実行しない。
# 受け取る環境変数: CONSOLE_BUCKET（プロジェクトの設定）、REQUEST_VERSION（EventBridge）、CODEBUILD_START_TIME（CodeBuild）
set -uo pipefail
ng() { echo "NG: $*"; exit 1; }
cd "${GATEWAY_DIR:?GATEWAY_DIR が設定されていません}" || ng "GATEWAY_DIR（$GATEWAY_DIR）に移れません"
[ -f .env ] || ng ".env がありません"
[ -x scripts/deploy.sh ] || ng "scripts/deploy.sh がありません"

# --- 0. 依頼（管理画面が書いたもの。値はすべて形を確かめてから使う）
vre='^[A-Za-z0-9._+/=-]{1,1024}$'
[[ "${REQUEST_VERSION:-}" =~ $vre ]] || ng "反映の依頼の版（REQUEST_VERSION）がありません。管理画面の「反映する」から始めてください"
req=$(mktemp)
aws s3api get-object --bucket "$CONSOLE_BUCKET" --key apply-request.json --version-id "$REQUEST_VERSION" "$req" > /dev/null \
  || ng "反映の依頼（s3://$CONSOLE_BUCKET/apply-request.json の版 $REQUEST_VERSION）を取れません"
vals=$(python3 - "$req" "${CODEBUILD_START_TIME:-0}" <<'PY'
import json, re, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
pat = {"template_version": r"[A-Za-z0-9._+/=-]{1,1024}", "account": r"[0-9]{12}", "hostname": r"[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?",
       "pool": r"[a-z0-9-]+_[A-Za-z0-9]+", "region": r"[a-z0-9-]{1,32}", "policies_sha256": r"[0-9a-f]{64}"}
for k, p in pat.items():
    if not isinstance(d.get(k), str) or not re.fullmatch(p, d[k]):
        sys.exit(f"NG: 依頼の {k} の形が正しくありません")
start = int(sys.argv[2]) / 1000
if not isinstance(d.get("deadline"), int) or start > d["deadline"]:
    sys.exit("NG: 依頼の締め切りを過ぎてから始まったビルドです（管理画面では失敗と表示済み）")
print("\n".join(d[k] for k in pat))
PY
) || ng "反映の依頼を使えません。deploy.sh は実行していません"
{ read -r TEMPLATE_VERSION; read -r EXPECT_ACCOUNT; read -r EXPECT_HOSTNAME; read -r EXPECT_POOL; read -r EXPECT_REGION
  read -r EXPECT_POLICIES_SHA256; } <<< "$vals"
rm -f "$req"
echo "OK: 反映の依頼を取りました（版 $REQUEST_VERSION）"

# --- 1. テンプレート
aws s3api get-object --bucket "$CONSOLE_BUCKET" --key gateway.yaml.template --version-id "$TEMPLATE_VERSION" \
  gateway.yaml.template > /dev/null || ng "s3://$CONSOLE_BUCKET/gateway.yaml.template（版 $TEMPLATE_VERSION）を取れません"
echo "OK: 管理画面で確認した版の gateway.yaml.template を取りました（版 $TEMPLATE_VERSION）"

# --- 2. 反映先（.env の値は画面・ログに出さない。比べた結果だけを出す）
set -a; . ./.env; set +a
acct=$(aws sts get-caller-identity --query Account --output text 2>/dev/null) || acct=""
issuer="${OIDC_ISSUER:-}"; issuer="${issuer%/}"
pool="${issuer##*/}"
region=$(printf '%s' "$issuer" | sed -nE 's#^https://(issuer-)?cognito-idp\.([a-z0-9-]+)\.amazonaws\.com/.*#\2#p')
bad=0
check() { if [ "$2" != "$3" ]; then echo "NG: $1: .env・実行環境は「${2:-なし}」、管理画面は「$3」です"; bad=1; fi; }
check "AWS アカウント" "$acct" "$EXPECT_ACCOUNT"
check "ゲートウェイのホスト名（GATEWAY_HOSTNAME）" "${GATEWAY_HOSTNAME:-}" "$EXPECT_HOSTNAME"
check "ユーザープール（OIDC_ISSUER）" "$pool" "$EXPECT_POOL"
check "リージョン（OIDC_ISSUER）" "$region" "$EXPECT_REGION"
[ "$bad" = 0 ] || ng "反映先が管理画面の接続先と一致しないため、デプロイしていません"
echo "OK: 反映先が管理画面の接続先と一致しています"

# --- 3. 組み立てと検査（手順2-10と同じ方法）
out=$(mktemp)
echo "\$ stamp-config.sh（.env の値で gateway.yaml を組み立てる）"
PUBLIC_URL="https://${GATEWAY_HOSTNAME}" AWS_REGION="${BEDROCK_REGION:-}" OUT="$out" ./scripts/stamp-config.sh \
  || ng "stamp-config.sh が止まりました。デプロイしていません"
python3 - "$out" "$EXPECT_POLICIES_SHA256" <<'PY' || ng "組み立てた gateway.yaml の policies が、確認画面の内容と違います。デプロイしていません"
import hashlib, json, sys
import yaml
d = yaml.safe_load(open(sys.argv[1], encoding="utf-8")) or {}
pols = (d.get("managed") or {}).get("policies") or []
dg = hashlib.sha256(json.dumps(pols, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
sys.exit(0 if dg == sys.argv[2] else 1)
PY
rm -f "$out"
echo "OK: 組み立てた gateway.yaml の policies を検査しました（確認画面の内容と同じです）"

# --- 4. デプロイ
echo "\$ ./scripts/deploy.sh"
./scripts/deploy.sh
rc=$?
[ "$rc" = 0 ] || ng "deploy.sh が終了コード $rc で止まりました。ログを確認して直し、もう一度反映してください"
echo "OK: deploy.sh が終わりました"
