#!/usr/bin/env python3
"""模擬の Cognito（OIDC の発行者）。テスト専用で、127.0.0.1:18090 だけで待ち受ける。

ログイン画面は出さず、すぐにコードを返す。ログインする人は $IDP_USER の JSON で決める
（なければ管理者の admin@example.co.jp）。例:
  {"email": "a@example.co.jp", "username": "sub-a", "groups": ["claude-power"], "email_verified": true}
"""
import base64
import hashlib
import json
import os
import secrets
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("IDP_PORT", "18090"))
ISSUER = f"http://127.0.0.1:{PORT}"
CLIENT_ID = os.environ["MOCK_CLIENT_ID"]
CLIENT_SECRET = os.environ["MOCK_CLIENT_SECRET"]
USER_FILE = os.environ.get("IDP_USER", "")
DEFAULT = {"email": "admin@example.co.jp", "username": "sub-admin", "groups": ["claude-admins"], "email_verified": True}
CODES = {}


def b64(d):
    return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()


def user():
    if USER_FILE and os.path.exists(USER_FILE):
        return json.load(open(USER_FILE, encoding="utf-8"))
    return DEFAULT


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body=b"", ctype="application/json", loc=None):
        self.send_response(code)
        if loc:
            self.send_header("Location", loc)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        if u.path == "/.well-known/openid-configuration":
            return self.send(200, json.dumps({"issuer": ISSUER, "authorization_endpoint": ISSUER + "/oauth2/authorize",
                                              "token_endpoint": ISSUER + "/oauth2/token"}).encode())
        if u.path == "/oauth2/authorize":
            if q.get("client_id") != CLIENT_ID or q.get("response_type") != "code" or "openid" not in q.get("scope", "").split():
                return self.send(400, b"bad request", "text/plain")
            if q.get("code_challenge_method") != "S256" or not q.get("code_challenge"):
                return self.send(400, b"PKCE required", "text/plain")
            code = secrets.token_urlsafe(16)
            CODES[code] = {"at": time.time(), "nonce": q.get("nonce"), "challenge": q["code_challenge"],
                           "redirect_uri": q["redirect_uri"], "user": user()}
            sep = "&" if "?" in q["redirect_uri"] else "?"
            return self.send(302, loc=q["redirect_uri"] + sep + urllib.parse.urlencode({"code": code, "state": q.get("state", "")}))
        if u.path == "/logout":
            if q.get("client_id") != CLIENT_ID:
                return self.send(400, b"bad client", "text/plain")
            return self.send(302, loc=q["logout_uri"])
        self.send(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path != "/oauth2/token":
            return self.send(404, b"not found", "text/plain")
        auth = self.headers.get("Authorization", "")
        want = "Basic " + base64.b64encode(f"{CLIENT_ID}:{CLIENT_SECRET}".encode()).decode()
        if auth != want:
            return self.send(401, b'{"error":"invalid_client"}')
        n = int(self.headers.get("Content-Length") or 0)
        f = {k: v[0] for k, v in urllib.parse.parse_qs(self.rfile.read(n).decode()).items()}
        c = CODES.pop(f.get("code", ""), None)
        if not c or f.get("grant_type") != "authorization_code" or f.get("redirect_uri") != c["redirect_uri"]:
            return self.send(400, b'{"error":"invalid_grant"}')
        ch = base64.urlsafe_b64encode(hashlib.sha256(f.get("code_verifier", "").encode()).digest()).rstrip(b"=").decode()
        if ch != c["challenge"]:
            return self.send(400, b'{"error":"invalid_grant","error_description":"PKCE"}')
        u = c["user"]
        now = int(time.time())
        claims = {"iss": u.get("iss", ISSUER), "aud": u.get("aud", CLIENT_ID), "exp": now + u.get("ttl", 3600), "iat": now,
                  "token_use": "id", "nonce": c["nonce"], "sub": u["username"], "cognito:username": u["username"],
                  "email": u["email"], "email_verified": u.get("email_verified", True), "cognito:groups": u.get("groups", [])}
        tok = b64({"alg": "RS256", "kid": "test"}) + "." + b64(claims) + ".c2lnbmF0dXJl"
        self.send(200, json.dumps({"id_token": tok, "access_token": "at", "token_type": "Bearer", "expires_in": 3600}).encode())


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
