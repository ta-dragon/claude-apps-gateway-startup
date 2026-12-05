#!/bin/bash
# E2E 用: テスト環境の PostgreSQL（ゲートウェイの記録）に、.tmp.sql の SQL を流す
cd "$(dirname "$0")"
PGPASSWORD=p psql -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U u claude_gateway -f .tmp.sql
