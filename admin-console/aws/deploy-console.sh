#!/bin/bash
# 管理画面（admin-console）を AWS に置く・更新する。作業用 PC（WSL）で、ゲートウェイを作ったあとに実行する。
#
#   export AWS_PROFILE=claude-gw AWS_REGION=ap-northeast-1
#   bash admin-console/aws/deploy-console.sh
#
# 次の順に進める（何度実行してもよい。2回目からは、画像を作り直してサービスを入れ替える）。
#   1. ゲートウェイの .env と、ゲートウェイのスタック（ClaudeGatewayStack）から、VPC・サブネット・セキュリティグループ、
#      ロードバランサーとその 443 番のリスナーを読む（管理画面はこのロードバランサーに相乗りする）
#   2. .env を Secrets Manager（<GATEWAY_NAME>-console-deploy-env）に置く。反映（CodeBuild）がこれを使う
#   3. スタック（<GATEWAY_NAME>-admin-console）を作る。最初の1回は、画像がないので ECS のサービスを作らない
#   4. gateway.yaml.template を S3 に置く（S3 にまだないときだけ。以後は S3 のものが正本）。
#      その access_control.allow_cidrs に管理画面の範囲がなければ足す（このときは、あとで画面から反映する）。
#      反映のスクリプトと、ゲートウェイの cdk フォルダ（手順2-8 で直したコードを含む）も置く
#   5. CodeBuild で画像を作り、スタックを更新してサービスを起動する
#
# 読み取る環境変数:
#   GATEWAY_DIR       ~/anthropic-on-aws/claude-apps-gateway/cdk（.env と gateway.yaml.template がある場所）
#   CONSOLE_HOSTNAME  管理画面のホスト名。既定は claude-admin.<HOSTED_ZONE_NAME>
#   CONSOLE_STACK     スタックの名前。既定は <GATEWAY_NAME>-admin-console
#   CONSOLE_SPOT      true（既定）なら Fargate Spot で動かす。false で通常の Fargate
#   CONSOLE_RULE_PRIORITY  リスナーに足す振り分けの優先順位。既定は、前と同じ番号か、100 から探した空き番号
#   CONSOLE_CIDR      管理画面のサブネットの範囲（/27 など。2つに分けて2つの AZ に作る）。既定は、前と同じ範囲か、
#                     VPC の中の空いている /27。この範囲を gateway.yaml.template の allow_cidrs に足す
set -euo pipefail
export AWS_PAGER=""

here=$(cd "$(dirname "$0")" && pwd)
src=$(cd "$here/.." && pwd)                       # admin-console
GATEWAY_DIR="${GATEWAY_DIR:-$HOME/anthropic-on-aws/claude-apps-gateway/cdk}"
say() { printf '\n== %s\n' "$*"; }
die() { printf 'NG: %s\n' "$*" >&2; exit 1; }

command -v aws > /dev/null || die "aws コマンドがありません"
command -v python3 > /dev/null || die "python3 がありません"
[ -f "$GATEWAY_DIR/.env" ] || die "$GATEWAY_DIR/.env がありません（GATEWAY_DIR を確かめてください）"
[ -f "$GATEWAY_DIR/gateway.yaml.template" ] || die "$GATEWAY_DIR/gateway.yaml.template がありません"

# .env の値を読む（画面には出さない）
envval() { (set -a; . "$GATEWAY_DIR/.env" > /dev/null 2>&1; set +a; eval "printf '%s' \"\${$1:-}\""); }
GATEWAY_NAME=$(envval GATEWAY_NAME); GATEWAY_NAME="${GATEWAY_NAME:-claude-gateway}"
GATEWAY_HOSTNAME=$(envval GATEWAY_HOSTNAME)
HOSTED_ZONE_ID=$(envval HOSTED_ZONE_ID)
HOSTED_ZONE_NAME=$(envval HOSTED_ZONE_NAME)
OIDC_ISSUER=$(envval OIDC_ISSUER); OIDC_ISSUER="${OIDC_ISSUER%/}"
ALLOWED_EMAIL_DOMAINS=$(envval ALLOWED_EMAIL_DOMAINS)
INGRESS_CIDR=$(envval INGRESS_CIDR)
for v in GATEWAY_HOSTNAME HOSTED_ZONE_NAME OIDC_ISSUER ALLOWED_EMAIL_DOMAINS; do
  [ -n "${!v}" ] || die ".env に $v がありません"
