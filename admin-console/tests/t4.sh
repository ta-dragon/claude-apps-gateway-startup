T="$(cd "$(dirname "$0")" && pwd)"; cd "$T"
B=http://127.0.0.1:18765; J=/tmp/ctest-cookies4
URL=$(grep -o 'http://127.0.0.1:18765/?t=[A-Za-z0-9_-]*' console.out); curl -s -c $J -o /dev/null "$URL"
sed -i 's/FAKE_DEPLOY_SLEEP:-1/FAKE_DEPLOY_SLEEP:-3/' gw/scripts/deploy.sh; echo 0 > gw/fake-rc
curl -s -b $J -X POST -H 'X-Console: 1' $B/api/apply; echo
sleep 3; pkill -INT -f "admin-console/console.py"; echo "console stopped (SIGINT)"
sleep 10; L=$(ls -t data/logs/*.log | head -1); tail -3 "$L"
grep -q "=== Deploy Complete ===" "$L" && echo "PASS 管理画面を止めても deploy.sh は最後まで動く" || echo "FAIL deploy.sh が途中で止まった"
