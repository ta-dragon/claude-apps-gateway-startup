# テスト環境の管理画面と模擬の aws・Cognito に渡す設定（up.sh と restart-console.sh が読み込む）
# T（このフォルダ）と CONSOLE_DIR（admin-console）を決めてから読み込む
export MOCK_STATE="$T/mock-state.json" MOCK_LOG="$T/mock.log" MOCK_S3="$T/s3"
export MOCK_CLIENT_ID=test-console-client MOCK_CLIENT_SECRET="$(cat /tmp/ctest-client-secret 2>/dev/null)"
export MOCK_APPLY_SH="$CONSOLE_DIR/aws/apply.sh" MOCK_GATEWAY_DIR="$T/gw" IDP_USER="$T/idp-user.json"
export PATH="$T/bin:$PATH" AWS_REGION=ap-northeast-1
# 管理画面の設定（AWS では ECS のタスク定義で渡すもの）
export POOL_ID=ap-northeast-1_TestPool1 GW=http://127.0.0.1:18080 GATEWAY_NAME=claude-gateway ALLOWED_EMAIL_DOMAINS=example.co.jp
export CONSOLE_URL=http://127.0.0.1:18765 CONSOLE_LISTEN=127.0.0.1 CONSOLE_CLIENT_ID=test-console-client
export OIDC_ISSUER=http://127.0.0.1:18090 CONSOLE_BUCKET=claude-gateway-console-test APPLY_PROJECT=claude-gateway-console-apply
# テストの途中で権限を確かめ直さない（確かめ直すテストだけ短くする）
export SESSION_RECHECK_MINUTES="${SESSION_RECHECK_MINUTES:-1440}"
