#!/usr/bin/env python3
"""claude-apps-gateway 管理画面（AWS の ECS Fargate で動かす）

ゲートウェイと同じ VPC の社内向けロードバランサーの奥で動き、VPN の内側からだけ開ける。
ゲートウェイと同じ Cognito のユーザープールでサインインし、gateway.yaml.template の
admin.admin_groups に入っている人だけが使える。

設定はすべて環境変数で受け取る（ECS のタスク定義。aws/console-stack.yaml が設定する）。
必要なもの: Python 3.10 以上、PyYAML、AWS CLI v2（aws/Dockerfile の画像に入っている）。
"""
import base64
import copy
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import secrets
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
PORT = int(os.environ.get("CONSOLE_PORT", "18765"))
LISTEN = os.environ.get("CONSOLE_LISTEN", "0.0.0.0")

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


# ---------------------------------------------------------------- 設定の読み込み（環境変数）
E = os.environ.get
REGION = E("AWS_REGION") or E("AWS_DEFAULT_REGION") or ""
POOL_ID = E("POOL_ID") or ""
GW = (E("GW") or "").rstrip("/")
GATEWAY_NAME = E("GATEWAY_NAME") or "claude-gateway"
ADMIN_SECRET_ID = E("ADMIN_KEY_SECRET") or f"{GATEWAY_NAME}-admin-write-key"
ALLOWED_DOMAINS = [d.strip().lower() for d in (E("ALLOWED_EMAIL_DOMAINS") or "").split(",") if d.strip()]
CONSOLE_URL = (E("CONSOLE_URL") or "").rstrip("/")      # 例: https://claude-admin.ai.example.co.jp
CLIENT_ID = E("CONSOLE_CLIENT_ID") or ""                 # 管理画面用の Cognito アプリケーションクライアント
OIDC_ISSUER = (E("OIDC_ISSUER") or (f"https://cognito-idp.{REGION}.amazonaws.com/{POOL_ID}" if REGION and POOL_ID else "")).rstrip("/")
BUCKET = E("CONSOLE_BUCKET") or ""                       # gateway.yaml.template と記録を置く S3 バケット
APPLY_PROJECT = E("APPLY_PROJECT") or ""                 # 反映（deploy.sh）を実行する CodeBuild のプロジェクト
CONSOLE_CIDR = E("CONSOLE_CIDR") or ""                   # 管理画面のタスクが動く範囲（ゲートウェイの allow_cidrs に入れる）
SESSION_HOURS = float(E("SESSION_HOURS") or "8")         # ログインしてから切れるまで
RECHECK_MINUTES = float(E("SESSION_RECHECK_MINUTES") or "15")  # Cognito で権限を確かめ直す間隔
# Cognito で確かめられない状態（AWS の失敗）がこれより長く続いたら、ログインし直してもらう
UNVERIFIED_MINUTES = float(E("SESSION_UNVERIFIED_MINUTES") or "30")
TEMPLATE_KEY = "gateway.yaml.template"
STATE_KEY = "state.json"
APPLY_KEY = "apply.json"
REQUEST_KEY = "apply-request.json"  # 反映の依頼。置くと EventBridge が CodeBuild を始める（aws/console-stack.yaml）
APPLY_START_WAIT = int(E("APPLY_START_WAIT") or "300")  # 依頼からこの秒数までに始まらないビルドは、deploy.sh を実行しない
ADMIN_KEY = None  # Secrets Manager から取り出してメモリにだけ置く
CLIENT_SECRET = None  # 管理画面用クライアントのシークレット。起動時に Cognito から読み、メモリにだけ置く
ACCOUNT = ""  # 起動時に sts get-caller-identity で確かめた AWS アカウント


def is_loopback(host):
    return host in ("127.0.0.1", "localhost", "::1")


def check_gw_url(url):
    """書き込み用の管理 API キーを送る先として正しいか。問題があれば理由を返す。"""
    p = urllib.parse.urlsplit(url)
    if p.username or p.password or p.query or p.fragment or p.path not in ("", "/"):
        return f"GW（{url}）にはパス・認証情報・? 以降を含めず、https://ホスト名 の形で指定します"
    if p.scheme == "https" and p.hostname:
        return None
    if p.scheme == "http" and is_loopback(p.hostname):
        return None  # テスト用のゲートウェイ（同じマシンの中）だけ http を認める
    return f"GW（{url}）は https:// で始めます（http は 127.0.0.1・localhost だけ）"