done
POOL_ID="${OIDC_ISSUER##*/}"
REGION=$(printf '%s' "$OIDC_ISSUER" | sed -nE 's#^https://(issuer-)?cognito-idp\.([a-z0-9-]+)\.amazonaws\.com/.*#\2#p')
[ -n "$REGION" ] || die "OIDC_ISSUER が Cognito の発行者 URL ではありません"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"
CONSOLE_HOSTNAME="${CONSOLE_HOSTNAME:-claude-admin.$HOSTED_ZONE_NAME}"
STACK="${CONSOLE_STACK:-$GATEWAY_NAME-admin-console}"
SPOT="${CONSOLE_SPOT:-true}"
case "$SPOT" in true|false) ;; *) die "CONSOLE_SPOT は true か false で指定します" ;; esac
SECRET="$GATEWAY_NAME-console-deploy-env"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text) || die "AWS に接続できません（AWS_PROFILE を確かめてください）"

# ---------------------------------------------------------------- 1. ゲートウェイの構成を読む
say "ゲートウェイの構成を読みます（アカウント $ACCOUNT、$REGION）"
res() { aws cloudformation list-stack-resources --stack-name ClaudeGatewayStack \
  --query "StackResourceSummaries[?$1].PhysicalResourceId" --output text; }
alb_arn=$(res "ResourceType=='AWS::ElasticLoadBalancingV2::LoadBalancer'") || die "ClaudeGatewayStack を読めません（ゲートウェイを先に作ってください）"
alb_arn="${alb_arn%%[[:space:]]*}"
[ -n "$alb_arn" ] && [ "$alb_arn" != "None" ] || die "ClaudeGatewayStack にロードバランサーがありません"
read -r VPC_ID ALB_SG ALB_DNS ALB_ZONE < <(aws elbv2 describe-load-balancers --load-balancer-arns "$alb_arn" \
  --query 'LoadBalancers[0].[VpcId,SecurityGroups[0],DNSName,CanonicalHostedZoneId]' --output text)
LISTENER=$(aws elbv2 describe-listeners --load-balancer-arn "$alb_arn" \
  --query 'Listeners[?Port==`443`].ListenerArn | [0]' --output text)
