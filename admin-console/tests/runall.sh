#!/bin/bash
# テストごとにテスト環境を作り直して全テストを流す
T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
fresh() {
  pkill -f "scripts/deploy.sh" 2>/dev/null; pkill -f "aws/apply.sh" 2>/dev/null
  rm -f gwdir/fake-sleep gwdir/fake-rc mock-fail console.out
  nohup bash up.sh > /dev/null 2>&1 < /dev/null &
  for i in $(seq 1 60); do grep -q '^管理画面:' console.out 2>/dev/null && break; sleep 0.5; done
}
for t in t1.sh t3.sh t5.sh t6.sh t7.sh t10.sh; do
  fresh; echo "######## $t"; bash $t 2>&1 | grep -E "FAIL|結果|PASS 重複"
done
fresh
echo "######## t2.py"; python3 t2.py 2>&1 | grep -E "FAIL|結果|PASS [0-9]+ /" | tail -5
echo "######## t8.py"; python3 t8.py 2>&1 | grep -E "^(FAIL|== 結果)"
echo "######## t9.py"; python3 t9.py 2>&1 | grep -E "^(FAIL|== 結果)"
