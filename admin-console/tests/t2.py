# テンプレート書き換えの単体テスト + 書き換えたポリシーで実物のゲートウェイが起動するか
import os, sys, shutil, subprocess, tempfile, json, time, urllib.request, yaml
T = os.path.dirname(os.path.abspath(__file__))
work = tempfile.mkdtemp()
GWD = os.path.join(work, "gw")
shutil.copytree(os.path.join(T, "gwdir"), GWD)
# テンプレートは S3（模擬の aws が $MOCK_S3 のフォルダに置く）
TPL = os.path.join(work, "s3", "bkt", "gateway.yaml.template")
os.makedirs(os.path.dirname(TPL))
shutil.copy(os.path.join(T, "gwdir", "gateway.yaml.template"), TPL)
os.environ.update(AWS_REGION="ap-northeast-1", CONSOLE_BUCKET="bkt", MOCK_S3=os.path.join(work, "s3"),
                  MOCK_STATE=os.path.join(work, "mock-state.json"), PATH=os.path.join(T, "bin") + os.pathsep + os.environ["PATH"])
sys.path.insert(0, os.path.dirname(T))
import console as C
P = F = 0
def ok(cond, name):
    global P, F
    print(("PASS " if cond else "FAIL ") + name); P += cond; F += (not cond)
def raises(fn, name, frag=""):
    try:
        fn(); ok(False, name)
    except C.Fail as e:
        ok(frag in str(e), f"{name}: {e}")
st = C.template_state()
ok([p["groups"] for p in st["policies"]] == [["claude-power", "claude-admins"], ["claude-standard"], []], "初期の3ポリシー")
ok(st["ng"] == [] and st["pending"] is True and st["deployed"] is None, "NG なし・未反映扱い")
E = lambda: [{"src": p["src"], "groups": p["groups"], "models": p["models"]} for p in C.template_state()["policies"]]
et = lambda: C.template_state()["etag"]
# 並べ替え + 追加 + モデル変更
e = E(); e[0], e[1] = e[1], e[0]; e.insert(2, {"src": None, "groups": ["claude-sales"], "models": ["claude-haiku-5-5"]}); e[3]["models"] = ["claude-sonnet-5-5", "claude-haiku-5-5"]
C.write_policies(et(), e, "t")
s2 = C.template_state()
ok([(p["groups"], p["models"]) for p in s2["policies"]] == [(["claude-standard"], ["claude-sonnet-5-5", "claude-haiku-5-5"]), (["claude-power", "claude-admins"], ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]), (["claude-sales"], ["claude-haiku-5-5"]), ([], ["claude-sonnet-5-5", "claude-haiku-5-5"])], "並べ替え・追加・変更が反映")
doc = C.parse_template_text(open(TPL, encoding="utf-8").read())
base = doc["managed"]["policies"][-1]
ok(base["code"].get("parentSettingsBehavior") == "merge" and base["desktop"]["banner"]["enabled"] is True, "基本ポリシーの他のキー（merge・desktop）を保持")
txt = open(TPL, encoding="utf-8").read()
ok("- match: {groups: [claude-standard]}" in txt, "match は1行で書く")
# 削除
e = E(); del e[2]; C.write_policies(et(), e, "t")
ok(len(C.template_state()["policies"]) == 3, "削除")
# 異常系
raises(lambda: C.write_policies("x" * 64, E(), "t"), "etag 違いは 409", "ほかで変更")
e = E(); e.append(e.pop(0)); raises(lambda: C.write_policies(et(), e, "t"), "全員向けを最後から動かせない")
e = E(); e[0]["models"] = []; raises(lambda: C.write_policies(et(), e, "t"), "モデル0個は NG", "availableModels が空")
e = E(); e[0]["models"] = ["claude-fable-5"]; raises(lambda: C.write_policies(et(), e, "t"), "一覧にないモデルは NG", "models: の一覧にありません")
e = E(); e[0]["groups"] = []; raises(lambda: C.write_policies(et(), e, "t"), "グループ空は NG")
e = E(); e[0]["groups"] = ["bad name"]; raises(lambda: C.write_policies(et(), e, "t"), "不正なグループ名は NG")
e = E(); e[1]["src"] = 0; raises(lambda: C.write_policies(et(), e, "t"), "src の重複は NG")
e = E(); e[0]["src"] = 99; raises(lambda: C.write_policies(et(), e, "t"), "範囲外 src は NG")
raises(lambda: C.write_policies(et(), [], "t"), "空は NG")
e = E(); e.insert(0, {"src": None, "groups": ["claude-standard"], "models": ["claude-haiku-5-5"]})
w = C.write_policies(et(), e, "t"); ok(any("先に一致" in x for x in w), "後ろの行が隠れると注意を返す")
e = E(); del e[0]; C.write_policies(et(), e, "t")
# policies の直後が別ブロック（空行なし）・行頭コメントでも範囲が正しい
for tail in ["admin:\n  x: 1\n", "# comment at col 0\nadmin:\n  x: 1\n"]:
    t = "managed:\n  policies:\n    - match: {}\n      code: {availableModels: [m1], enforceAvailableModels: true}\n" + tail
    s, en, ind = C.policies_span(t)
    ok(t.split("\n")[en].startswith(("admin:", "# comment")) and ind == 2, f"範囲の終わり: {tail.splitlines()[0]}")
