# 単体テスト: 管理 API キーの送信先の制限（URL の形・リダイレクト）と、/effective のページをたどる処理
import os, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
work = tempfile.mkdtemp()
os.environ.update(GATEWAY_DIR=os.path.join(work, "gw"), CONSOLE_DATA_DIR=os.path.join(work, "data"), AWS_REGION="ap-northeast-1")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import console as C

P = F = 0
def ok(cond, name):
    global P, F
    print(("PASS " if cond else "FAIL ") + name); P += bool(cond); F += (not cond)

print("== GW の形")
ok(C.check_gw_url("https://claude-gateway.ai.example.co.jp") is None, "https のホスト名は使える")
ok(C.check_gw_url("http://127.0.0.1:18080") is None, "127.0.0.1 の http は使える（試験用）")
ok(C.check_gw_url("http://claude-gateway.ai.example.co.jp") is not None, "ほかのホストの http は使えない")
ok(C.check_gw_url("https://user:pw@gw.example.co.jp") is not None, "認証情報を含む URL は使えない")
ok(C.check_gw_url("https://gw.example.co.jp/proxy") is not None, "パスを含む URL は使えない")
ok(C.check_gw_url("ftp://gw.example.co.jp") is not None, "https 以外は使えない")

print("== リダイレクトを追わない")
seen = []
class Other(BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append(self.headers.get("x-api-key"))
        self.send_response(200); self.end_headers(); self.wfile.write(b"{}")
    def log_message(self, *a): pass
other = HTTPServer(("127.0.0.1", 0), Other)
class Redir(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(302); self.send_header("Location", f"http://127.0.0.1:{other.server_port}/steal"); self.end_headers()
    def log_message(self, *a): pass
red = HTTPServer(("127.0.0.1", 0), Redir)
for s in (other, red):
    threading.Thread(target=s.serve_forever, daemon=True).start()
C.GW = f"http://127.0.0.1:{red.server_port}"
C.ADMIN_KEY = "k" * 40
try:
    C.gw("GET", "/v1/organizations/spend_limits")
    ok(False, "リダイレクトはエラーになる")
except C.Fail as e:
    ok("リダイレクト" in str(e), "リダイレクトはエラーになる")
ok(seen == [], "転送先にキーを送らない")
C.GW = "http://gw.example.co.jp"
try:
    C.gw("GET", "/v1/organizations/spend_limits"); ok(False, "形の正しくない GW には送らない")
except C.Fail as e:
    ok("https" in str(e), "形の正しくない GW には送らない")

print("== /effective の続きのページ")
calls = []
def fake_gw(method, path, query=None, body=None, timeout=30):
    # 実物の既定（1ページ20行）を超える分は next_page で続ける模擬
    ids = query["user_ids[]"]
    rows = [{"scope": {"user_id": u}, "period": p} for u in ids for p in C.PERIODS]
    start = int(query.get("page") or 0)
    calls.append((len(ids), query.get("page")))
    size = 20
    nxt = start + size
    return {"data": rows[start:nxt], "next_page": str(nxt) if nxt < len(rows) else None}
C.gw = fake_gw
subs = [f"u{i}" for i in range(50)]
rows = C.effective_for(subs)
ok(len(rows) == 150, f"50人分（150行）をすべて取得（{len(rows)}行）")
ok(len(calls) == 8, f"next_page をたどる（{len(calls)}回）")
ok({r["scope"]["user_id"] for r in rows} == set(subs), "全員の行がある")
calls.clear()
rows = C.effective_for([f"u{i}" for i in range(120)])
ok(len(rows) == 360 and calls[0][0] == 100, "100人ごとに分けて取得")
print(f"== 結果: PASS {P} / FAIL {F}")
