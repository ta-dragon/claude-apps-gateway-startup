# 単体テスト: トップ画面（/api/dashboard）の集計
import os, sys, tempfile, datetime as dt
work = tempfile.mkdtemp()
os.environ.update(GATEWAY_DIR=os.path.join(work, "gw"), CONSOLE_DATA_DIR=os.path.join(work, "data"), AWS_REGION="ap-northeast-1")
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import console as C

P = F = 0
def ok(cond, name):
    global P, F
    print(("PASS " if cond else "FAIL ") + name); P += bool(cond); F += (not cond)

# 2026-12-09（水）。今週は 12/7（月）から、今月は 12/1 から。30日前は 11/10
NOW = dt.datetime(2026, 12, 9, 5, 0, tzinfo=dt.timezone.utc)
orig_ps = C.period_starts
C.period_starts = lambda now=None: orig_ps(NOW)

users = [
    {"username": "a", "sub": "s-a", "email": "a@x.jp", "enabled": True, "status": "CONFIRMED", "groups": ["g1"], "tags": ["tag-dev"]},
    {"username": "b", "sub": "s-b", "email": "b@x.jp", "enabled": True, "status": "FORCE_CHANGE_PASSWORD", "groups": [], "tags": []},
    {"username": "c", "sub": "s-c", "email": "c@x.jp", "enabled": False, "status": "CONFIRMED", "groups": ["g1", "g2"], "tags": ["tag-dev", "tag-dev-1"]},
]
C.users_with_groups = lambda: ([dict(u) for u in users], [{"name": "g1", "description": ""}, {"name": "g2", "description": ""}])
C.list_tags = lambda: [{"name": "tag-dev", "label": "開発部", "parent": None, "budget": "1000"},
                       {"name": "tag-dev-1", "label": "一課", "parent": "tag-dev", "budget": None}]
C.group_usage = lambda: {"g1": {"monthly": 500.0}, "tag-dev": {"monthly": 900.0}, "": {"monthly": 5.0}}
C.all_limits = lambda: [{"scope": {"type": "organization"}, "period": "monthly", "amount": "2000"},
                        {"scope": {"type": "user", "user_id": "s-a"}, "period": "daily", "amount": "100"}]
C.effective_for = lambda subs: [
    {"scope": {"user_id": "s-a"}, "period": "daily", "amount": "100", "period_to_date_spend": "85", "source": {"type": "user"}},
    {"scope": {"user_id": "s-a"}, "period": "monthly", "amount": "2000", "period_to_date_spend": "600", "source": {"type": "organization"}},
    {"scope": {"user_id": "s-c"}, "period": "monthly", "amount": "500", "period_to_date_spend": "510", "source": {"type": "organization"}},
    {"scope": {"user_id": "s-b"}, "period": "monthly", "amount": None, "period_to_date_spend": "999"},
    {"scope": {"user_id": "s-b"}, "period": "daily", "amount": "0", "period_to_date_spend": "0"},
    {"scope": {"user_id": "s-zz"}, "period": "daily", "amount": "10", "period_to_date_spend": "10"},
]
calls = []
def fake_cost(start, end, group_by=None, bucket=None):
    calls.append((start, end, group_by, bucket))
    if bucket == "1d":
        day = lambda d, c: {"starting_at": f"{d}T00:00:00Z", "cost": {"amount": str(c)}}
        # 同じ日に複数行あれば足す。利用のない日は行がない
        return [day("2026-11-10", 10), day("2026-11-30", 40), day("2026-12-01", 100), day("2026-12-06", 30),
                day("2026-12-07", 7), day("2026-12-09", 20), day("2026-12-09", 5)], "2026-12-09T04:55:00Z"
    if group_by == "actor":
        a = lambda e, c, deleted=False: {"group": {"actor": {"email_address": e, "user_id": e, "deleted": deleted}}, "cost": {"amount": str(c)}}
        rows = [a(f"u{i}@x.jp", i) for i in range(1, 10)] + [a("zero@x.jp", 0), a("gone@x.jp", 50, True)]
        return rows, None
    return [], None