def check_url(name, url, path_ok=False):
    """https://ホスト名 の形か（テスト用に 127.0.0.1 の http も認める）。問題があれば理由を返す。"""
    p = urllib.parse.urlsplit(url or "")
    if not url:
        return f"{name} が設定されていません"
    if p.username or p.password or p.query or p.fragment or (not path_ok and p.path not in ("", "/")):
        return f"{name}（{url}）は https://ホスト名 の形で指定します"
    if (p.scheme == "https" and p.hostname) or (p.scheme == "http" and is_loopback(p.hostname)):
        return None
    return f"{name}（{url}）は https:// で始めます"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """リダイレクトを追わない（追うと x-api-key が転送先にも送られるため）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"リダイレクト（{newurl}）は追いません。GW を確認してください",
                                     headers, fp)


OPENER = urllib.request.build_opener(NoRedirect)

LOCK = threading.RLock()  # Cognito・テンプレートの書き換えを1つずつ行う
CTX = threading.local()  # 今の要求を送ってきた人（監査ログに残す）


# ---------------------------------------------------------------- 監査ログ
# 1行の JSON として標準出力に出す。ECS が CloudWatch Logs に送り、そこに残る。
def audit(action, target, ok, detail=None, by=None):
    rec = {"type": "audit", "at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
           "by": by or getattr(CTX, "user", None), "action": action, "target": target, "ok": ok}
    if detail is not None:
        rec["detail"] = detail
    print(json.dumps(rec, ensure_ascii=False), flush=True)


# ---------------------------------------------------------------- AWS CLI
def aws(*args, timeout=60):
    cmd = ["aws", *args, "--output", "json"]
    if REGION:
        cmd += ["--region", REGION]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        raise Fail("aws コマンドが見つかりません", 500)
    except subprocess.TimeoutExpired:
        raise Fail(f"aws {args[0]} {args[1]} が {timeout} 秒以内に終わりませんでした", 504)
    if p.returncode != 0:
        msg = (p.stderr or p.stdout).strip().splitlines()
        # AWS CLI v2（コンテナー画像の版）は「aws: [ERROR]: 」を前に付けるので、画面に出す前に外す
        last = re.sub(r"^aws: \[ERROR\]: ", "", msg[-1]) if msg else p.returncode
        raise Fail(f"aws {args[0]} {args[1]} が失敗しました: {last}", 502)
    out = p.stdout.strip()
    return json.loads(out) if out else {}


def cognito(op, *args, **kw):
    return aws("cognito-idp", op, "--user-pool-id", POOL_ID, *args, **kw)


# ---------------------------------------------------------------- S3（テンプレートと記録の置き場所）
# バケットはバージョン管理を有効にしてあり、書き換える前の版は S3 に残る。
def s3_get(key, version=None):
    """(本文, ETag, バージョン ID) を返す。ないときは (None, None, None)。"""
    with tempfile.TemporaryDirectory() as td:
        out = os.path.join(td, "body")
        args = ["s3api", "get-object", "--bucket", BUCKET, "--key", key]
        if version:
            args += ["--version-id", version]
        try:
            meta = aws(*args, out)
        except Fail as e:
            if "NoSuchKey" in str(e) or "Not Found" in str(e) or "(404)" in str(e):
                return None, None, None
            raise
        return Path(out).read_text(encoding="utf-8"), meta.get("ETag"), meta.get("VersionId")


def s3_put(key, text, if_match=None, if_none_match=False, ctype="text/plain; charset=utf-8"):
    """書いた版のバージョン ID を返す。if_match があれば、その ETag のときだけ書く（重ならないように）。"""
    with tempfile.TemporaryDirectory() as td:
        body = os.path.join(td, "body")
        Path(body).write_text(text, encoding="utf-8")
        args = ["s3api", "put-object", "--bucket", BUCKET, "--key", key, "--body", body, "--content-type", ctype]
        if if_match:
            args += ["--if-match", if_match]
        if if_none_match:
            args += ["--if-none-match", "*"]
        try:
            return aws(*args).get("VersionId")
        except Fail as e:
            if "PreconditionFailed" in str(e) or "ConditionalRequestConflict" in str(e) or "(412)" in str(e):
                raise Fail(f"{key} がほかで変更されています。画面を読み込み直してください", 409)
            raise


def s3_json(key):
    text, etag, _ = s3_get(key)
    if text is None:
        return {}, None
    try:
        v = json.loads(text)
    except ValueError:
        raise Fail(f"S3 の {key} を JSON として読めません", 500)
    return (v if isinstance(v, dict) else {}), etag


def s3_put_json(key, obj, if_match=None):
    s3_put(key, json.dumps(obj, ensure_ascii=False, indent=1), if_match=if_match,
           if_none_match=if_match is None, ctype="application/json")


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
        if e.code == 403 and CONSOLE_CIDR:
            msg = (f"{msg}（ゲートウェイの access_control.allow_cidrs に管理画面の範囲 {CONSOLE_CIDR} が入っているか、"
                   "入れたあとに反映したかを確かめてください）")
        raise Fail(f"ゲートウェイが HTTP {e.code} を返しました: {msg}", 502)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise Fail(f"ゲートウェイに接続できません（GW={GW} と、ゲートウェイのロードバランサーのセキュリティグループを確認）: {getattr(e, 'reason', e)}", 502)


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


def read_template_obj(version=None):
    """S3 の gateway.yaml.template。(本文, 中身, S3 の ETag, バージョン ID) を返す。"""
    text, etag, ver = s3_get(TEMPLATE_KEY, version)
    if text is None:
        raise Fail(f"s3://{BUCKET}/{TEMPLATE_KEY} がありません。aws/deploy-console.sh で置いてください", 500)
    try:
        doc = parse_template_text(text)
    except yaml.YAMLError as e:
        raise Fail(f"gateway.yaml.template を YAML として読めません: {e}", 500)
    return text, doc, etag, ver


def read_template():
    text, doc, _, _ = read_template_obj()
    return text, doc


def admin_groups(doc):
    gs = (doc.get("admin") or {}).get("admin_groups") or []
    return [g for g in gs if isinstance(g, str)] if isinstance(gs, list) else []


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
            "ng": ng, "warn": warn, "adminGroups": admin_groups(doc),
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
            raise Fail("反映の実行中は、モデル設定を保存できません。反映が終わってから保存してください", 409)
        text, doc, s3etag, oldver = read_template_obj()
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
        # 前の版は S3 のバージョンとして残る。読んだときと同じ版のときだけ書く
        newver = s3_put(TEMPLATE_KEY, new_text, if_match=s3etag)
        audit("policies.save", "gateway.yaml.template", True,
              {"reason": reason, "previousVersion": oldver, "version": newver,
               "policies": [{"groups": (p.get("match") or {}).get("groups", "全員"),
                             "models": (p.get(model_key(p)) or {}).get("availableModels")} for p in new]})
        return warn


# ---------------------------------------------------------------- 反映（CodeBuild で deploy.sh を実行する）
# 記録（S3）:
#   state.json  反映済みのモデル設定（deployed_policies）と、削除した部署の控え（tag_archive）
#   apply.json  実行中・直近の反映（CodeBuild のビルド ID、確認画面で見た内容、画面に出す行）
STATE_LOCK = threading.Lock()


def load_state():
    return s3_json(STATE_KEY)[0]


def update_state(fn):
    """state.json を読み、fn で書き換えて保存する（ほかの書き込みと重なったら 409）。"""
    with STATE_LOCK:
        st, etag = s3_json(STATE_KEY)
        fn(st)
        s3_put_json(STATE_KEY, st, if_match=etag)
        return st


def now_iso():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def template_etag():
    text, _ = read_template()
    return hashlib.sha256(text.encode()).hexdigest()


def policies_digest(pols):
    """policies の要約（aws/apply.sh と同じ計算）。CodeBuild が組み立てた内容と、確認画面の内容を比べるのに使う。"""
    return hashlib.sha256(json.dumps(pols, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def deploy_target():
    """反映先。CodeBuild は、これと .env（Secrets Manager）が食い違えば deploy.sh を実行しない。"""
    t = {"account": ACCOUNT, "hostname": urllib.parse.urlsplit(GW).netloc, "pool": POOL_ID, "region": REGION,
         "project": APPLY_PROJECT}
    problems = []
    if not APPLY_PROJECT:
        problems.append("反映に使う CodeBuild のプロジェクト（APPLY_PROJECT）が設定されていません")
    if not ACCOUNT:
        problems.append("AWS アカウントを確かめられません")
    t["problems"] = problems
    return t


TARGET_KEYS = ("account", "hostname", "pool", "region", "project")
BUILD_DONE = {"SUCCEEDED": "ok", "FAILED": "ng", "FAULT": "ng", "STOPPED": "ng", "TIMED_OUT": "ng"}
BUILD_JA = {"FAILED": "失敗", "FAULT": "CodeBuild の障害", "STOPPED": "途中で止められた", "TIMED_OUT": "時間切れ"}


class Job:
    """反映の実行状態。実行の記録は S3 の apply.json に残し、経過は CodeBuild のログ（CloudWatch Logs）から読む。
    管理画面が止まっても CodeBuild は続き、管理画面を起動し直しても、記録から続きと結果が分かる。"""

    def __init__(self):
        self.lock = threading.Lock()
        self.run = None         # apply.json の中身。まだ一度も反映していなければ None
        self.loaded = False
        self.lines = []         # CodeBuild のログ（読んだところまで）
        self.token = None       # get-log-events の続きの位置
        self.logs_done = False  # 終わったビルドのログを最後まで読んだ
        self.checked = 0.0      # 最後に CodeBuild に問い合わせた時刻

    def _reset_logs(self):
        self.lines, self.token, self.logs_done, self.checked = [], None, False, 0.0

    def _load(self):
        if not self.loaded:
            run, _ = s3_json(APPLY_KEY)
            self.run = run or None
            self.loaded = True

    def _save(self):
        s3_put(APPLY_KEY, json.dumps(self.run, ensure_ascii=False, indent=1), ctype="application/json")

    def _read_logs(self):
        ref = (self.run or {}).get("logs")
        if not ref or self.logs_done:
            return
        for _ in range(200):
            args = ["logs", "get-log-events", "--log-group-name", ref[0], "--log-stream-name", ref[1], "--start-from-head"]
            if self.token:
                args += ["--next-token", self.token]
            try:
                r = aws(*args)
            except Fail as e:
                if "ResourceNotFoundException" in str(e):
                    return  # ログがまだできていない
                raise
            for ev in r.get("events") or []:
                self.lines += str(ev.get("message", "")).rstrip("\n").split("\n")
            nxt = r.get("nextForwardToken")
            if not nxt or nxt == self.token:
                return
            self.token = nxt

    def _find_build(self):
        """依頼（apply-request.json の版）で EventBridge が始めたビルドを探す。まだなければ None。"""
        ids = aws("codebuild", "list-builds-for-project", "--project-name", APPLY_PROJECT,
                  "--sort-order", "DESCENDING", "--max-items", "20").get("ids") or []
        if not ids:
            return None
        for b in aws("codebuild", "batch-get-builds", "--ids", *ids).get("builds") or []:
            envs = (b.get("environment") or {}).get("environmentVariables") or []
            if any(e.get("name") == "REQUEST_VERSION" and e.get("value") == self.run["request"] for e in envs):
                return b.get("id")
        return None

    def refresh(self, force=False):
        """（self.lock の中で呼ぶ）CodeBuild の状態とログを読み進める。問い合わせは3秒に1回まで。"""
        self._load()
        run = self.run
        if not run:
            return
        if run.get("result"):
            if not self.logs_done:  # 起動し直したあと、終わった反映のログを一度だけ読む
                self._read_logs()
                self.logs_done = True
            return
        if not force and time.time() - self.checked < 3:
            return
        self.checked = time.time()
        if not run.get("build"):
            bid = self._find_build()
            if not bid:
                # 締め切りを過ぎて始まったビルドは、apply.sh が deploy.sh を実行せずに止まる
                if time.time() > run.get("deadline", 0) + 30:
                    self._finish("ng", "NOT_STARTED")
                return
            run["build"] = bid
            run["head"] = list(run.get("head") or []) + [f"CodeBuild（{APPLY_PROJECT}）で反映を始めました。ビルド ID: {bid}"]
            self._save()
        builds = aws("codebuild", "batch-get-builds", "--ids", run["build"]).get("builds") or []
        if not builds:
            self._finish("ng", "NOT_FOUND")
            return
        b = builds[0]
        logs = b.get("logs") or {}
        if logs.get("groupName") and logs.get("streamName") and not run.get("logs"):
            run["logs"] = [logs["groupName"], logs["streamName"]]
            self._save()
        self._read_logs()
        status = b.get("buildStatus")
        if status in BUILD_DONE:
            self._read_logs()
            self.logs_done = True
            self._finish(BUILD_DONE[status], status)

    def _finish(self, result, status):
        run = self.run
        run["result"], run["finished"], run["status"] = result, now_iso(), status
        if result == "ok":
            try:
                def put(st):
                    st["deployed_policies"] = run["policies"]
                    st["deployed_at"] = run["finished"]
                update_state(put)
                run["tail"] = ["OK: 反映が終わりました。利用者には次のトークン更新（最大1時間）で届きます"]
            except Fail as e:
                run["result"] = "ng"
                run["tail"] = [f"NG: deploy.sh は終わりましたが、反映の記録を残せませんでした（{e}）。もう一度反映してください"]
        elif status == "NOT_FOUND":
            run["tail"] = [f"NG: CodeBuild のビルド {run['build']} が見つかりません。もう一度反映してください"]
        elif status == "NOT_STARTED":
            run["tail"] = [f"NG: 反映を依頼してから {APPLY_START_WAIT} 秒たっても、CodeBuild（{APPLY_PROJECT}）が始まりませんでした。"
                           "利用者の設定は前のままです。EventBridge のルールと CodeBuild の履歴を確かめ、もう一度反映してください"]
        else:
            run["tail"] = [f"NG: 反映が{BUILD_JA.get(status, status)}で終わりました。利用者の設定は前のままです。"
                           "上のログの NG の行やエラーを見て直し、もう一度反映してください"]
        self._save()
        audit("apply", APPLY_PROJECT, run["result"] == "ok",
              {"build": run.get("build"), "request": run.get("request"), "status": status, "version": run.get("version"), "target": run.get("target")},
              by=run.get("by"))

    def state(self):
        if not self.run:
            return "idle"
        return self.run.get("result") or "running"

    def busy(self):
        with self.lock:
            self.refresh()
            return self.state() == "running"

    def snapshot(self, since):
        with self.lock:
            self.refresh()
            run = self.run or {}
            lines = list(run.get("head") or []) + self.lines + list(run.get("tail") or [])
            return {"state": self.state(), "started": run.get("started"), "finished": run.get("finished"),
                    "build": run.get("build"), "by": run.get("by"), "lines": lines[since:], "next": len(lines)}


JOB = Job()


def start_apply(b):
    """確認画面で見た内容（テンプレートの etag と反映先）のまま、CodeBuild で反映を始める。違っていれば始めない。"""
    etag, seen = b.get("etag"), b.get("target")
    if not isinstance(seen, dict):
        seen = {}
    with LOCK:
        text, doc, _, ver = read_template_obj()
        if not isinstance(etag, str) or hashlib.sha256(text.encode()).hexdigest() != etag:
            raise Fail("確認画面を開いた後で、保存済みのモデル設定が変わりました。画面を読み込み直し、内容を確かめてから反映してください", 409)
        if not ver:
            raise Fail(f"s3://{BUCKET} のバージョン管理が有効ではないため、反映する版を決められません", 500)
        pols = (doc.get("managed") or {}).get("policies") or []
        ng, _ = validate_policies(pols, [m["id"] for m in catalog(doc)])
        if ng:
            raise Fail("テンプレートの policies に問題があるため反映できません: " + " / ".join(ng))
        t = deploy_target()
        if t["problems"]:
            raise Fail("反映できません: " + " / ".join(t["problems"]), 409)
        if any(seen.get(k) != t[k] for k in TARGET_KEYS):
            raise Fail("確認画面を開いた後で反映先が変わりました。画面を読み込み直し、反映先を確かめてください", 409)
        with JOB.lock:
            JOB.refresh(force=True)
            if JOB.state() == "running":
                raise Fail("反映を実行中です。終わるまで待ってください", 409)
            # 管理画面は CodeBuild を直接始めない。S3 に依頼を置くと、EventBridge がその版の番号だけを渡して
            # 決まった中身のビルドを始める（管理画面の権限で、反映の中身を差し替えられないように）
            now = int(time.time())
            req = {"template_version": ver, "account": t["account"], "hostname": t["hostname"], "pool": t["pool"],
                   "region": t["region"], "policies_sha256": policies_digest(pols), "by": getattr(CTX, "user", None),
                   "at": now, "deadline": now + APPLY_START_WAIT}
            rv = s3_put(REQUEST_KEY, json.dumps(req, ensure_ascii=False), ctype="application/json")
            if not rv:
                raise Fail(f"s3://{BUCKET} のバージョン管理が有効ではないため、反映を依頼できません", 500)
            JOB.run = {"request": rv, "build": None, "deadline": req["deadline"], "started": now_iso(), "finished": None,
                       "result": None, "etag": etag, "version": ver, "policies": pols,
                       "target": {k: t[k] for k in TARGET_KEYS}, "by": req["by"],
                       "head": [f"反映先: AWS アカウント {t['account']}、{t['hostname']}、ユーザープール {t['pool']}、リージョン {t['region']}",
                                f"反映を依頼しました。CodeBuild（{APPLY_PROJECT}）が始まるのを待っています"],
                       "tail": []}
            JOB.loaded = True
            JOB._reset_logs()
            JOB._save()
    audit("apply.start", APPLY_PROJECT, True, {"request": rv, "version": ver, "target": JOB.run["target"], "etag": etag})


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
        def keep(st):
            st.setdefault("tag_archive", {})[name] = {"label": t["label"], "parent": t["parent"], "deleted": now_iso()}
        update_state(keep)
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
    return {"pool": POOL_ID, "gw": GW, "region": REGION, "account": ACCOUNT, "bucket": BUCKET,
            "applyProject": APPLY_PROJECT, "adminSecret": ADMIN_SECRET_ID, "allowedDomains": ALLOWED_DOMAINS,
            "user": getattr(CTX, "user", None)}


# ---------------------------------------------------------------- ログイン（Cognito の OIDC 認可コードフロー）
# ID トークンは、TLS でトークンエンドポイントから直接受け取り、クライアントシークレットで認証しているので、
# 署名の検証は省く（OpenID Connect Core 1.0 の 3.1.3.7）。iss・aud・exp・nonce などは確かめる。
OIDC = {}            # 発行者の設定（/.well-known/openid-configuration）
PENDING = {}         # state → ログインの途中の情報（10分で捨てる）
SESSIONS = {}        # セッション ID → ログイン中の人
AUTH_LOCK = threading.Lock()
LOGIN_TTL = 600
PENDING_MAX = 1000
NEXT_RE = re.compile(r"/[A-Za-z0-9._~/-]*(#[A-Za-z0-9_-]{1,64})?")  # ログイン後の戻り先（このサイトの中のパスと、画面のタブ）


class Denied(Exception):
    """ログインは通ったが、管理画面を使う権限がない（画面に理由を出す）。"""


def secure():
    return CONSOLE_URL.startswith("https://")


def cookie_name(base):
    # https では __Host- を付け、ほかのサイト・サブドメインから上書きされないようにする
    return f"__Host-{base}" if secure() else base


def cookie(base, value, max_age=None):
    c = f"{cookie_name(base)}={value}; Path=/; HttpOnly; SameSite=Lax"
    if secure():
        c += "; Secure"
    if max_age is not None:
        c += f"; Max-Age={max_age}"
    return c


def http_json(url, data=None, headers=None, timeout=15):
    if check_url("発行者の URL", url, path_ok=True):
        raise Fail(f"発行者の URL が正しくありません: {url}", 500)
    req = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data is not None else "GET")
    try:
        with OPENER.open(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")[:300]
        raise Fail(f"{urllib.parse.urlsplit(url).netloc} が HTTP {e.code} を返しました: {body}", 502)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
        raise Fail(f"{urllib.parse.urlsplit(url).netloc} に接続できません: {getattr(e, 'reason', e)}", 502)


def oidc():
    if not OIDC:
        d = http_json(OIDC_ISSUER + "/.well-known/openid-configuration")
        if d.get("issuer", "").rstrip("/") != OIDC_ISSUER:
            raise Fail(f"発行者の設定の issuer（{d.get('issuer')}）が OIDC_ISSUER（{OIDC_ISSUER}）と違います", 500)
        for k in ("authorization_endpoint", "token_endpoint"):
            if not d.get(k) or check_url(k, d[k], path_ok=True):
                raise Fail(f"発行者の設定の {k} が正しくありません", 500)
        OIDC.update(d)
    return OIDC


def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def jwt_claims(tok):
    try:
        part = tok.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    except (IndexError, ValueError, AttributeError):
        raise Fail("ID トークンを読めません", 502)


def redirect_uri():
    return CONSOLE_URL + "/oauth/callback"


def begin_login(nxt):
    state, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(24), secrets.token_urlsafe(48)
    now = time.time()
    with AUTH_LOCK:
        for k in [k for k, v in PENDING.items() if v["at"] < now - LOGIN_TTL]:
            del PENDING[k]
        # 多すぎるときは古いものから捨てる（/login の連打で、ほかの人がログインできなくならないように）
        for k in sorted(PENDING, key=lambda k: PENDING[k]["at"])[:max(0, len(PENDING) - PENDING_MAX + 1)]:
            del PENDING[k]
        PENDING[state] = {"at": now, "nonce": nonce, "verifier": verifier, "next": nxt}
    q = {"response_type": "code", "client_id": CLIENT_ID, "redirect_uri": redirect_uri(),
         "scope": "openid email profile", "state": state, "nonce": nonce,
         "code_challenge": b64url(hashlib.sha256(verifier.encode()).digest()), "code_challenge_method": "S256"}
    return oidc()["authorization_endpoint"] + "?" + urllib.parse.urlencode(q), state


def finish_login(code, state, browser_state):
    with AUTH_LOCK:
        p = PENDING.pop(state, None) if isinstance(state, str) else None
    if not p or p["at"] < time.time() - LOGIN_TTL:
        raise Fail("ログインの有効期限が切れたか、正しくありません。もう一度ログインしてください", 400)
    # ログインを始めたブラウザと、戻ってきたブラウザが同じか（別の人のログインを押し付けられないように）
    if not browser_state or not hmac.compare_digest(browser_state, state):
        raise Fail("ログインを始めたブラウザと違います。もう一度ログインしてください", 400)
    form = urllib.parse.urlencode({"grant_type": "authorization_code", "code": code, "client_id": CLIENT_ID,
                                   "redirect_uri": redirect_uri(), "code_verifier": p["verifier"]}).encode()
    basic = base64.b64encode(f"{urllib.parse.quote(CLIENT_ID)}:{urllib.parse.quote(CLIENT_SECRET or '')}".encode()).decode()
    tok = http_json(oidc()["token_endpoint"], data=form,
                    headers={"Content-Type": "application/x-www-form-urlencoded", "Authorization": f"Basic {basic}"})
    c = jwt_claims(tok.get("id_token") or "")
    aud = c.get("aud")
    if str(c.get("iss", "")).rstrip("/") != OIDC_ISSUER:
        raise Fail("ID トークンの発行者が違います", 502)
    if (aud if isinstance(aud, list) else [aud]).count(CLIENT_ID) != 1:
        raise Fail("ID トークンの宛先が違います", 502)
    if not isinstance(c.get("exp"), (int, float)) or c["exp"] < time.time() - 60:
        raise Fail("ID トークンの有効期限が切れています。もう一度ログインしてください", 400)
    if c.get("nonce") != p["nonce"]:
        raise Fail("ID トークンの nonce が違います", 502)
    if c.get("token_use", "id") != "id":
        raise Fail("ID トークンではありません", 502)
    email = c.get("email")
    if not email or c.get("email_verified") not in (True, "true"):
        raise Denied("メールアドレスが確認済みではないため、ログインできません。")
    username = c.get("cognito:username") or c.get("sub")
    groups = c.get("cognito:groups") or []
    allowed = admin_groups(read_template()[1])
    if not allowed:
        raise Denied("gateway.yaml.template の admin.admin_groups が空のため、誰も管理画面を使えません。")
    if not set(groups) & set(allowed):
        raise Denied(f"{email} は管理者グループ（{', '.join(allowed)}）に入っていないため、管理画面を使えません。")
    sid = secrets.token_urlsafe(32)
    now = time.time()
    with AUTH_LOCK:
        for k in [k for k, v in SESSIONS.items() if v["exp"] < now]:
            del SESSIONS[k]
        SESSIONS[sid] = {"email": email, "username": username, "exp": now + SESSION_HOURS * 3600, "checked": now}
    audit("login", email, True, by=email)
    return sid, p["next"]


def safe_next(nxt):
    """ログイン後の戻り先。このサイトの中のパス（英数字と ._~/- だけ。最後に #タブ名 を付けてよい）でなければ / にする。
    \\ や改行を含む値は、外のサイトへの移動や、応答のヘッダーの差し込みに使われるため通さない。"""
    if not isinstance(nxt, str) or not NEXT_RE.fullmatch(nxt) or nxt.startswith("//"):
        return "/"
    return nxt


def still_admin(s):
    """Cognito で、まだ有効で、まだ管理者グループに入っているか確かめる。分からないとき（AWS の失敗）は None。"""
    try:
        u = cognito("admin-get-user", "--username", s["username"])
        if not u.get("Enabled", True):
            return False
        gs = [g["GroupName"] for g in cognito("admin-list-groups-for-user", "--username", s["username"]).get("Groups", [])]
        return bool(set(gs) & set(admin_groups(read_template()[1])))
    except Fail as e:
        if "UserNotFoundException" in str(e):
            return False
        return None


def session_of(sid):
    if not sid:
        return None
    now = time.time()
    with AUTH_LOCK:
        s = SESSIONS.get(sid)
        if not s or s["exp"] < now:
            SESSIONS.pop(sid, None)
            return None
        due = now - s["checked"] >= RECHECK_MINUTES * 60 and (
            now >= s.get("retry", 0) or now - s["checked"] >= UNVERIFIED_MINUTES * 60)
    if due:
        ok = still_admin(s)
        with AUTH_LOCK:
            if ok is None and now - s["checked"] >= UNVERIFIED_MINUTES * 60:
                # Cognito で確かめられないまま長く続くときは、通さない（外された人が使い続けられないように）
                ok, reason = False, "Cognito で権限を確かめられない状態が続いた"
            else:
                reason = "無効化されたか、管理者グループから外れた"
            if ok is False:
                SESSIONS.pop(sid, None)
                audit("session.revoke", s["email"], True, {"reason": reason}, by=s["email"])
                return None
            if ok:
                s["checked"] = now
            else:
                s["retry"] = now + 60  # 確かめられなかったときは、1分おいてから問い合わせ直す
    return s


def logout_url():
    ep = OIDC.get("end_session_endpoint")
    if not ep:
        a = urllib.parse.urlsplit(oidc()["authorization_endpoint"])
        ep = f"{a.scheme}://{a.netloc}/logout"  # Cognito のマネージドログインのログアウト
    return ep + "?" + urllib.parse.urlencode({"client_id": CLIENT_ID, "logout_uri": CONSOLE_URL + "/logged-out"})


def page(title, *paras, link=None):
    esc = lambda x: (x.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;"))
    body = "".join(f"<p>{esc(p)}</p>" for p in paras)
    if link:
        body += f'<p><a href="{esc(link[0])}">{esc(link[1])}</a></p>'
    return ('<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
            f'<title>{esc(title)}</title><link rel="stylesheet" href="/style.css"></head>'
            f'<body class="plain"><main class="plainbox"><h1>{esc(title)}</h1>{body}</main></body></html>')


# ---------------------------------------------------------------- HTTP サーバー
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml"}
PUBLIC_STATIC = {"/style.css"}  # ログインの前の画面（ログアウト後など）でも使う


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
        if secure():
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        for k, v in (extra or {}).items():
            if isinstance(v, list):
                for x in v:
                    self.send_header(k, x)
            else:
                self.send_header(k, v)

    def send_json(self, code, obj, extra=None):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self._hdrs(code, "application/json; charset=utf-8", dict(extra or {}, **{"Content-Length": str(len(b))}))
        self.end_headers()
        self.wfile.write(b)

    def send_text(self, code, text):
        b = text.encode()
        self._hdrs(code, "text/plain; charset=utf-8", {"Content-Length": str(len(b))})
        self.end_headers()
        self.wfile.write(b)

    def send_page(self, code, html, extra=None):
        b = html.encode()
        self._hdrs(code, "text/html; charset=utf-8", dict(extra or {}, **{"Content-Length": str(len(b))}))
        self.end_headers()
        self.wfile.write(b)

    def redirect(self, loc, cookies=None):
        self._hdrs(302, "text/plain", {"Location": loc, "Set-Cookie": cookies or [], "Content-Length": "0"})
        self.end_headers()

    def host_ok(self):
        return self.headers.get("Host") == urllib.parse.urlsplit(CONSOLE_URL).netloc

    def cookie(self, base):
        name = cookie_name(base)
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == name:
                return v
        return None

    def static(self, path):
        name = "index.html" if path == "/" else path.lstrip("/")
        f = (STATIC / name).resolve()
        if STATIC.resolve() not in f.parents or not f.is_file():
            return self.send_text(404, "not found")
        b = f.read_bytes()
        self._hdrs(200, MIME.get(f.suffix, "application/octet-stream"), {"Content-Length": str(len(b))})
        self.end_headers()
        self.wfile.write(b)

    def route(self, method):
        u = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(u.query)
        path = u.path
        # ロードバランサーのヘルスチェック（Host はタスクの IP になる）
        if path == "/healthz" and method == "GET":
            return self.send_text(200, "ok")
        if not self.host_ok():
            return self.send_text(421, "Host が正しくありません")
        CTX.user = None
        if method == "GET" and path == "/login":
            nxt = safe_next((q.get("next") or ["/"])[0])
            try:
                loc, state = begin_login(nxt)
            except Fail as e:
                return self.send_page(e.status, page("ログインできません", str(e)))
            return self.redirect(loc, [cookie("acs_login", state, LOGIN_TTL)])
        if method == "GET" and path == "/oauth/callback":
            clear = cookie("acs_login", "", 0)
            if "error" in q:
                # 文言は URL から誰でも差し込めるので出さず、決まった形のエラーコードだけを出す
                code = q["error"][0] if re.fullmatch(r"[a-z_]{1,64}", q["error"][0]) else "unknown"
                return self.send_page(403, page("ログインできませんでした", f"Cognito がエラー（{code}）を返しました。",
                                                link=("/login", "もう一度ログインする")), {"Set-Cookie": clear})
            try:
                sid, nxt = finish_login((q.get("code") or [""])[0], (q.get("state") or [""])[0], self.cookie("acs_login"))
            except Denied as e:
                audit("login", None, False, {"reason": str(e)})
                try:
                    again = logout_url()
                except Fail:
                    again = "/login"
                return self.send_page(403, page("権限がありません", str(e), "管理画面を使うには、管理者に管理者グループへ入れてもらってください。",
                                                link=(again, "別のアカウントでログインする")), {"Set-Cookie": clear})
            except Fail as e:
                return self.send_page(e.status, page("ログインできませんでした", str(e), link=("/login", "もう一度ログインする")),
                                      {"Set-Cookie": clear})
            return self.redirect(safe_next(nxt), [clear, cookie("acs", sid, int(SESSION_HOURS * 3600))])
        if method == "GET" and path == "/logged-out":
            return self.send_page(200, page("ログアウトしました", "管理画面からログアウトしました。", link=("/login", "もう一度ログインする")))
        if method == "GET" and path in PUBLIC_STATIC:
            return self.static(path)
        s = session_of(self.cookie("acs"))
        if not s:
            if path.startswith("/api/"):
                return self.send_json(401, {"error": "ログインが切れました。もう一度ログインしてください", "login": True})
            nxt = path if method == "GET" and path == "/" else "/"
            return self.redirect("/login?" + urllib.parse.urlencode({"next": nxt}))
        CTX.user = s["email"]
        if method == "GET" and not path.startswith("/api/"):
            return self.static(path)
        body = {}
        if method != "GET":
            origin = self.headers.get("Origin")
            if self.headers.get("X-Console") != "1" or (origin and origin != CONSOLE_URL):
                return self.send_text(403, "画面以外からの変更は受け付けません")
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                return self.send_text(400, "Content-Length が正しくありません")
            if n < 0 or n > 1_000_000:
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
        if method == "POST" and path == "/api/logout":
            with AUTH_LOCK:
                SESSIONS.pop(self.cookie("acs"), None)
            audit("logout", s["email"], True)
            try:
                url = logout_url()
            except Fail:
                url = "/logged-out"
            return self.send_json(200, {"url": url}, {"Set-Cookie": cookie("acs", "", 0)})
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
    need = (("AWS_REGION", REGION), ("POOL_ID", POOL_ID), ("GW", GW), ("CONSOLE_URL", CONSOLE_URL),
            ("CONSOLE_CLIENT_ID", CLIENT_ID), ("CONSOLE_BUCKET", BUCKET), ("APPLY_PROJECT", APPLY_PROJECT))
    missing = [n for n, v in need if not v]
    if missing:
        sys.exit("NG: 次の環境変数が設定されていません: " + ", ".join(missing))
    for bad in (check_gw_url(GW), check_url("CONSOLE_URL", CONSOLE_URL), check_url("OIDC_ISSUER", OIDC_ISSUER, path_ok=True)):
        if bad:
            sys.exit(f"NG: {bad}")
    global ACCOUNT, CLIENT_SECRET
    try:
        ACCOUNT = str(aws("sts", "get-caller-identity").get("Account") or "")
        load_admin_key()
        c = cognito("describe-user-pool-client", "--client-id", CLIENT_ID).get("UserPoolClient") or {}
        CLIENT_SECRET = c.get("ClientSecret")
        if not CLIENT_SECRET:
            raise Fail(f"Cognito のアプリケーションクライアント {CLIENT_ID} にシークレットがありません", 500)
        _, doc = read_template()
        if not admin_groups(doc):
            print("注意: gateway.yaml.template の admin.admin_groups が空のため、誰もログインできません", flush=True)
    except Fail as e:
        sys.exit(f"NG: {e}\n  タスクのロールの権限と、環境変数を確認してください")
    srv = ThreadingHTTPServer((LISTEN, PORT), Handler)
    print(f"AWS アカウント: {ACCOUNT}  ユーザープール: {POOL_ID}  ゲートウェイ: {GW}  リージョン: {REGION}")
    print(f"テンプレート: s3://{BUCKET}/{TEMPLATE_KEY}  反映: CodeBuild {APPLY_PROJECT}")
    try:
        if JOB.busy():
            print("注意: 前に始めた反映が続いています。画面の「反映」で進み具合を確認できます")
    except Fail as e:
        print(f"注意: 反映の状態を確かめられません: {e}")
    print(f"管理画面: {CONSOLE_URL}/  （待ち受け {LISTEN}:{PORT}）", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("終了しました")


if __name__ == "__main__":
    main()
