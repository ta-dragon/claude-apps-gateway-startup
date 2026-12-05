#!/bin/bash
# テスト環境を起動: PostgreSQL・実物のゲートウェイ(18080)・管理画面(8765)。Ctrl+C か kill で停止
T="$(cd "$(dirname "$0")" && pwd)"; CONSOLE_DIR="$(cd "$T/.." && pwd)"
CLAUDE_BIN="${CLAUDE_BIN:-$T/.bin/claude}"
[ -x "$CLAUDE_BIN" ] || { echo "ゲートウェイの実行ファイルがありません。先に get-claude.sh を実行してください: $CLAUDE_BIN" >&2; exit 1; }
chmod +x "$T/bin/aws" "$T/gwdir/scripts/"*.sh 2>/dev/null
sudo -n service postgresql start >/dev/null 2>&1 || true
pkill -f "claude gateway" 2>/dev/null; pkill -f "admin-console/console.py" 2>/dev/null; sleep 1
export OIDC_CLIENT_SECRET=x GATEWAY_JWT_SECRET=$(head -c 48 /dev/urandom | base64 -w0) CLAUDE_CONFIG_DIR=/tmp/.claude-probe CLAUDE_GATEWAY_ALLOW_LOOPBACK=1
export GATEWAY_ADMIN_WRITE_KEY=wkey$(head -c 48 /dev/urandom | base64 -w0 | tr -dc a-zA-Z0-9) GATEWAY_ADMIN_READ_KEY=rkey$(head -c 48 /dev/urandom | base64 -w0 | tr -dc a-zA-Z0-9)
sed 's#10.0.0.0/16#127.0.0.0/8#' "$T/gateway-test.yaml" | sed '/allow_cidrs:/{n;s#.*#    - 127.0.0.0/8#}' > /tmp/api.yaml
("$CLAUDE_BIN" gateway --config /tmp/api.yaml > /tmp/gw.log 2>&1 &)
sleep 6
D=$(date -u +%F); Y=$(date -u -d yesterday +%F); M=$(date -u +%Y-%m); W=$(date -u +%G-W%V)
PGPASSWORD=p psql -q -h 127.0.0.1 -U u claude_gateway <<SQL
DELETE FROM spend; DELETE FROM principal_emails; DELETE FROM principal_groups; DELETE FROM spend_limits; DELETE FROM admin_audit;
INSERT INTO spend(principal,period,cents) VALUES ('sub-a','$D',123.5),('sub-a','$Y',50),('sub-a','$M',173.5),('sub-a','$W',173.5),('sub-b','$D',40),('sub-b','$M',40),('sub-b','$W',40);
INSERT INTO principal_emails(principal,email,name,groups) VALUES ('sub-a','a@example.co.jp','A','["claude-power"]'),('sub-b','b@example.co.jp','B','["claude-standard"]');
INSERT INTO principal_groups(day,principal,groups) VALUES ('$D','sub-a','["claude-power"]'),('$Y','sub-a','["claude-power"]'),('$D','sub-b','["claude-standard"]');
SQL
export MOCK_STATE="$T/mock-state.json" MOCK_LOG="$T/mock.log" MOCK_ADMIN_KEY="$GATEWAY_ADMIN_WRITE_KEY"
: > "$MOCK_LOG"
cat > "$MOCK_STATE" <<J
{"groups": {"claude-standard": "一般", "claude-power": "開発", "claude-admins": "管理者"},
 "users": {"sub-a": {"Username": "sub-a", "sub": "sub-a", "email": "a@example.co.jp", "Enabled": true, "UserStatus": "CONFIRMED", "groups": ["claude-power"]},
           "sub-b": {"Username": "sub-b", "sub": "sub-b", "email": "b@example.co.jp", "Enabled": true, "UserStatus": "CONFIRMED", "groups": ["claude-standard"]},
           "sub-c": {"Username": "sub-c", "sub": "sub-c", "email": "c@example.co.jp", "Enabled": true, "UserStatus": "FORCE_CHANGE_PASSWORD", "groups": []}}}
J
rm -rf "$T/data" "$T/gw"; cp -r "$T/gwdir" "$T/gw"
export PATH="$T/bin:$PATH" AWS_REGION=ap-northeast-1 GATEWAY_DIR="$T/gw" GW=http://127.0.0.1:18080 CONSOLE_DATA_DIR="$T/data"
echo "$GATEWAY_ADMIN_WRITE_KEY" > /tmp/ctest-wkey
exec python3 "${CONSOLE:-$CONSOLE_DIR/console.py}" > "$T/console.out" 2>&1