C.cost_report = fake_cost

d = C.api_dashboard()
print("== 日ごとの利用額と合計")
daily = d["daily"]
ok(daily[0]["date"] == "2026-11-10" and daily[-1]["date"] == "2026-12-09", "30日前から今日まで")
ok(len(daily) == 30, "30日分ある（利用のない日も 0 で埋める）")
ok(dict((x["date"], x["cents"]) for x in daily)["2026-12-09"] == 25, "同じ日の行は足す")
ok(dict((x["date"], x["cents"]) for x in daily)["2026-12-02"] == 0, "利用のない日は 0")
ok(d["totals"]["daily"] == 25, "今日の合計")
ok(d["totals"]["weekly"] == 32, "今週（月曜から）の合計")
ok(d["totals"]["monthly"] == 162, "今月（1日から）の合計。先月分は入れない")
day_call = [c for c in calls if c[3] == "1d"][0]
ok(day_call[0] == "2026-11-10T00:00:00Z" and day_call[1] == "2026-12-10T00:00:00Z", "日ごとの問い合わせは30日前から明日の0時まで")

print("== 31日ある月の末日は1日から出す")
calls.clear()
C.period_starts = lambda now=None: orig_ps(dt.datetime(2026, 12, 31, 1, tzinfo=dt.timezone.utc))
d31 = C.api_dashboard()
ok(d31["daily"][0]["date"] == "2026-12-01" and len(d31["daily"]) == 31, "31日の月は1日から31日分")
C.period_starts = lambda now=None: orig_ps(NOW)

print("== よく使った人")
top = d["topUsers"]
ok(len(top) == 8, "8人まで")
ok(top[0]["email"] == "gone@x.jp" and top[0]["deleted"] is True, "削除済みの人も金額順に入る")
ok([x["cents"] for x in top] == sorted([x["cents"] for x in top], reverse=True), "金額の多い順")
ok(all(x["email"] != "zero@x.jp" for x in top), "0 円の人は入れない")
ok(d["users"]["activeMonth"] == 10, "今月使った人は 0 円の人を除いた人数")

print("== 上限の 80% 以上")
near = d["nearLimit"]
ok([(x["email"], x["period"], x["pct"]) for x in near] == [("c@x.jp", "monthly", 102), ("a@x.jp", "daily", 85)], "80% 以上だけを、割合の高い順に")
ok(near[0]["sub"] == "s-c", "上限の画面に移るための sub を返す")
ok(all(x["email"] != "b@x.jp" for x in near), "上限なし・0 円の上限は入れない")

print("== 人数・グループ・部署・全社の既定値")
u = d["users"]
ok((u["total"], u["enabled"], u["invited"], u["disabled"], u["noGroup"]) == (3, 1, 1, 1, 1), "登録・有効・招待中・無効・グループなしの人数")
g = {x["name"]: x for x in d["groups"]}
ok(g["g1"]["members"] == 2 and g["g2"]["members"] == 1, "グループの人数")
ok(g["g1"]["usage"] == {"monthly": 500.0} and g["g2"]["usage"] == {}, "グループの利用額")
t = {x["name"]: x for x in d["tags"]}
ok(t["tag-dev"]["members"] == 2 and t["tag-dev-1"]["members"] == 1, "部署の人数（下の部署の人は上の部署にも数える）")
ok(t["tag-dev"]["usage"]["monthly"] == 900.0 and t["tag-dev"]["budget"] == "1000", "部署の利用額と目安")
ok(d["ungrouped"] == {"monthly": 5.0}, "グループの記録がない利用額")
ok(d["orgLimits"] == {"monthly": "2000"}, "全社の既定値だけを返す")
ok(d["refreshed"] == "2026-12-09T04:55:00Z", "集計時刻")

print(f"== 結果: PASS {P} / FAIL {F}")