# managed の他のキー（例えば managed.foo）を壊さない
t0 = open(TPL, encoding="utf-8").read()
open(TPL, "w", encoding="utf-8").write(t0.replace("managed:\n  policies:\n", "managed:\n  policies:\n", 1).replace("\nadmin:\n", "  # trailing comment in managed\n\nadmin:\n", 1))
C.write_policies(et(), E(), "t")
ok("  # trailing comment in managed" in open(TPL, encoding="utf-8").read(), "policies の後のコメントを保持")
# 組み立てて、実物のゲートウェイで起動できるか
env = dict(os.environ)
r = subprocess.run(["bash", "-c", 'set -a; . ./.env; set +a; PUBLIC_URL="https://${GATEWAY_HOSTNAME}" AWS_REGION="${BEDROCK_REGION}" OUT=/tmp/t2-stamped.yaml ./scripts/stamp-config.sh'], cwd=GWD, env=dict(os.environ, TEMPLATE=TPL), capture_output=True, text=True)
ok(r.returncode == 0, "stamp-config.sh が通る " + r.stderr.strip()[-200:])
e = E(); e.insert(0, {"src": None, "groups": ["claude-sales"], "models": ["claude-opus-5-5"]}); C.write_policies(et(), e, "t")
subprocess.run(["bash", "-c", 'set -a; . ./.env; set +a; PUBLIC_URL="https://${GATEWAY_HOSTNAME}" AWS_REGION="${BEDROCK_REGION}" OUT=/tmp/t2-stamped.yaml ./scripts/stamp-config.sh'], cwd=GWD, env=dict(os.environ, TEMPLATE=TPL), check=True, capture_output=True)
pols = yaml.safe_load(open("/tmp/t2-stamped.yaml"))["managed"]["policies"]
fc = yaml.safe_load(open(os.path.join(T, "gateway-test.yaml")))
fc["managed"]["policies"] = pols
fc["listen"]["port"] = 18081
fc["models"] = yaml.safe_load(open("/tmp/t2-stamped.yaml"))["models"]
fc.setdefault("access_control", {})["allow_cidrs"] = ["127.0.0.0/8"]
fc["listen"]["trusted_proxies"] = ["10.255.0.0/16"]
yaml.safe_dump(fc, open("/tmp/t2-gw.yaml", "w"), allow_unicode=True, sort_keys=False)
genv = dict(os.environ, OIDC_CLIENT_SECRET="x", GATEWAY_JWT_SECRET="j" * 48, GATEWAY_ADMIN_WRITE_KEY="w" * 40, GATEWAY_ADMIN_READ_KEY="r" * 40,
            CLAUDE_CONFIG_DIR="/tmp/.claude-t2", CLAUDE_GATEWAY_ALLOW_LOOPBACK="1")
gp = subprocess.Popen([os.environ.get("CLAUDE_BIN") or os.path.join(T, ".bin/claude"), "gateway", "--config", "/tmp/t2-gw.yaml"], stdout=open("/tmp/t2-gw.log", "w"), stderr=subprocess.STDOUT, env=genv)
code = None
for _ in range(30):
    time.sleep(0.5)
    try:
        code = urllib.request.urlopen("http://127.0.0.1:18081/healthz", timeout=2).status; break
    except Exception:
        if gp.poll() is not None: break
ok(code == 200, "書き換えた policies（4つ・新グループ）で実物のゲートウェイが起動する")
gp.terminate(); gp.wait()
if code != 200: print(open("/tmp/t2-gw.log").read()[-1500:])
print(f"== 結果: PASS {P} / FAIL {F}")
