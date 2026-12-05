#!/usr/bin/env python3
"""claude-apps-gateway 管理画面（作業用 PC のローカル専用）

使い方（WSL のターミナルで、AWS_PROFILE と AWS_REGION を設定し VPN に接続してから）:
    python3 console.py
表示された http://127.0.0.1:18765/?t=... をブラウザで開く。

必要なもの: Python 3.10 以上、PyYAML（python3-yaml）、AWS CLI v2。追加のインストールは不要。
"""
import copy
import datetime as dt
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"
DATA = Path(os.environ.get("CONSOLE_DATA_DIR", str(HERE / "data")))
PORT = int(os.environ.get("CONSOLE_PORT", "18765"))
GATEWAY_DIR = Path(os.path.expanduser(os.environ.get(
    "GATEWAY_DIR", "~/anthropic-on-aws/claude-apps-gateway/cdk")))
TEMPLATE = GATEWAY_DIR / "gateway.yaml.template"

GROUP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
EMAIL_RE = re.compile(r"^[^@\s,;\"'<>]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
USERNAME_RE = re.compile(r"^[\w.@+-]{1,128}$")
LIMIT_ID_RE = re.compile(r"^spl_[A-Za-z0-9]{1,64}$")
PERIODS = ("daily", "weekly", "monthly")


class Fail(Exception):
    """画面にそのまま表示するエラー。"""

    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


# ---------------------------------------------------------------- 設定の読み込み
def read_env_file(path):
    """.env から必要な値だけを読む（シークレットは保持しない）。"""
    want = {"GATEWAY_NAME", "GATEWAY_HOSTNAME", "OIDC_ISSUER", "ALLOWED_EMAIL_DOMAINS", "BEDROCK_REGION"}
    out = {}
    try:
        for line in Path(path).read_text(encoding="utf-8").splitlines():
            m = re.match(r"^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$", line)
            if m and m.group(1) in want:
                v = m.group(2).strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                    v = v[1:-1]
                out[m.group(1)] = v
    except FileNotFoundError:
        pass
    return out


ENV = read_env_file(GATEWAY_DIR / ".env")
REGION = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or ""
POOL_ID = os.environ.get("POOL_ID") or (ENV.get("OIDC_ISSUER", "").rstrip("/").rsplit("/", 1)[-1] if ENV.get("OIDC_ISSUER") else "")
GW = (os.environ.get("GW") or (f"https://{ENV['GATEWAY_HOSTNAME']}" if ENV.get("GATEWAY_HOSTNAME") else "")).rstrip("/")
ADMIN_SECRET_ID = os.environ.get("ADMIN_KEY_SECRET") or f"{ENV.get('GATEWAY_NAME', 'claude-gateway')}-admin-write-key"
ALLOWED_DOMAINS = [d.strip().lower() for d in ENV.get("ALLOWED_EMAIL_DOMAINS", "").split(",") if d.strip()]
ADMIN_KEY = None  # Secrets Manager から取り出してメモリにだけ置く
ACCOUNT = ""  # 起動時に sts get-caller-identity で確かめた AWS アカウント


def check_gw_url(url):
    """書き込み用の管理 API キーを送る先として正しいか。問題があれば理由を返す。"""
    p = urllib.parse.urlsplit(url)
    if p.username or p.password or p.query or p.fragment or p.path not in ("", "/"):
        return f"GW（{url}）にはパス・認証情報・? 以降を含めず、https://ホスト名 の形で指定します"
    if p.scheme == "https" and p.hostname:
        return None
    if p.scheme == "http" and p.hostname in ("127.0.0.1", "localhost", "::1"):
        return None  # 作業用 PC 上の試験用ゲートウェイだけ http を認める
    return f"GW（{url}）は https:// で始めます（http は 127.0.0.1・localhost だけ）"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """リダイレクトを追わない（追うと x-api-key が転送先にも送られるため）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"リダイレクト（{newurl}）は追いません。GW を確認してください",
                                     headers, fp)


OPENER = urllib.request.build_opener(NoRedirect)

LOCK = threading.RLock()  # Cognito・テンプレートの書き換えを1つずつ行う


# ---------------------------------------------------------------- 監査ログ
def audit(action, target, ok, detail=None):
    DATA.mkdir(parents=True, exist_ok=True)
    rec = {"at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
           "action": action, "target": target, "ok": ok}
    if detail is not None:
        rec["detail"] = detail
    with open(DATA / "audit.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


# ---------------------------------------------------------------- AWS CLI
def aws(*args, timeout=60):
    cmd = ["aws", *args, "--output", "json"]
    if REGION:
        cmd += ["--region", REGION]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        raise Fail("aws コマンドが見つかりません（手順0-6）", 500)
    except subprocess.TimeoutExpired:
        raise Fail(f"aws {args[0]} {args[1]} が {timeout} 秒以内に終わりませんでした", 504)
    if p.returncode != 0:
        msg = (p.stderr or p.stdout).strip().splitlines()
        raise Fail(f"aws {args[0]} {args[1]} が失敗しました: {msg[-1] if msg else p.returncode}", 502)
    out = p.stdout.strip()
    return json.loads(out) if out else {}


def cognito(op, *args, **kw):
    return aws("cognito-idp", op, "--user-pool-id", POOL_ID, *args, **kw)


def attr(user, name):
    for a in user.get("Attributes") or user.get("UserAttributes") or []:
        if a.get("Name") == name:
            return a.get("Value")
    return None


def list_groups(include_tags=False):
    """Cognito のグループ。既定では部署タグ（tag- で始まるもの）を除く。"""
    gs = cognito("list-groups").get("Groups", [])
    out = [{"name": g["GroupName"], "description": g.get("Description") or ""} for g in gs]
    return out if include_tags else [g for g in out if not is_tag(g["name"])]


# ---------------------------------------------------------------- 部署タグ
# 部署（部・課・係など）は Cognito のグループ「tag-<ID>」として作る。トークンの cognito:groups に入るので、
# ゲートウェイの「グループの上限（1人あたり）」と「グループ別の利用額」がそのまま使える。
# 部署は何段でも入れ子にできる。表示名・上の部署・月の目安額は、グループの説明（Description）に JSON で持つ。
# 人をある部署に入れるときは、その上の部署すべてにも入れる（上の部署の金額に下の部署の分が入る）。
TAG_PREFIX = "tag-"
TAG_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,40}$")


def is_tag(name):
    return isinstance(name, str) and name.startswith(TAG_PREFIX)


def tag_meta(g):
    try:
        m = json.loads(g.get("description") or "")
        if not isinstance(m, dict):
            raise ValueError
    except ValueError:
        m = {}
    budget = m.get("budget")
    parent = m.get("parent")
    return {"name": g["name"], "label": str(m.get("label") or g["name"][len(TAG_PREFIX):]),
            "parent": parent if is_tag(parent) and parent != g["name"] else None,
            "budget": budget if isinstance(budget, str) and budget.isdigit() else None}


def tag_desc(t):
    return json.dumps({"label": t["label"], "parent": t["parent"], "budget": t["budget"]}, ensure_ascii=False)


def list_tags():
    return [tag_meta(g) for g in list_groups(include_tags=True) if is_tag(g["name"])]


def tag_archive():
    """削除した部署の表示名と上の部署（state.json に残したもの）。"""
    a = load_state().get("tag_archive")
    return a if isinstance(a, dict) else {}


def tag_chain(name, tags):
    """その部署と、上の部署すべて（近い順）。"""
    by = {t["name"]: t for t in tags}
    if name not in by:
        raise Fail(f"部署 {name} がありません")
    out = []
    while name in by and name not in out:  # 説明を手で書き換えて輪になっていても止まる
        out.append(name)
        name = by[name]["parent"]
    return out


def list_users():
    users = cognito("list-users", timeout=120).get("Users", [])
    out = {}
    for u in users:
        out[u["Username"]] = {
            "username": u["Username"], "sub": attr(u, "sub"), "email": attr(u, "email"),
            "enabled": bool(u.get("Enabled", True)), "status": u.get("UserStatus"),
            "created": u.get("UserCreateDate"), "groups": []}
    return out


def users_with_groups():
    """ユーザーと所属。u["groups"] は権限グループ、u["tags"] は部署タグ。"""
    users = list_users()
    groups = list_groups(include_tags=True)
    for u in users.values():
        u["tags"] = []
    for g in groups:
        key = "tags" if is_tag(g["name"]) else "groups"
        for u in cognito("list-users-in-group", "--group-name", g["name"], timeout=120).get("Users", []):
            if u["Username"] in users:
                users[u["Username"]][key].append(g["name"])
    return list(users.values()), [g for g in groups if not is_tag(g["name"])]


def find_user(username):
    if not isinstance(username, str) or not USERNAME_RE.match(username):
        raise Fail("ユーザー名の形式が正しくありません")
    u = cognito("admin-get-user", "--username", username)
    return {"username": u["Username"], "sub": attr(u, "sub"), "email": attr(u, "email"),
            "enabled": bool(u.get("Enabled", True))}


# ---------------------------------------------------------------- 管理 API
def load_admin_key():
    global ADMIN_KEY
    v = aws("secretsmanager", "get-secret-value", "--secret-id", ADMIN_SECRET_ID)
    key = (v.get("SecretString") or "").strip()
    if len(key) < 32:
        raise Fail(f"{ADMIN_SECRET_ID} の値が取り出せないか短すぎます", 500)
    ADMIN_KEY = key


def gw(method, path, query=None, body=None, timeout=30):
    if not GW:
        raise Fail("ゲートウェイの URL（GW）が分かりません", 500)
    bad = check_gw_url(GW)
    if bad:
        raise Fail(bad, 500)
    if ADMIN_KEY is None:
        load_admin_key()
    url = GW + path
    if query:
        url += "?" + urllib.parse.urlencode(query, doseq=True)
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("x-api-key", ADMIN_KEY)
    if data is not None:
        req.add_header("content-type", "application/json")
    try:
        with OPENER.open(req, timeout=timeout) as r:
            txt = r.read().decode()
            return json.loads(txt) if txt else {}
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode())["error"]["message"]
        except Exception:
            msg = e.reason
        raise Fail(f"ゲートウェイが HTTP {e.code} を返しました: {msg}", 502)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise Fail(f"ゲートウェイに接続できません（VPN 接続と GW={GW} を確認）: {getattr(e, 'reason', e)}", 502)


def all_limits():
    out, after = [], None
    for _ in range(100):
        q = {"limit": 100}
        if after:
            q["after_id"] = after
        r = gw("GET", "/v1/organizations/spend_limits", q)
        out += r.get("data", [])
        if not r.get("has_more"):
            return out
        after = r.get("last_id")
    raise Fail("上限の一覧が多すぎます", 500)


def effective_for(subs):
    """利用者ごとの実効上限と利用額。応答はページに分かれるので、next_page を最後までたどる。"""
    rows = []
    for i in range(0, len(subs), 100):
        page = None
        for _ in range(100):
            q = {"user_ids[]": subs[i:i + 100], "limit": 1000}
            if page:
                q["page"] = page
            r = gw("GET", "/v1/organizations/spend_limits/effective", q)
            rows += r.get("data", [])
            page = r.get("next_page")
            if not page:
                break
        else:
            raise Fail("利用額の応答が終わりません（next_page が続きます）", 502)
    return rows


def cost_report(start, end, group_by=None, bucket=None):
    """利用額の集計。group_by を省くと全体の合計、bucket="1d" で日ごとに分ける（ゲートウェイは日単位でだけ記録する）。"""
    out, page = [], None
    for _ in range(50):
        q = {"starting_at": start, "ending_at": end, "limit": 1000}
        if group_by:
            q["group_by[]"] = [group_by]
        if bucket:
            q["time_bucket_width"] = bucket
        if page:
            q["page"] = page
        r = gw("GET", "/v1/organizations/analytics/cost", q, timeout=60)
        out += r.get("data", [])
        if not r.get("has_more"):
            return out, r.get("data_refreshed_at")
        page = r.get("next_page")
    raise Fail("利用額のデータが多すぎます。期間を短くしてください", 500)


def period_starts(now=None):
    """UTC の今日・今週（月曜始まり）・今月の [開始, 終了)。"""
    now = now or dt.datetime.now(dt.timezone.utc)
    d0 = dt.datetime(now.year, now.month, now.day, tzinfo=dt.timezone.utc)
    w0 = d0 - dt.timedelta(days=d0.weekday())
    m0 = d0.replace(day=1)
    m1 = (m0 + dt.timedelta(days=32)).replace(day=1)
    z = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"daily": (z(d0), z(d0 + dt.timedelta(days=1))),
            "weekly": (z(w0), z(w0 + dt.timedelta(days=7))),
            "monthly": (z(m0), z(m1))}


# ---------------------------------------------------------------- テンプレート（managed.policies）
PLACEHOLDER = re.compile(r"@@([A-Z0-9_]+)@@")


def parse_template_text(text):
    """@@TOKEN@@ を仮の値に置き換えて YAML として読む（読むだけ。書き戻しには使わない）。"""
    lines = []
    for line in text.splitlines():
        if re.fullmatch(r"\s*@@[A-Z0-9_]+@@\s*", line):
            lines.append("# " + line.strip())
        else:
            lines.append(PLACEHOLDER.sub(lambda m: f"ATAT_{m.group(1)}_ATAT", line))
    return yaml.safe_load("\n".join(lines)) or {}


def policies_span(text):
    """managed: の下の policies: ブロックの行範囲 (開始行, 終了行, インデント) を返す。"""
    lines = text.split("\n")
    mi = next((i for i, l in enumerate(lines) if re.fullmatch(r"managed:\s*(#.*)?", l)), None)
    if mi is None:
        raise Fail("gateway.yaml.template に managed: ブロックがありません（手順2-5）", 500)
    pi = None
    for i in range(mi + 1, len(lines)):
        l = lines[i]
        if not l.strip():
            continue
        ind = len(l) - len(l.lstrip(" "))
        if ind == 0:
            break
        if re.fullmatch(r"\s+policies:\s*(#.*)?", l):
            pi = i
            break
    if pi is None:
        raise Fail("managed: の下に policies: がありません（手順2-5）", 500)
    pind = len(lines[pi]) - len(lines[pi].lstrip(" "))
    end = pi + 1
    last = pi
    for i in range(pi + 1, len(lines)):
        l = lines[i]
        if not l.strip():
            continue
        ind = len(l) - len(l.lstrip(" "))
        if ind <= pind:
            break
        last = i
    end = last + 1
    return pi, end, pind


class FlowDumper(yaml.SafeDumper):
    pass


def _repr_list(dumper, data):
    flow = all(not isinstance(x, (dict, list)) for x in data)
    return dumper.represent_sequence("tag:yaml.org,2002:seq", data, flow_style=flow)


def _repr_dict(dumper, data):
    # match: { groups: [a, b] } や banner: { enabled: true, text: ... } のような小さいものだけ1行で書く
    vals = list(data.values())
    flow = (len(data) == 0
            or (len(data) == 1 and isinstance(vals[0], list) and all(not isinstance(x, (dict, list)) for x in vals[0]))
            or (len(data) <= 3 and all(not isinstance(v, (dict, list)) for v in vals)))
    return dumper.represent_mapping("tag:yaml.org,2002:map", data, flow_style=flow)


FlowDumper.add_representer(list, _repr_list)
FlowDumper.add_representer(dict, _repr_dict)


def dump_policies(pols, indent):
    body = yaml.dump(pols, Dumper=FlowDumper, sort_keys=False, allow_unicode=True, width=1000, indent=2)
    pad = " " * (indent + 2)
    note = f"{pad}# この policies: は管理画面（admin-console）が書き換えます。上から順に判定し、最初に一致したものを使います\n"
    return note + "".join(pad + l + "\n" for l in body.rstrip("\n").split("\n"))


def policy_groups(p):
    """生のポリシー（辞書）の match.groups。"""
    m = p.get("match") if isinstance(p, dict) else None
    gs = m.get("groups") if isinstance(m, dict) else None
    return gs if isinstance(gs, list) else []


def model_key(p):
    return "code" if "code" in p or "cli" not in p else "cli"


def read_template():
    try:
        text = TEMPLATE.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise Fail(f"{TEMPLATE} がありません。GATEWAY_DIR を確認してください", 500)
    try:
        doc = parse_template_text(text)
    except yaml.YAMLError as e:
        raise Fail(f"gateway.yaml.template を YAML として読めません: {e}", 500)
    return text, doc


def catalog(doc):
    return [{"id": m.get("id"), "label": m.get("label") or m.get("id")}
            for m in doc.get("models") or [] if isinstance(m, dict) and m.get("id")]


def validate_policies(pols, model_ids, known_groups=None):
    """致命的な問題（NG）と注意（warn）を返す。"""
    ng, warn = [], []
    if not isinstance(pols, list) or not pols:
        return ["managed.policies が空です"], warn
    seen = {}
    for i, p in enumerate(pols):
        name = f"policies[{i}]"
        if not isinstance(p, dict):
            ng.append(f"{name} が辞書ではありません")
            continue
        if "cli" in p and "code" in p:
            ng.append(f"{name} に cli: と code: が両方あります（起動に失敗します）")
        m = p.get("match")
        last = i == len(pols) - 1
        if last:
            if m != {}:
                ng.append("最後のポリシーが全員向け（match: {}）ではありません")
        else:
            gs = (m or {}).get("groups") if isinstance(m, dict) else None
            if m == {}:
                ng.append(f"{name} が全員向け（match: {{}}）です。全員向けは最後の1つだけにします")
            elif isinstance(m, dict) and set(m) == {"groups"} and (not isinstance(gs, list) or not gs):
                ng.append(f"{name} の groups が空です")
            for g in gs or []:
                if not isinstance(g, str) or not GROUP_RE.match(g):
                    ng.append(f"{name} のグループ名 {g!r} が正しくありません")
                elif g in seen:
                    warn.append(f"{g} は policies[{seen[g]}] に先に一致するので、policies[{i}] は {g} には使われません")
                else:
                    seen[g] = i
                if known_groups is not None and isinstance(g, str) and g not in known_groups:
                    warn.append(f"{g} は Cognito にないグループです")
        c = p.get(model_key(p)) or {}
        ms = c.get("availableModels")
        if not isinstance(ms, list) or not ms:
            ng.append(f"{name} の availableModels が空です（1つ以上選びます）")
        else:
            for mid in ms:
                if mid not in model_ids:
                    ng.append(f"{name} の {mid} が models: の一覧にありません")
        if c.get("enforceAvailableModels") is not True:
            ng.append(f"{name} の enforceAvailableModels が true ではありません")
    return ng, warn


def template_state():
    text, doc = read_template()
    pols = (doc.get("managed") or {}).get("policies") or []
    cat = catalog(doc)
    ids = [m["id"] for m in cat]
    out = []
    for i, p in enumerate(pols):
        m = p.get("match") if isinstance(p, dict) else None
        c = (p.get(model_key(p)) or {}) if isinstance(p, dict) else {}
        out.append({"src": i, "all": m == {}, "groups": list((m or {}).get("groups") or []) if isinstance(m, dict) else [],
                    "otherMatch": sorted(k for k in (m or {}) if k != "groups") if isinstance(m, dict) else [],
                    "models": list(c.get("availableModels") or []), "desktop": isinstance(p, dict) and "desktop" in p})
    ng, warn = validate_policies(pols, ids)
    st = load_state()
    dep = st.get("deployed_policies")
    return {"etag": hashlib.sha256(text.encode()).hexdigest(), "models": cat, "policies": out,
            "ng": ng, "warn": warn, "adminGroups": ((doc.get("admin") or {}).get("admin_groups") or []),
            "deployed": dep, "deployedAt": st.get("deployed_at"),
            "deployedGroups": sorted({g for p in dep or [] for g in policy_groups(p)}),
            "pending": st.get("deployed_policies") != pols}


def build_policies(doc, edits):
    """画面からの編集（src, groups, models）を元のポリシーに当てた新しい一覧を作る。"""
    orig = (doc.get("managed") or {}).get("policies") or []
    if not isinstance(edits, list) or not edits:
        raise Fail("policies が空です")
    used = set()
    new = []
    for i, e in enumerate(edits):
        if not isinstance(e, dict):
            raise Fail("policies の形式が正しくありません")
        src = e.get("src")
        models = e.get("models")
        if not isinstance(models, list) or not all(isinstance(x, str) for x in models):
            raise Fail("models の形式が正しくありません")
        if src is not None:
            if not isinstance(src, int) or not 0 <= src < len(orig) or src in used:
                raise Fail("元のポリシーの番号が正しくありません。画面を読み込み直してください", 409)
            used.add(src)
            p = copy.deepcopy(orig[src])
        else:
            p = {"match": {"groups": []}, "code": {"availableModels": [], "enforceAvailableModels": True}}
        is_all = isinstance(p.get("match"), dict) and p["match"] == {}
        if i == len(edits) - 1:
            if not is_all or src != len(orig) - 1:
                raise Fail("最後は元の全員向けポリシー（match: {}）にします")
        else:
            if is_all:
                raise Fail("全員向けポリシーは最後から動かせません")
            groups = e.get("groups")
            if not isinstance(groups, list) or not groups or not all(isinstance(g, str) and GROUP_RE.match(g) for g in groups):
                raise Fail(f"{i + 1}番目のポリシーのグループ名が空か、正しくありません")
            if len(set(groups)) != len(groups):
                raise Fail(f"{i + 1}番目のポリシーで同じグループが重複しています")
            if not isinstance(p.get("match"), dict):
                p["match"] = {}
            p["match"]["groups"] = groups
        k = model_key(p)
        p.setdefault(k, {})
        p[k]["availableModels"] = models
        p[k].setdefault("enforceAvailableModels", True)
        new.append(p)
    return new


def write_policies(etag, edits, reason):
    with LOCK:
        # 反映中に書き換えると、検査した内容と deploy.sh が使う内容がずれるため止める
        if JOB.busy():
            raise Fail("反映（deploy.sh）の実行中は、モデル設定を保存できません。反映が終わってから保存してください", 409)
        text, doc = read_template()
        if hashlib.sha256(text.encode()).hexdigest() != etag:
            raise Fail("gateway.yaml.template がほかで変更されています。画面を読み込み直してください", 409)
        new = build_policies(doc, edits)
        ids = [m["id"] for m in catalog(doc)]
        ng, warn = validate_policies(new, ids)
        if ng:
            raise Fail("保存できません: " + " / ".join(ng))
        start, end, ind = policies_span(text)
        lines = text.split("\n")
        new_text = "\n".join(lines[:start + 1]) + "\n" + dump_policies(new, ind) + "\n".join(lines[end:])
        # 書き換えたのが policies だけであることを確かめてから保存する
        try:
            nd = parse_template_text(new_text)
        except yaml.YAMLError as e:
            raise Fail(f"書き換え後の YAML が読めないため中止しました: {e}", 500)
        a, b = copy.deepcopy(doc), copy.deepcopy(nd)
        got = (b.get("managed") or {}).pop("policies", None)
        (a.get("managed") or {}).pop("policies", None)
        if got != new or a != b:
            raise Fail("書き換え後の内容が想定と違うため中止しました（policies 以外が変わる）", 500)
        bdir = DATA / "backups"
        bdir.mkdir(parents=True, exist_ok=True)
        stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        shutil.copy2(TEMPLATE, bdir / f"gateway.yaml.template.{stamp}")
        fd, tmp = tempfile.mkstemp(dir=str(TEMPLATE.parent), prefix=".gateway.yaml.template.")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(new_text)
        os.chmod(tmp, os.stat(TEMPLATE).st_mode & 0o777)
        os.replace(tmp, TEMPLATE)
        audit("policies.save", "gateway.yaml.template", True,
              {"reason": reason, "backup": f"gateway.yaml.template.{stamp}",
               "policies": [{"groups": (p.get("match") or {}).get("groups", "全員"),
                             "models": (p.get(model_key(p)) or {}).get("availableModels")} for p in new]})
        return warn


# ---------------------------------------------------------------- 反映（deploy.sh）
STATE_FILE = DATA / "state.json"


def load_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}


def save_state(st):
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(st, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, STATE_FILE)


APPLY_LOCK = DATA / "apply.lock"  # 反映中は、この管理画面か deploy.sh を包む bash がこのファイルの flock を持つ
APPLY_RUN = DATA / "apply.json"   # 実行中・直近の反映の記録（管理画面を再起動しても引き継ぐ）
APPLY_RC = DATA / "apply.rc"      # deploy.sh の終了コード


def now_iso():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def template_etag():
    text, _ = read_template()
    return hashlib.sha256(text.encode()).hexdigest()


def lock_apply():
    """反映のロックを取る。ほかのプロセス（前の管理画面が始めた deploy.sh など）が持っていれば None。"""
    DATA.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(APPLY_LOCK), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except OSError:
        os.close(fd)
        return None


def read_run():
    try:
        return json.loads(APPLY_RUN.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return None


def write_run(run):
    tmp = APPLY_RUN.with_suffix(".tmp")
    tmp.write_text(json.dumps(run, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, APPLY_RUN)


def run_log(run, s):
    with open(run["logfile"], "a", encoding="utf-8") as f:
        f.write(s.rstrip("\n") + "\n")


def deploy_target():
    """deploy.sh が実際に使う値（GATEWAY_DIR の .env と今の AWS 認証情報）と、画面の接続先との食い違い。"""
    env = read_env_file(GATEWAY_DIR / ".env")
    m = re.fullmatch(r"https://cognito-idp\.([a-z0-9-]+)\.amazonaws\.com/([\w-]+)", env.get("OIDC_ISSUER", "").rstrip("/"))
    try:
        account = str(aws("sts", "get-caller-identity").get("Account") or "")
    except Fail:
        account = ""
    t = {"dir": str(GATEWAY_DIR), "account": account, "hostname": env.get("GATEWAY_HOSTNAME") or "",
         "pool": m.group(2) if m else "", "region": m.group(1) if m else "",
         "bedrockRegion": env.get("BEDROCK_REGION") or ""}
    problems = []
    gw_host = urllib.parse.urlsplit(GW).netloc
    if t["hostname"] != gw_host:
        problems.append(f"画面の接続先 {gw_host} と、.env の GATEWAY_HOSTNAME（{t['hostname'] or 'なし'}）が違います")
    if t["pool"] != POOL_ID:
        problems.append(f"画面のユーザープール {POOL_ID} と、.env の OIDC_ISSUER のプール（{t['pool'] or '読めません'}）が違います")
    if t["region"] != REGION:
        problems.append(f"画面のリージョン {REGION} と、.env の OIDC_ISSUER のリージョン（{t['region'] or '読めません'}）が違います")
    if not account:
        problems.append("AWS アカウントを確かめられません（aws sso login と AWS_PROFILE を確認）")
    elif ACCOUNT and account != ACCOUNT:
        problems.append(f"管理画面を起動したときの AWS アカウント {ACCOUNT} と、今のアカウント {account} が違います")
    t["problems"] = problems
    return t


TARGET_KEYS = ("dir", "account", "hostname", "pool", "region")


def finish_run(run):
    """deploy.sh の終了コードとテンプレートを確かめ、反映の結果を記録する。"""
    ok = False
    try:
        rc = int(APPLY_RC.read_text(encoding="utf-8").strip())
    except (FileNotFoundError, ValueError):
        rc = None
    if run.get("phase") != "deploy":
        run_log(run, "NG: 検査の途中で管理画面が止まりました。deploy.sh は実行していません。もう一度反映してください")
    elif rc is None:
        run_log(run, "NG: deploy.sh の終了コードが分かりません（途中で止められた可能性があります）。"
                     "ログと AWS の状態を確かめ、もう一度反映してください")
    elif rc != 0:
        run_log(run, f"NG: deploy.sh が終了コード {rc} で止まりました。ログを確認して直し、もう一度反映してください")
    else:
        try:
            cur = template_etag()
        except Fail:
            cur = None
        if cur != run["etag"]:
            run_log(run, "NG: 反映の途中で gateway.yaml.template が書き換えられたため、どちらの内容が反映されたか分かりません。"
                         "内容を確かめ、もう一度反映してください")
        else:
            st = load_state()
            st["deployed_policies"] = run["policies"]
            st["deployed_at"] = now_iso()
            save_state(st)
            run_log(run, "OK: 反映が終わりました。利用者には次のトークン更新（最大1時間）で届きます")
            ok = True
    run["result"] = "ok" if ok else "ng"
    run["finished"] = now_iso()
    write_run(run)
    audit("apply", "deploy.sh", ok, {"log": run["logfile"], "rc": rc, "target": run.get("target")})


class Job:
    """反映の実行状態。出力はログファイルに直接書き、画面はそれを読む
    （管理画面を止めても deploy.sh が出力先を失って止まらないようにするため）。
    実行の記録は apply.json に残すので、管理画面を再起動しても、続いている反映とその結果が分かる。"""

    def __init__(self):
        self.lock = threading.Lock()
        self.state = "idle"  # idle / running / ok / ng
        self.started = None
        self.finished = None
        self.logfile = None
        self.fd = None  # この管理画面が反映を実行している間だけ、ロックのファイル記述子を持つ

    def log(self, s):
        with open(self.logfile, "a", encoding="utf-8") as f:
            f.write(s.rstrip("\n") + "\n")

    def sync(self):
        """自分が実行していないときは、記録とロックから状態を作る（self.lock の中で呼ぶ）。"""
        if self.fd is not None:
            return
        run = read_run()
        if not run:
            return
        self.started, self.finished = run.get("started"), run.get("finished")
        self.logfile = Path(run["logfile"]) if run.get("logfile") else None
        if run.get("result"):
            self.state = run["result"]
            return
        fd = lock_apply()
        if fd is None:
            self.state = "running"  # 前の管理画面が始めた deploy.sh が続いている
            return
        try:
            finish_run(run)  # 途中で止まった管理画面の反映。終了コードを確かめて記録する
        finally:
            os.close(fd)
        self.state, self.finished = run["result"], run["finished"]

    def busy(self):
        with self.lock:
            self.sync()
            return self.state == "running"

    def snapshot(self, since):
        with self.lock:
            self.sync()
            st = {"state": self.state, "started": self.started, "finished": self.finished,
                  "logfile": str(self.logfile) if self.logfile else None}
        lines = []
        if self.logfile and self.logfile.exists():
            lines = self.logfile.read_text(encoding="utf-8", errors="replace").splitlines()
        st["lines"] = lines[since:]
        st["next"] = len(lines)
        return st


JOB = Job()


def run_step(title, cmd, env=None):
    JOB.log(f"$ {title}")
    with open(JOB.logfile, "a", encoding="utf-8") as out:
        p = subprocess.Popen(cmd, cwd=str(GATEWAY_DIR), env=env, stdout=out, stderr=subprocess.STDOUT,
                             stdin=subprocess.DEVNULL, start_new_session=True)
        return p.wait()


def apply_worker(run):
    try:
        with tempfile.TemporaryDirectory() as td:
            out = os.path.join(td, "gw-check.yaml")
            env = dict(os.environ, OUT=out)
            # 手順2-10と同じ方法で gateway.yaml を組み立てて検査する
            rc = run_step("stamp-config.sh（.env の値で gateway.yaml を組み立てる）",
                          ["bash", "-c", 'set -a; . ./.env; set +a; PUBLIC_URL="https://${GATEWAY_HOSTNAME}" '
                                         'AWS_REGION="${BEDROCK_REGION}" ./scripts/stamp-config.sh'], env)
            if rc != 0:
                JOB.log(f"NG: stamp-config.sh が終了コード {rc} で止まりました。デプロイしていません")
                return
            d = yaml.safe_load(Path(out).read_text(encoding="utf-8"))
            pols = (d.get("managed") or {}).get("policies") or []
            ids = [m.get("id") for m in d.get("models") or []]
            ng, warn = validate_policies(pols, ids)
            for w in warn:
                JOB.log(f"注意: {w}")
            if ng:
                for x in ng:
                    JOB.log(f"NG: {x}")
                JOB.log("NG: 検査に通らないためデプロイしていません")
                return
            if pols != run["policies"] or template_etag() != run["etag"]:
                JOB.log("NG: 確認した後で gateway.yaml.template が変わりました。画面を読み込み直し、もう一度反映してください")
                return
            JOB.log("OK: 組み立てた gateway.yaml の policies を検査しました（確認画面の内容と同じです）")
        run["phase"] = "deploy"
        write_run(run)
        try:
            APPLY_RC.unlink()
        except FileNotFoundError:
            pass
        # ロックは deploy.sh を包む bash に渡す。管理画面が止まっても、deploy.sh が終わるまで二重に反映させない。
        # deploy.sh 自身には渡さない（残り続ける子プロセスがロックを持ち続けないように）
        fd = JOB.fd
        JOB.log("$ ./scripts/deploy.sh")
        with open(JOB.logfile, "a", encoding="utf-8") as outf:
            p = subprocess.Popen(["bash", "-c", f'./scripts/deploy.sh {fd}>&-; rc=$?; echo "$rc" > "$APPLY_RC"; exit "$rc"'],
                                 cwd=str(GATEWAY_DIR), env=dict(os.environ, APPLY_RC=str(APPLY_RC)),
                                 stdout=outf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                 start_new_session=True, pass_fds=(fd,))
            p.wait()
    except Exception as e:  # noqa: BLE001
        JOB.log(f"NG: 予期しないエラー: {e}")
    finally:
        with JOB.lock:
            try:
                if run.get("phase") == "deploy":
                    finish_run(run)
                else:
                    run["result"], run["finished"] = "ng", now_iso()
                    write_run(run)
                    audit("apply", "deploy.sh", False, {"log": run["logfile"], "phase": "check"})
            finally:
                JOB.state = run.get("result") or "ng"
                JOB.finished = run.get("finished") or now_iso()
                os.close(JOB.fd)
                JOB.fd = None


def start_apply(b):
    """確認画面で見た内容（テンプレートの etag と反映先）のまま反映する。違っていれば始めない。"""
    etag, seen = b.get("etag"), b.get("target")
    if not isinstance(seen, dict):
        seen = {}
    if not (GATEWAY_DIR / "scripts" / "deploy.sh").exists():
        raise Fail(f"{GATEWAY_DIR}/scripts/deploy.sh がありません", 500)
    with LOCK:
        text, doc = read_template()
        if not isinstance(etag, str) or hashlib.sha256(text.encode()).hexdigest() != etag:
            raise Fail("確認画面を開いた後で、保存済みのモデル設定が変わりました。画面を読み込み直し、内容を確かめてから反映してください", 409)
        pols = (doc.get("managed") or {}).get("policies") or []
        ng, _ = validate_policies(pols, [m["id"] for m in catalog(doc)])
        if ng:
            raise Fail("テンプレートの policies に問題があるため反映できません: " + " / ".join(ng))
        t = deploy_target()
        if t["problems"]:
            raise Fail("反映先が画面の接続先と一致しないため、反映しません: " + " / ".join(t["problems"]), 409)
        if any(seen.get(k) != t[k] for k in TARGET_KEYS):
            raise Fail("確認画面を開いた後で反映先が変わりました。画面を読み込み直し、反映先を確かめてください", 409)
        with JOB.lock:
            JOB.sync()
            if JOB.state == "running":
                raise Fail("反映（deploy.sh）を実行中です。終わるまで待ってください", 409)
            fd = lock_apply()
            if fd is None:
                raise Fail("別の管理画面から反映（deploy.sh）を実行中です。終わるまで待ってください", 409)
            (DATA / "logs").mkdir(parents=True, exist_ok=True)
            logfile = DATA / "logs" / f"deploy-{dt.datetime.now().strftime('%Y%m%d-%H%M%S')}.log"
            run = {"started": now_iso(), "finished": None, "result": None, "phase": "check", "logfile": str(logfile),
                   "etag": etag, "policies": pols, "target": {k: t[k] for k in TARGET_KEYS}}
            write_run(run)
            JOB.fd, JOB.state, JOB.started, JOB.finished, JOB.logfile = fd, "running", run["started"], None, logfile
    JOB.log(f"反映先: {t['dir']}（AWS アカウント {t['account']}、{t['hostname']}、ユーザープール {t['pool']}、リージョン {t['region']}）")
    audit("apply.start", "deploy.sh", True, {"target": run["target"], "etag": etag})
    threading.Thread(target=apply_worker, args=(run,), daemon=True).start()


# ---------------------------------------------------------------- API の処理
def body_str(b, k, required=True):
    v = b.get(k)
    if v is None and not required:
        return None
    if not isinstance(v, str) or not v.strip():
        raise Fail(f"{k} を入力してください")
    return v.strip()


def api_overview():
    users, groups = users_with_groups()
    subs = [u["sub"] for u in users if u["sub"]]
    eff = effective_for(subs) if subs else []
    by = {}
    for r in eff:
        uid = (r.get("scope") or {}).get("user_id")
        by.setdefault(uid, {})[r.get("period")] = {
            "spend": r.get("period_to_date_spend"), "limit": r.get("amount"),
            "source": r.get("source"), "limitId": r.get("spend_limit_id")}
    for u in users:
        u["usage"] = by.get(u["sub"], {})
    users.sort(key=lambda u: (u["email"] or u["username"]).lower())
    return {"users": users, "groups": groups, "tags": list_tags()}


def group_usage():
    """グループ（部署タグを含む）ごとの今日・今週・今月の利用額（セント）。"""
    usage = {}
    for per, (s, e) in period_starts().items():
        rows, _ = cost_report(s, e, "rbac_group_id")
        for r in rows:
            gid = (r.get("group") or {}).get("rbac_group_id") or ""
            usage.setdefault(gid, {})[per] = usage.get(gid, {}).get(per, 0) + float(r["cost"]["amount"])
    return usage


def api_dashboard():
    """ホーム（ダッシュボード）の数字をまとめて返す。今日・今週・今月の合計は、日ごとの利用額から出す。"""
    users, groups = users_with_groups()
    tags = list_tags()
    subs = [u["sub"] for u in users if u["sub"]]
    eff = effective_for(subs) if subs else []
    by_sub = {u["sub"]: u for u in users if u["sub"]}
    # 日ごとの利用額: 今月1日と30日前の早いほうから今日まで（最大31日）。今日・今週・今月の合計もここから出す
    ps = period_starts()
    today = dt.date.fromisoformat(ps["daily"][0][:10])
    first = min(today.replace(day=1), today - dt.timedelta(days=29))
    rows, refreshed = cost_report(f"{first}T00:00:00Z", ps["daily"][1], bucket="1d")
    per_day = {}
    for r in rows:
        d = (r.get("starting_at") or "")[:10]
        per_day[d] = per_day.get(d, 0) + float(r["cost"]["amount"])
    days = [first + dt.timedelta(days=i) for i in range((today - first).days + 1)]
    daily = [{"date": str(d), "cents": per_day.get(str(d), 0)} for d in days]
    totals = {per: sum(x["cents"] for x in daily if ps[per][0][:10] <= x["date"] < ps[per][1][:10]) for per in PERIODS}
    # 今月の利用者ごと（削除済みの人も含む）
    month_rows, _ = cost_report(ps["monthly"][0], ps["monthly"][1], "actor")
    top = []
    for r in month_rows:
        a = (r.get("group") or {}).get("actor") or {}
        c = float(r["cost"]["amount"])
        if c > 0:
            top.append({"email": a.get("email_address") or a.get("user_id"), "name": a.get("name"), "cents": c,
                        "deleted": bool(a.get("deleted"))})
    top.sort(key=lambda x: -x["cents"])
    # 上限の 80% 以上を使っている人
    near = []
    for r in eff:
        u = by_sub.get((r.get("scope") or {}).get("user_id"))
        amt, spend = r.get("amount"), float(r.get("period_to_date_spend") or 0)
        if u and amt not in (None, "") and float(amt) > 0 and spend / float(amt) >= 0.8:
            near.append({"email": u["email"] or u["username"], "sub": u["sub"], "period": r.get("period"), "spend": spend,
                         "limit": amt, "pct": round(spend * 100 / float(amt)), "source": r.get("source")})
    near.sort(key=lambda x: -x["pct"])
    usage = group_usage()
    for g in groups:
        g["members"] = sum(1 for u in users if g["name"] in u["groups"])
        g["usage"] = usage.get(g["name"], {})
    for t in tags:
        t["usage"] = usage.get(t["name"], {})
        t["members"] = sum(1 for u in users if t["name"] in u["tags"])
    org = {l.get("period"): l.get("amount") for l in all_limits() if (l.get("scope") or {}).get("type") == "organization"}
    return {
        "totals": totals, "daily": daily, "refreshed": refreshed, "orgLimits": org,
        "users": {"total": len(users), "enabled": sum(1 for u in users if u["enabled"] and u["status"] != "FORCE_CHANGE_PASSWORD"),
                  "invited": sum(1 for u in users if u["enabled"] and u["status"] == "FORCE_CHANGE_PASSWORD"),
                  "disabled": sum(1 for u in users if not u["enabled"]),
                  "noGroup": sum(1 for u in users if not u["groups"]),
                  "activeMonth": len(top)},
        "topUsers": top[:8], "nearLimit": near,
        "groups": groups, "ungrouped": usage.get("", {}), "tags": tags,
    }


def api_groups():
    users, groups = users_with_groups()
    for g in groups:
        g["members"] = sum(1 for u in users if g["name"] in u["groups"])
    usage = group_usage()
    for g in groups:
        g["usage"] = usage.get(g["name"], {})
    return {"groups": groups, "ungrouped": usage.get("", {})}


def api_tags():
    users, _ = users_with_groups()
    tags = list_tags()
    usage = group_usage()
    names = {t["name"] for t in tags}
    for t in tags:
        mem = [u for u in users if t["name"] in u["tags"]]
        t["members"] = len(mem)
        # 直属 = その部署にいて、すぐ下のどの部署にもいない人（下の部署の人は上の部署すべてに入っている）
        kids = {c["name"] for c in tags if c["parent"] == t["name"]}
        t["direct"] = sum(1 for u in mem if not kids & set(u["tags"]))
        t["children"] = sorted(kids)
        t["usage"] = usage.get(t["name"], {})
    untagged = sum(1 for u in users if not names & set(u["tags"]))
    return {"tags": tags, "untagged": untagged, "users": len(users)}


def check_tag_id(tid):
    if not isinstance(tid, str) or not TAG_ID_RE.match(tid):
        raise Fail("ID は英小文字・数字・- の41文字以内で、英小文字か数字で始めます（例: sales, sales-1）")
    return TAG_PREFIX + tid


def check_label(b):
    label = body_str(b, "label")
    if len(label) > 60:
        raise Fail("表示名は60文字以内にします")
    return label


def check_budget(v):
    if v is None or v == "":
        return None
    if not isinstance(v, str) or not re.fullmatch(r"\d{1,12}", v):
        raise Fail("目安額はセント単位の整数で指定します")
    return v


def api_create_tag(b):
    name = check_tag_id(b.get("id"))
    label = check_label(b)
    budget = check_budget(b.get("budget"))
    with LOCK:
        tags = list_tags()
        if name in {g["name"] for g in list_groups(include_tags=True)}:
            raise Fail(f"ID {name[len(TAG_PREFIX):]} はすでに使われています")
        if name in tag_archive():
            raise Fail(f"ID {name[len(TAG_PREFIX):]} は削除した部署で使っていたため使えません（過去の利用額の集計が混ざるため）。別の ID にしてください")
        if label in {t["label"] for t in tags}:
            raise Fail(f"表示名「{label}」はすでにあります")
        parent = b.get("parent") or None
        if parent is not None and parent not in {t["name"] for t in tags}:
            raise Fail("上の部署が見つかりません。画面を再読み込みしてください")
        t = {"name": name, "label": label, "parent": parent, "budget": budget}
        cognito("create-group", "--group-name", name, "--description", tag_desc(t))
        audit("tag.create", name, True, {"label": label, "parent": parent})
    return {"ok": True, "tag": t}


def api_update_tag(name, b):
    if not is_tag(name):
        raise Fail("部署の指定が正しくありません")
    with LOCK:
        tags = {t["name"]: t for t in list_tags()}
        if name not in tags:
            raise Fail(f"部署 {name} がありません", 404)
        t = dict(tags[name])
        if "label" in b:
            label = check_label(b)
            if any(x["label"] == label and x["name"] != name for x in tags.values()):
                raise Fail(f"表示名「{label}」はすでにあります")
            t["label"] = label
        if "budget" in b:
            t["budget"] = check_budget(b.get("budget"))
        cognito("update-group", "--group-name", name, "--description", tag_desc(t))
        audit("tag.update", name, True, {"label": t["label"], "budget": t["budget"]})
    return {"ok": True, "tag": t}


def api_delete_tag(name):
    if not is_tag(name):
        raise Fail("部署の指定が正しくありません")
    warn = []
    with LOCK:
        tags = list_tags()
        t = next((x for x in tags if x["name"] == name), None)
        if not t:
            raise Fail(f"部署 {name} がありません", 404)
        kids = [x["label"] for x in tags if x["parent"] == name]
        if kids:
            raise Fail(f"{t['label']} の下に部署（{', '.join(kids)}）があります。先に下の部署を削除してください")
        members = cognito("list-users-in-group", "--group-name", name).get("Users", [])
        if members:
            raise Fail(f"{t['label']} には {len(members)} 人が所属しています。先にユーザーの所属を変更してください")
        # 過去の利用額を部署ごとに集計するとき、削除した部署がどの部署の下にあったか分かるように残す
        st = load_state()
        st.setdefault("tag_archive", {})[name] = {"label": t["label"], "parent": t["parent"], "deleted": now_iso()}
        save_state(st)
        cognito("delete-group", "--group-name", name)
        audit("tag.delete", name, True, {"label": t["label"], "parent": t["parent"]})
        try:
            for l in all_limits():
                if (l.get("scope") or {}).get("rbac_group_id") == name:
                    gw("DELETE", f"/v1/organizations/spend_limits/{l['id']}")
                    audit("limit.delete", l["id"], True, {"reason": "tag deleted", "tag": name})
        except Fail as e:
            warn.append(f"部署は削除しましたが、上限の削除に失敗しました。上限の画面で消してください（{e}）")
    return {"ok": True, "warn": warn}


def user_group_names(username):
    return [g["GroupName"] for g in cognito("admin-list-groups-for-user", "--username", username).get("Groups", [])]


def change_groups(username, email, want, cur, kind):
    """cur（今のグループ）を want にする。先に足りないものをすべて追加し、成功してから外す。
    追加に失敗したら、追加した分を戻して元の所属のまま止める。失敗の説明をリストで返す。"""
    add = [g for g in want if g not in cur]
    remove = [g for g in cur if g not in want]
    added = []
    for g in add:
        try:
            cognito("admin-add-user-to-group", "--username", username, "--group-name", g)
            audit(f"user.{kind}.add", email, True, g)
            added.append(g)
        except Fail as e:
            audit(f"user.{kind}.add", email, False, f"{g}: {e}")
            errs = [f"{g} への追加に失敗しました（{e}）"]
            for x in reversed(added):
                try:
                    cognito("admin-remove-user-from-group", "--username", username, "--group-name", x)
                    audit(f"user.{kind}.rollback", email, True, x)
                except Fail as e2:
                    audit(f"user.{kind}.rollback", email, False, f"{x}: {e2}")
                    errs.append(f"追加した {x} を元に戻せませんでした（{e2}）")
            return errs
    errs = []
    for g in remove:
        try:
            cognito("admin-remove-user-from-group", "--username", username, "--group-name", g)
            audit(f"user.{kind}.remove", email, True, g)
        except Fail as e:
            audit(f"user.{kind}.remove", email, False, f"{g}: {e}")
            errs.append(f"{g} から外せませんでした（{e}）")
    return errs


def verify_groups(username, want, pick):
    """変更後の実際の所属を読み直し、want と同じか確かめる。違えば説明を返す。"""
    try:
        now = [g for g in user_group_names(username) if pick(g)]
    except Fail as e:
        return f"変更後の所属を確かめられませんでした（{e}）"
    if sorted(now) == sorted(want):
        return None
    return "今の所属: " + (", ".join(sorted(now)) or "なし")


def set_user_tag(username, email, tag, tags, cur_groups):
    """所属を tag（None なら所属なし）にする。上の部署すべてにも入れる。失敗はリストで返す。"""
    want = tag_chain(tag, tags) if tag else []
    cur = [g for g in cur_groups if is_tag(g)]
    errs = change_groups(username, email, want, cur, "tag")
    bad = verify_groups(username, want, is_tag)
    if bad:
        errs.append(bad)
    return errs


def check_tag_arg(v):
    if v in (None, ""):
        return None
    if not is_tag(v):
        raise Fail("所属の指定が正しくありません")
    return v


def api_set_user_tag(username, b):
    tag = check_tag_arg(b.get("tag"))
    with LOCK:
        u = find_user(username)
        tags = list_tags()
        if tag:
            tag_chain(tag, tags)  # ない部署なら、何も変える前に止める
        errs = set_user_tag(u["username"], u["email"], tag, tags, user_group_names(u["username"]))
        if errs:
            raise Fail("所属の変更に失敗しました: " + " / ".join(errs), 502)
    return {"ok": True}


def api_create_user(b):
    email = body_str(b, "email").lower()
    if not EMAIL_RE.match(email):
        raise Fail("メールアドレスの形式が正しくありません")
    groups = b.get("groups") or []
    if not isinstance(groups, list) or not all(isinstance(g, str) and GROUP_RE.match(g) and not is_tag(g) for g in groups):
        raise Fail("グループの指定が正しくありません")
    tag = check_tag_arg(b.get("tag"))
    warn = []
    if ALLOWED_DOMAINS and email.split("@", 1)[1] not in ALLOWED_DOMAINS:
        raise Fail(f"{email.split('@', 1)[1]} は .env の ALLOWED_EMAIL_DOMAINS（{', '.join(ALLOWED_DOMAINS)}）にないため、登録してもログインできません")
    with LOCK:
        known = {g["name"] for g in list_groups()}
        bad = [g for g in groups if g not in known]
        if bad:
            raise Fail(f"Cognito にないグループです: {', '.join(bad)}")
        tags = list_tags()
        if tag:
            tag_chain(tag, tags)
        try:
            cognito("admin-create-user", "--username", email,
                    "--user-attributes", f"Name=email,Value={email}", "Name=email_verified,Value=true",
                    "--desired-delivery-mediums", "EMAIL")
        except Fail as e:
            audit("user.create", email, False, str(e))
            raise
        audit("user.create", email, True)
        for g in groups:
            try:
                cognito("admin-add-user-to-group", "--username", email, "--group-name", g)
                audit("user.group.add", email, True, g)
            except Fail as e:
                audit("user.group.add", email, False, f"{g}: {e}")
                warn.append(f"ユーザーは作成しましたが、{g} への追加に失敗しました。グループ変更でやり直してください（{e}）")
        if tag:
            for e in set_user_tag(email, email, tag, tags, []):
                warn.append(f"ユーザーは作成しましたが、所属の設定に失敗しました。「変更」でやり直してください（{e}）")
    if not groups:
        warn.append("グループなしで作成しました。既定のモデルと全社の上限になります")
    return {"ok": True, "warn": warn}


def api_set_groups(username, b):
    groups = b.get("groups")
    if not isinstance(groups, list) or not all(isinstance(g, str) and GROUP_RE.match(g) and not is_tag(g) for g in groups):
        raise Fail("グループの指定が正しくありません")
    with LOCK:
        u = find_user(username)
        known = {g["name"] for g in list_groups()}
        bad = [g for g in groups if g not in known]
        if bad:
            raise Fail(f"Cognito にないグループです: {', '.join(bad)}")
        cur_all = user_group_names(u["username"])
        cur = [g for g in cur_all if not is_tag(g)]  # 部署タグは所属の変更で扱う
        tag = check_tag_arg(b.get("tag")) if "tag" in b else None
        tags = list_tags()
        if tag:
            tag_chain(tag, tags)  # ない部署なら、何も変える前に止める
        errs = change_groups(u["username"], u["email"], groups, cur, "group")
        bad = verify_groups(u["username"], groups, lambda g: not is_tag(g))
        if bad:
            errs.append(bad)
        if errs:
            raise Fail("グループの変更に失敗しました。所属（部署）は変えていません: " + " / ".join(errs), 502)
        if "tag" in b:
            errs = set_user_tag(u["username"], u["email"], tag, tags, cur_all)
            if errs:
                raise Fail("グループは変更しましたが、所属（部署）の変更に失敗しました: " + " / ".join(errs), 502)
    return {"ok": True}


def api_user_enable(username, enable):
    with LOCK:
        u = find_user(username)
        if enable:
            cognito("admin-enable-user", "--username", u["username"])
            audit("user.enable", u["email"], True)
            return {"ok": True}
        cognito("admin-disable-user", "--username", u["username"])
        audit("user.disable", u["email"], True)
        try:
            cognito("admin-user-global-sign-out", "--username", u["username"])
            audit("user.signout", u["email"], True)
        except Fail as e:
            audit("user.signout", u["email"], False, str(e))
            return {"ok": True, "warn": [f"無効化しましたが、サインアウトに失敗しました（{e}）"]}
    return {"ok": True}


def api_delete_user(username):
    warn = []
    with LOCK:
        u = find_user(username)
        try:
            cognito("admin-user-global-sign-out", "--username", u["username"])
        except Fail as e:
            warn.append(f"サインアウトに失敗しました（{e}）")
        try:
            cognito("admin-delete-user", "--username", u["username"])
        except Fail as e:
            audit("user.delete", u["email"], False, str(e))
            raise
        audit("user.delete", u["email"], True, {"sub": u["sub"]})
        if u["sub"]:
            try:
                for l in all_limits():
                    if (l.get("scope") or {}).get("user_id") == u["sub"]:
                        gw("DELETE", f"/v1/organizations/spend_limits/{l['id']}")
                        audit("limit.delete", l["id"], True, {"reason": "user deleted", "user": u["email"]})
            except Fail as e:
                warn.append(f"ユーザーは削除しましたが、個人の上限の削除に失敗しました。上限の画面で消してください（{e}）")
    return {"ok": True, "warn": warn}


def api_create_group(b):
    name = body_str(b, "name")
    if not GROUP_RE.match(name):
        raise Fail("グループ名は英数字と . _ - の64文字以内で、英数字で始めます")
    if is_tag(name):
        raise Fail(f"{TAG_PREFIX} で始まる名前は部署用です。部署の画面で作ってください")
    desc = (b.get("description") or "").strip()
    if len(desc) > 2048:
        raise Fail("説明が長すぎます")
    models = b.get("models")
    warn = []
    with LOCK:
        if name in {g["name"] for g in list_groups(include_tags=True)}:
            raise Fail(f"{name} はすでにあります")
        if models:
            st = template_state()
            if st["ng"]:
                raise Fail("テンプレートの policies に問題があるため、モデル設定を追加できません: " + " / ".join(st["ng"]))
        args = ["create-group", "--group-name", name]
        if desc:
            args += ["--description", desc]
        cognito(*args)
        audit("group.create", name, True)
        if models and any(name in p["groups"] for p in st["policies"]):
            warn.append(f"{name} のモデル設定はテンプレートにすでにあるため、追加しませんでした。変えるときは「グループとモデル」の画面を使ってください")
        elif models:
            edits = [{"src": p["src"], "groups": p["groups"], "models": p["models"]} for p in st["policies"]]
            edits.insert(len(edits) - 1, {"src": None, "groups": [name], "models": models})
            try:
                warn += write_policies(st["etag"], edits, f"group {name} created")
                warn.append("モデル設定をテンプレートに追加しました。「反映（デプロイ）」を実行するまで、このグループの人は既定のモデルを使います")
            except Fail as e:
                warn.append(f"グループは作成しましたが、モデル設定の追加に失敗しました。「グループとモデル」の画面で追加してください（{e}）")
        else:
            warn.append("このグループ用のモデル設定がないため、既定のモデルを使います")
    return {"ok": True, "warn": warn}


def api_delete_group(name):
    if not GROUP_RE.match(name) or is_tag(name):
        raise Fail("グループ名が正しくありません")
    warn = []
    with LOCK:
        members = cognito("list-users-in-group", "--group-name", name).get("Users", [])
        if members:
            raise Fail(f"{name} には {len(members)} 人が所属しています。先にユーザーのグループを変更してください")
        st = template_state()
        refs = [i + 1 for i, p in enumerate(st["policies"]) if name in p["groups"]]
        if refs:
            raise Fail(f"{name} はモデル設定（{', '.join(map(str, refs))}番目のポリシー）で使われています。先に「グループとモデル」の画面で外して、反映（デプロイ）してください")
        if name in st["adminGroups"]:
            raise Fail(f"{name} は gateway.yaml.template の admin.admin_groups で使われているため削除できません")
        # 保存済みのテンプレートから外しても、反映するまでは稼働中のゲートウェイに古い設定が残る。
        # その間に削除して同じ名前で作り直すと、古いモデル設定が効いてしまうため止める
        if st["deployed"] is not None:
            live = [i + 1 for i, p in enumerate(st["deployed"]) if name in policy_groups(p)]
            if live:
                raise Fail(f"{name} は反映済みのモデル設定（{', '.join(map(str, live))}番目のポリシー）でまだ使われています。"
                           "「グループとモデル」の画面で外したあと「反映（デプロイ）」を実行してから削除してください")
        else:
            warn.append("この管理画面から反映した記録がないため、稼働中のゲートウェイの設定にこのグループが残っていないかは確かめていません")
        cognito("delete-group", "--group-name", name)
        audit("group.delete", name, True)
        try:
            for l in all_limits():
                if (l.get("scope") or {}).get("rbac_group_id") == name:
                    gw("DELETE", f"/v1/organizations/spend_limits/{l['id']}")
                    audit("limit.delete", l["id"], True, {"reason": "group deleted", "group": name})
        except Fail as e:
            warn.append(f"グループは削除しましたが、グループの上限の削除に失敗しました。上限の画面で消してください（{e}）")
    return {"ok": True, "warn": warn}


def api_save_policies(b):
    warn = write_policies(b.get("etag"), b.get("policies"), "edited")
    return {"ok": True, "warn": warn}


def api_limits():
    limits = all_limits()
    users = list_users()
    by_sub = {u["sub"]: u["email"] for u in users.values() if u["sub"]}
    for l in limits:
        uid = (l.get("scope") or {}).get("user_id")
        if uid:
            l["email"] = by_sub.get(uid)
    return {"limits": limits, "users": sorted(({"sub": u["sub"], "email": u["email"]} for u in users.values() if u["sub"]),
                                              key=lambda x: (x["email"] or "").lower()),
            "groups": [g["name"] for g in list_groups()],
            "tags": list_tags()}


def api_set_limit(b):
    scope = b.get("scope") or {}
    t = scope.get("type")
    if t == "organization":
        sc = {"type": "organization"}
    elif t == "rbac_group":
        g = scope.get("rbac_group_id")
        if not isinstance(g, str) or not GROUP_RE.match(g):
            raise Fail("グループを選んでください")
        sc = {"type": "rbac_group", "rbac_group_id": g}
    elif t == "user":
        s = scope.get("user_id")
        if not isinstance(s, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,64}", s):
            raise Fail("ユーザーを選んでください")
        sc = {"type": "user", "user_id": s}
    else:
        raise Fail("対象の種類が正しくありません")
    per = b.get("period")
    if per not in PERIODS:
        raise Fail("期間は daily / weekly / monthly から選びます")
    amt = b.get("amount")
    if amt is not None and (not isinstance(amt, str) or not re.fullmatch(r"\d{1,12}", amt)):
        raise Fail("金額はセント単位の整数で指定します")
    body = {"scope": sc, "period": per, "amount": amt}
    try:
        r = gw("POST", "/v1/organizations/spend_limits", body=body)
    except Fail as e:
        audit("limit.set", json.dumps(sc, ensure_ascii=False), False, {"period": per, "amount": amt, "error": str(e)})
        raise
    audit("limit.set", json.dumps(sc, ensure_ascii=False), True, {"period": per, "amount": amt, "id": r.get("id")})
    return {"ok": True, "limit": r}


def api_delete_limit(lid):
    if not LIMIT_ID_RE.match(lid):
        raise Fail("上限の ID が正しくありません")
    gw("DELETE", f"/v1/organizations/spend_limits/{lid}")
    audit("limit.delete", lid, True)
    return {"ok": True}


def api_report(q):
    by = q.get("by", ["actor"])[0]
    if by not in ("actor", "rbac_group_id"):
        raise Fail("by は actor か rbac_group_id です")
    try:
        s = dt.date.fromisoformat(q.get("start", [""])[0])
        e = dt.date.fromisoformat(q.get("end", [""])[0])
    except ValueError:
        raise Fail("期間は YYYY-MM-DD で指定します")
    if e <= s:
        raise Fail("終了日は開始日より後にします（終了日はその日を含みません）")
    if (e - s).days > 31:
        raise Fail("一度に集計できるのは31日までです")
    rows, refreshed = cost_report(f"{s}T00:00:00Z", f"{e}T00:00:00Z", by)
    out = []
    for r in rows:
        g = r.get("group") or {}
        a = g.get("actor") or {}
        out.append({"user": a.get("user_id"), "email": a.get("email_address"), "name": a.get("name"),
                    "group": g.get("rbac_group_id"), "cents": float(r["cost"]["amount"])})
    out.sort(key=lambda x: -x["cents"])
    tags = list_tags() if by == "rbac_group_id" else []
    archived = [{"name": k, "label": v.get("label") or k, "parent": v.get("parent"), "deleted": v.get("deleted")}
                for k, v in tag_archive().items()] if by == "rbac_group_id" else []
    return {"rows": out, "refreshed": refreshed, "tags": tags, "archivedTags": archived,
            "start": str(s), "end": str(e), "by": by}


def api_status():
    st = {"pool": POOL_ID, "gw": GW, "region": REGION, "gatewayDir": str(GATEWAY_DIR),
          "template": TEMPLATE.exists(), "adminSecret": ADMIN_SECRET_ID, "allowedDomains": ALLOWED_DOMAINS,
          "dataDir": str(DATA)}
    return st


# ---------------------------------------------------------------- HTTP サーバー
TOKEN = secrets.token_urlsafe(32)
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}


class Handler(BaseHTTPRequestHandler):
    server_version = "admin-console"
    sys_version = ""

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.command, self.path.split("?")[0]))

    def _hdrs(self, code, ctype, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        for k, v in (extra or {}).items():
            self.send_header(k, v)

    def send_json(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self._hdrs(code, "application/json; charset=utf-8", {"Content-Length": str(len(b))})
        self.end_headers()
        self.wfile.write(b)

    def send_text(self, code, text):
        b = text.encode()
        self._hdrs(code, "text/plain; charset=utf-8", {"Content-Length": str(len(b))})
        self.end_headers()
        self.wfile.write(b)

    def host_ok(self):
        return self.headers.get("Host") in (f"127.0.0.1:{PORT}", f"localhost:{PORT}")

    def authed(self):
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "acs" and hmac.compare_digest(v, TOKEN):
                return True
        return False

    def route(self, method):
        if not self.host_ok():
            return self.send_text(421, "Host が正しくありません")
        u = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(u.query)
        path = u.path
        if method == "GET" and path == "/" and "t" in q:
            if hmac.compare_digest(q["t"][0], TOKEN):
                self._hdrs(303, "text/plain", {"Location": "/",
                                               "Set-Cookie": f"acs={TOKEN}; HttpOnly; SameSite=Strict; Path=/"})
                self.end_headers()
                return
            return self.send_text(403, "URL のトークンが違います。起動時に表示された URL を開いてください")
        if not self.authed():
            return self.send_text(403, "起動時に表示された URL（?t= 付き）を開いてください")
        if method == "GET" and not path.startswith("/api/"):
            name = "index.html" if path == "/" else path.lstrip("/")
            f = (STATIC / name).resolve()
            if STATIC.resolve() not in f.parents or not f.is_file():
                return self.send_text(404, "not found")
            b = f.read_bytes()
            self._hdrs(200, MIME.get(f.suffix, "application/octet-stream"), {"Content-Length": str(len(b))})
            self.end_headers()
            self.wfile.write(b)
            return
        body = {}
        if method != "GET":
            origin = self.headers.get("Origin")
            if self.headers.get("X-Console") != "1" or (origin and origin not in (f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}")):
                return self.send_text(403, "画面以外からの変更は受け付けません")
            n = int(self.headers.get("Content-Length") or 0)
            if n > 1_000_000:
                return self.send_text(413, "too large")
            if n:
                if not (self.headers.get("Content-Type") or "").startswith("application/json"):
                    return self.send_text(415, "JSON で送ってください")
                try:
                    body = json.loads(self.rfile.read(n))
                except ValueError:
                    return self.send_json(400, {"error": "JSON が正しくありません"})
                if not isinstance(body, dict):
                    return self.send_json(400, {"error": "JSON が正しくありません"})
        try:
            res = self.dispatch(method, path, q, body)
        except Fail as e:
            return self.send_json(e.status, {"error": str(e)})
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            return self.send_json(500, {"error": f"予期しないエラー: {e}"})
        if res is None:
            return self.send_json(404, {"error": "not found"})
        self.send_json(200, res)

    def dispatch(self, method, path, q, b):
        seg = [urllib.parse.unquote(s) for s in path.split("/")[2:]]
        if method == "GET":
            if seg == ["status"]:
                return api_status()
            if seg == ["dashboard"]:
                return api_dashboard()
            if seg == ["users"]:
                return api_overview()
            if seg == ["groups"]:
                return api_groups()
            if seg == ["tags"]:
                return api_tags()
            if seg == ["policies"]:
                st = template_state()
                st["knownGroups"] = [g["name"] for g in list_groups()]
                return st
            if seg == ["limits"]:
                return api_limits()
            if seg == ["report"]:
                return api_report(q)
            if seg == ["apply"]:
                return JOB.snapshot(int((q.get("since") or ["0"])[0] or 0))
            if seg == ["apply", "target"]:
                return deploy_target()
        if method == "POST":
            if seg == ["users"]:
                return api_create_user(b)
            if len(seg) == 3 and seg[0] == "users" and seg[2] == "groups":
                return api_set_groups(seg[1], b)
            if len(seg) == 3 and seg[0] == "users" and seg[2] in ("enable", "disable"):
                return api_user_enable(seg[1], seg[2] == "enable")
            if seg == ["groups"]:
                return api_create_group(b)
            if seg == ["tags"]:
                return api_create_tag(b)
            if len(seg) == 2 and seg[0] == "tags":
                return api_update_tag(seg[1], b)
            if len(seg) == 3 and seg[0] == "users" and seg[2] == "tag":
                return api_set_user_tag(seg[1], b)
            if seg == ["policies"]:
                return api_save_policies(b)
            if seg == ["limits"]:
                return api_set_limit(b)
            if seg == ["apply"]:
                start_apply(b)
                return {"ok": True}
        if method == "DELETE":
            if len(seg) == 2 and seg[0] == "users":
                return api_delete_user(seg[1])
            if len(seg) == 2 and seg[0] == "groups":
                return api_delete_group(seg[1])
            if len(seg) == 2 and seg[0] == "tags":
                return api_delete_tag(seg[1])
            if len(seg) == 2 and seg[0] == "limits":
                return api_delete_limit(seg[1])
        return None

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")


def main():
    missing = [n for n, v in (("AWS_REGION", REGION), ("POOL_ID", POOL_ID), ("GW", GW)) if not v]
    if missing:
        sys.exit("NG: 次の値が分かりません: " + ", ".join(missing) +
                 f"\n  AWS_REGION を設定し、GATEWAY_DIR（今: {GATEWAY_DIR}）の .env を読めるようにするか、POOL_ID と GW を設定してください")
    bad = check_gw_url(GW)
    if bad:
        sys.exit(f"NG: {bad}")
    if not TEMPLATE.exists():
        sys.exit(f"NG: {TEMPLATE} がありません。GATEWAY_DIR を設定してください")
    global ACCOUNT
    try:
        ACCOUNT = str(aws("sts", "get-caller-identity").get("Account") or "")
        load_admin_key()
    except Fail as e:
        sys.exit(f"NG: {e}\n  aws sso login と AWS_PROFILE を確認してください")
    DATA.mkdir(parents=True, exist_ok=True)
    os.chmod(DATA, 0o700)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"AWS アカウント: {ACCOUNT}  ユーザープール: {POOL_ID}  ゲートウェイ: {GW}  リージョン: {REGION}")
    print(f"テンプレート: {TEMPLATE}")
    for p in deploy_target()["problems"]:
        print(f"注意: {p}。このままでは「反映」を実行できません")
    if JOB.busy():
        print(f"注意: 前に始めた反映（deploy.sh）が続いています。画面の「反映」で進み具合を確認できます（ログ: {JOB.logfile}）")
    print("管理画面を開く URL（このターミナルを閉じると止まります。URL は他人に渡さない）:")
    print(f"  http://127.0.0.1:{PORT}/?t={TOKEN}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        if JOB.state == "running":
            print("注意: deploy.sh は実行中のまま残ります（ログ: %s）。管理画面をもう一度起動すると、続きと結果を確認できます" % JOB.logfile)
        print("終了しました")


if __name__ == "__main__":
    main()