[ -n "$LISTENER" ] && [ "$LISTENER" != "None" ] || die "ゲートウェイのロードバランサーに 443 番のリスナーがありません"
# 振り分けの優先順位: 前に作ったものがあれば同じ番号、なければ空いている番号（ほかの振り分けと重なると作れない）
PRIO="${CONSOLE_RULE_PRIORITY:-}"
if [ -z "$PRIO" ]; then
  PRIO=$(aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Parameters[?ParameterKey=='ListenerRulePriority'].ParameterValue | [0]" --output text 2>/dev/null || true)
fi
if ! [[ "$PRIO" =~ ^[0-9]+$ ]]; then
  used=" $(aws elbv2 describe-rules --listener-arn "$LISTENER" --query 'Rules[].Priority' --output text | tr '\t' ' ') "
  PRIO=100; while [[ "$used" == *" $PRIO "* ]]; do PRIO=$((PRIO + 1)); done
fi
# 管理画面のサブネット: ロードバランサーと同じ AZ に2つ。範囲は、前に作ったものがあれば同じもの、
# なければ VPC の中の空いている /27 を2つの /28 に分けて使う（ゲートウェイの trusted_proxies の範囲と重ならない）
AZS=$(aws elbv2 describe-load-balancers --load-balancer-arns "$alb_arn" \
  --query 'LoadBalancers[0].AvailabilityZones[].ZoneName' --output text | tr '\t' '\n' | sort | head -2 | paste -sd, -)
[[ "$AZS" == *,* ]] || die "ゲートウェイのロードバランサーの AZ が2つ見つかりません"
CONSOLE_CIDR="${CONSOLE_CIDR:-}"
if [ -z "$CONSOLE_CIDR" ]; then
  CONSOLE_CIDR=$(aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Parameters[?ParameterKey=='ConsoleCidr'].ParameterValue | [0]" --output text 2>/dev/null || true)
  [ "$CONSOLE_CIDR" = "None" ] && CONSOLE_CIDR=""
fi
if [ -z "$CONSOLE_CIDR" ]; then
  vpc_cidr=$(aws ec2 describe-vpcs --vpc-ids "$VPC_ID" --query 'Vpcs[0].CidrBlock' --output text)
  used_cidrs=$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" --query 'Subnets[].CidrBlock' --output text)
  CONSOLE_CIDR=$(python3 - "$vpc_cidr" $used_cidrs <<'PY'
import ipaddress, sys
vpc = ipaddress.ip_network(sys.argv[1])
used = [ipaddress.ip_network(c) for c in sys.argv[2:]]
# 後ろ（大きい番地）から探す。CDK のサブネットは前から順に作られるため、重なりにくい
for n in reversed(list(vpc.subnets(new_prefix=27))):
    if not any(n.overlaps(u) for u in used):
        print(n); break
PY
)
  [ -n "$CONSOLE_CIDR" ] || die "VPC（$vpc_cidr）に、管理画面のサブネットを作る空き（/27）がありません。CONSOLE_CIDR で指定してください"
fi
CONSOLE_SUBNETS=$(python3 -c 'import ipaddress,sys; n=ipaddress.ip_network(sys.argv[1]); a=list(n.subnets(prefixlen_diff=1)); print(",".join(map(str,a)))' "$CONSOLE_CIDR") \
  || die "CONSOLE_CIDR（$CONSOLE_CIDR）が範囲の形（例 10.0.255.224/27）ではありません"
NAT=$(aws ec2 describe-nat-gateways --filter "Name=vpc-id,Values=$VPC_ID" "Name=state,Values=available" \
  --query 'NatGateways[].NatGatewayId' --output text | tr '\t' '\n' | head -1)
[ -n "$NAT" ] && [ "$NAT" != "None" ] || die "VPC $VPC_ID に NAT ゲートウェイがありません（管理画面は NAT から Cognito などへ出ます）"
VPCE_SG=$(res "ResourceType=='AWS::EC2::SecurityGroup' && contains(LogicalResourceId,'VpceSg')" || true)
VPCE_SG="${VPCE_SG%%[[:space:]]*}"; [ "$VPCE_SG" = "None" ] && VPCE_SG=""
if [ -z "$HOSTED_ZONE_ID" ]; then
  HOSTED_ZONE_ID=$(aws route53 list-hosted-zones-by-name --dns-name "$HOSTED_ZONE_NAME" --max-items 1 \
    --query "HostedZones[?Name=='${HOSTED_ZONE_NAME%.}.'].Id | [0]" --output text)
  HOSTED_ZONE_ID="${HOSTED_ZONE_ID##*/}"
  [ -n "$HOSTED_ZONE_ID" ] && [ "$HOSTED_ZONE_ID" != "None" ] || die "ホストゾーン $HOSTED_ZONE_NAME が見つかりません"
fi
# ユーザープールのドメインが新しいマネージドログインなら、管理画面のクライアントにもブランドを作る（作らないとログイン画面が出ない）
BRANDING=false
domain=$(aws cognito-idp describe-user-pool --user-pool-id "$POOL_ID" --query 'UserPool.[CustomDomain,Domain]' --output text | awk '{print ($1!="None"&&$1!="")?$1:$2}')
if [ -n "$domain" ] && [ "$domain" != "None" ]; then
  ver=$(aws cognito-idp describe-user-pool-domain --domain "$domain" --query 'DomainDescription.ManagedLoginVersion' --output text 2>/dev/null || true)
  [ "$ver" = "2" ] && BRANDING=true
else
  die "ユーザープール $POOL_ID にドメインがありません（手順1 のドメインを確かめてください）"
fi
cat <<EOF
  VPC                $VPC_ID
  管理画面の範囲     $CONSOLE_CIDR（サブネット $CONSOLE_SUBNETS、AZ $AZS、NAT $NAT）
  ゲートウェイの SG  $ALB_SG
  相乗りするリスナー $LISTENER（振り分けの優先順位 $PRIO）
  エンドポイントの SG ${VPCE_SG:-なし}
  ホストゾーン       $HOSTED_ZONE_ID（$HOSTED_ZONE_NAME）
  管理画面の URL     https://$CONSOLE_HOSTNAME/
  接続を許す範囲     ${INGRESS_CIDR:-.env になし}（ゲートウェイのロードバランサーと同じ）
  動かし方           Fargate$([ "$SPOT" = true ] && echo " Spot")
  ユーザープール     $POOL_ID（マネージドログイン: $BRANDING）
EOF

# ---------------------------------------------------------------- 2. 反映で使う .env
say ".env を Secrets Manager（$SECRET）に置きます"
if aws secretsmanager describe-secret --secret-id "$SECRET" > /dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$SECRET" --secret-string "file://$GATEWAY_DIR/.env" > /dev/null
else
  aws secretsmanager create-secret --name "$SECRET" \
    --description "claude-apps-gateway の .env（管理画面の反映で使う）" \
    --secret-string "file://$GATEWAY_DIR/.env" > /dev/null
fi
echo "OK"

# ---------------------------------------------------------------- 3. スタック
params=(
  "GatewayName=$GATEWAY_NAME" "VpcId=$VPC_ID" "ConsoleSubnetCidrs=$CONSOLE_SUBNETS" "ConsoleCidr=$CONSOLE_CIDR"
  "ConsoleAvailabilityZones=$AZS" "NatGatewayId=$NAT"
  "GatewayAlbSecurityGroupId=$ALB_SG" "VpcEndpointSecurityGroupId=$VPCE_SG"
  "GatewayListenerArn=$LISTENER" "GatewayAlbDnsName=$ALB_DNS" "GatewayAlbHostedZoneId=$ALB_ZONE"
  "ListenerRulePriority=$PRIO" "UseFargateSpot=$SPOT"
  "HostedZoneId=$HOSTED_ZONE_ID" "ConsoleHostname=$CONSOLE_HOSTNAME" "UserPoolId=$POOL_ID"
  "OidcIssuer=$OIDC_ISSUER" "GatewayUrl=https://$GATEWAY_HOSTNAME" "AllowedEmailDomains=$ALLOWED_EMAIL_DOMAINS"
  "DeployEnvSecretName=$SECRET" "CreateManagedLoginBranding=$BRANDING"
)
deploy_stack() {
  aws cloudformation deploy --stack-name "$STACK" --template-file "$here/console-stack.yaml" \
    --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
    --parameter-overrides "${params[@]}" "ImageUri=$1"
}
out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text; }
if ! aws cloudformation describe-stacks --stack-name "$STACK" > /dev/null 2>&1; then
  say "スタック $STACK を作ります（証明書の DNS 検証を含め、10分ほどかかります）"
  deploy_stack ""
fi
BUCKET=$(out BucketName); REPO=$(out RepositoryUri); IMAGE_PROJECT=$(out ImageProjectName)

# ---------------------------------------------------------------- 4. 置き場所
say "gateway.yaml.template と反映のスクリプトを s3://$BUCKET に置きます"
if aws s3api head-object --bucket "$BUCKET" --key gateway.yaml.template > /dev/null 2>&1; then
  echo "gateway.yaml.template は S3 にあるので、そのまま使います（S3 のものが正本です）"
else
  aws s3api put-object --bucket "$BUCKET" --key gateway.yaml.template --if-none-match '*' \
    --body "$GATEWAY_DIR/gateway.yaml.template" --content-type text/yaml > /dev/null
  echo "OK: $GATEWAY_DIR/gateway.yaml.template を置きました"
fi
# ゲートウェイの allow_cidrs に管理画面の範囲を足す（足さないと、管理画面からの管理 API が 403 になる）
APPLY_NEEDED=0
tpl=$(mktemp)
tpl_etag=$(aws s3api get-object --bucket "$BUCKET" --key gateway.yaml.template "$tpl" --query ETag --output text)
allow=$(python3 - "$tpl" "$tpl.new" "$CONSOLE_CIDR" <<'PY'
import ipaddress, re, sys
import yaml
src, dst, cidr = sys.argv[1], sys.argv[2], ipaddress.ip_network(sys.argv[3])
text = open(src, encoding="utf-8").read()
PH = re.compile(r"@@([A-Z0-9_]+)@@")
def parse(t):
    lines = ["# " + l if re.fullmatch(r"\s*@@[A-Z0-9_]+@@\s*", l) else PH.sub(r"ATAT_\1_ATAT", l) for l in t.splitlines()]
    return yaml.safe_load("\n".join(lines)) or {}
doc = parse(text)
ac = doc.get("access_control") or {}
cur = ac.get("allow_cidrs") or []
if not cur:
    print("none"); sys.exit(0)        # allow_cidrs がなければ、接続元で制限していない
nets = [ipaddress.ip_network(str(c), strict=False) for c in cur]
if any(cidr.subnet_of(n) for n in nets if n.version == cidr.version):
    print("ok"); sys.exit(0)
trusted = [ipaddress.ip_network(str(c), strict=False) for c in ((doc.get("listen") or {}).get("trusted_proxies") or [])]
if any(cidr.overlaps(t) for t in trusted):
    sys.exit(f"管理画面の範囲 {cidr} が listen.trusted_proxies と重なっています。CONSOLE_CIDR で別の範囲を指定してください")
lines = text.split("\n")
idx = [i for i, l in enumerate(lines) if re.fullmatch(r"\s*allow_cidrs:\s*(#.*)?", l)]
if len(idx) != 1:
    sys.exit("gateway.yaml.template の access_control.allow_cidrs を見つけられません（1行に [ ] で書いた形は直せません）")
i = idx[0]
j = next((k for k in range(i + 1, len(lines)) if lines[k].strip() and not lines[k].strip().startswith("#")), None)
m = re.match(r"(\s*)- ", lines[j]) if j is not None else None
if not m:
    sys.exit("gateway.yaml.template の allow_cidrs の書き方を読めません")
# 一覧の最後の項目のあとに足す（コメントや空行は飛ばし、字下げの浅い行で止まる）
last = j
for k in range(j + 1, len(lines)):
    if re.match(re.escape(m.group(1)) + r"- ", lines[k]):
        last = k
    elif lines[k].strip() and not lines[k].strip().startswith("#"):
        break
lines.insert(last + 1, f"{m.group(1)}- {cidr}      # 管理画面（admin-console）のタスク")
new = "\n".join(lines)
d2 = parse(new)
want = dict(doc); want["access_control"] = dict(ac, allow_cidrs=list(cur) + [str(cidr)])
if d2 != want:
    sys.exit("allow_cidrs に足したあとの内容が想定と違うため、中止しました")
open(dst, "w", encoding="utf-8", newline="").write(new)
print("added")
PY
) || die "gateway.yaml.template の allow_cidrs に管理画面の範囲を足せませんでした"
case "$allow" in
  added)
    aws s3api put-object --bucket "$BUCKET" --key gateway.yaml.template --if-match "$tpl_etag" \
      --body "$tpl.new" --content-type text/yaml > /dev/null
    APPLY_NEEDED=1
    echo "OK: gateway.yaml.template の allow_cidrs に $CONSOLE_CIDR を足しました（ゲートウェイへの反映が必要です）" ;;
  ok) echo "OK: allow_cidrs に管理画面の範囲 $CONSOLE_CIDR が入っています" ;;
  none) echo "OK: allow_cidrs が空なので、接続元の制限はありません（足すものはありません）" ;;
