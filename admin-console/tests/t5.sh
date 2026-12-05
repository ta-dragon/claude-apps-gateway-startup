cd "$(dirname "$0")"; B=http://127.0.0.1:18765; J=/tmp/ck5
curl -s -c $J -o /dev/null "$(grep -o 'http://127.0.0.1:18765/?t=[A-Za-z0-9_-]*' console.out)"
A() { local m=$1 p=$2; shift 2; curl -s -b $J -X "$m" -H 'X-Console: 1' -H 'Content-Type: application/json' "$B/api/$p" "$@"; }
A GET policies > /tmp/p5.json
E=$(python3 -c "import json; d=json.load(open('/tmp/p5.json')); e=[{'src':p['src'],'groups':p['groups'],'models':p['models']} for p in d['policies']]; e.insert(len(e)-1,{'src':None,'groups':['pre-made'],'models':['claude-haiku-5-5']}); print(json.dumps({'etag':d['etag'],'policies':e}))")
A POST policies -d "$E"; echo
A POST groups -d '{"name":"pre-made","models":["claude-opus-5-5"]}'; echo
A GET policies | python3 -c "import json,sys; d=json.load(sys.stdin); n=sum('pre-made' in p['groups'] for p in d['policies']); print('PASS 重複行を追加しない' if n==1 else f'FAIL 行数 {n}')"
