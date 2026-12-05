#!/bin/bash
# 模擬 deploy.sh: 実物と同じく stamp-config で組み立て、FAKE_DEPLOY_RC で終了コードを決める
set -e
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
echo "=== Claude Gateway Deploy ==="
PUBLIC_URL="https://$GATEWAY_HOSTNAME" AWS_REGION="$BEDROCK_REGION" TEMPLATE=./gateway.yaml.template OUT=/tmp/fake-gw.yaml ./scripts/stamp-config.sh
grep -c "availableModels" /tmp/fake-gw.yaml | sed 's/^/policies with availableModels: /'
for i in 1 2 3; do echo "Step $i/5: working..."; sleep "$(cat ./fake-sleep 2>/dev/null || echo "${FAKE_DEPLOY_SLEEP:-1}")"; done
rc=$(cat ./fake-rc 2>/dev/null || echo 0)
[ "$rc" = 0 ] && echo "=== Deploy Complete ===" || echo "❌ simulated failure"
exit "$rc"