esac
rm -f "$tpl" "$tpl.new"
aws s3api put-object --bucket "$BUCKET" --key kit/apply.sh --body "$here/apply.sh" --content-type text/x-shellscript > /dev/null
echo "OK: kit/apply.sh"
# 反映（CodeBuild）は、この PC の cdk フォルダと同じコードで deploy.sh を実行する（手順2-8 で直したコードを含む）。
# 秘密の値（.env）、作ったもの（node_modules・cdk.out・claude・gateway.yaml）は入れない
kit=$(mktemp --suffix .tar.gz)
tar -czf "$kit" -C "$GATEWAY_DIR" \
  --exclude=./node_modules --exclude=./dist --exclude=./cdk.out --exclude=./.git \
  --exclude='./.env' --exclude='./.env.*' --exclude=./claude --exclude=./linux-x64 \
  --exclude=./gateway.yaml --exclude=./manifest.json --exclude=./manifest.json.sig .
aws s3api put-object --bucket "$BUCKET" --key kit/gateway-cdk.tar.gz --body "$kit" > /dev/null
rm -f "$kit"
echo "OK: kit/gateway-cdk.tar.gz（$GATEWAY_DIR。CDK のコードを直したら、このスクリプトをもう一度実行してください）"

# ---------------------------------------------------------------- 5. 画像とサービス
say "CodeBuild（$IMAGE_PROJECT）で管理画面の画像を作ります"
tag="$(date -u +%Y%m%d%H%M%S)"
rev=$(git -C "$src" rev-parse --short HEAD 2>/dev/null || true); [ -n "$rev" ] && tag="$tag-$rev"
zip=$(mktemp --suffix .zip); trap 'rm -f "$zip"' EXIT
python3 - "$src" "$zip" <<'PY'
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.write(os.path.join(src, "console.py"), "console.py")
    z.write(os.path.join(src, "aws", "Dockerfile"), "aws/Dockerfile")
    for root, _, files in os.walk(os.path.join(src, "static")):
        for f in files:
            p = os.path.join(root, f)
            z.write(p, os.path.relpath(p, src).replace(os.sep, "/"))
PY
aws s3api put-object --bucket "$BUCKET" --key build/console-src.zip --body "$zip" > /dev/null
build=$(aws codebuild start-build --project-name "$IMAGE_PROJECT" \
  --environment-variables-override "name=IMAGE_TAG,value=$tag,type=PLAINTEXT" --query build.id --output text)
echo "ビルド ID: $build"
while :; do
  st=$(aws codebuild batch-get-builds --ids "$build" --query 'builds[0].buildStatus' --output text)
  case "$st" in
    IN_PROGRESS) sleep 10 ;;
    SUCCEEDED) echo "OK: $REPO:$tag"; break ;;
    *) die "画像のビルドが $st で終わりました。CodeBuild のログ（/aws/codebuild/$IMAGE_PROJECT）を確かめてください" ;;
  esac
done

say "スタックを更新して、管理画面を起動します"
deploy_stack "$REPO:$tag"
aws ecs wait services-stable --cluster "$GATEWAY_NAME-admin-console" --services admin-console

say "できました"
cat <<EOF
  管理画面: https://$CONSOLE_HOSTNAME/
  VPN に接続した PC のブラウザで開き、Cognito でログインします。
  入れるのは、gateway.yaml.template の admin.admin_groups のグループに入っている人だけです。
  ログ（監査ログを含む）: CloudWatch Logs の $(out LogGroupName)
EOF
if [ "$APPLY_NEEDED" = 1 ]; then
  cat <<EOF

  ※ gateway.yaml.template の allow_cidrs に管理画面の範囲（$CONSOLE_CIDR）を足しました。
    ゲートウェイに反映するまでは、ホーム・利用料・利用上限の画面がゲートウェイの 403 で使えません。
    管理画面にログインし、「反映」の画面で反映してください（10分ほどかかります）。
EOF
fi
