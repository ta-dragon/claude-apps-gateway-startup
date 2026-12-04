"use strict";
// 管理画面の画面側。データは必ず textContent で入れ、innerHTML にはデータを渡さない。

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const PERIODS = ["daily", "weekly", "monthly"];
const PERIOD_JA = { daily: "日", weekly: "週", monthly: "月" };

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(method, path, body) {
  const opt = { method, headers: { "X-Console": "1" }, credentials: "same-origin" };
  if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const r = await fetch("/api/" + path, opt);
  let j = null;
  try { j = await r.json(); } catch { /* テキストの応答 */ }
  if (!r.ok) throw new Error((j && j.error) || `HTTP ${r.status}`);
  return j;
}

let toastTimer;
function toast(msg, kind = "ok") {
  const t = $("#toast");
  t.textContent = msg; t.className = "show " + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ""; }, kind === "err" ? 12000 : 5000);
}
function showWarn(res) { if (res && res.warn && res.warn.length) toast(res.warn.join(" / "), "warn"); }

async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try { return await fn(); } catch (e) { toast(e.message, "err"); } finally { if (btn) btn.disabled = false; }
}

// 確認ダイアログ。body は Node か文字列。OK なら true
function confirmDlg(title, body, okLabel = "OK", danger = false) {
  const d = $("#dlg");
  $("#dlgTitle").textContent = title;
  const b = $("#dlgBody"); b.replaceChildren(typeof body === "string" ? h("p", {}, body) : body);
  const ok = $("#dlgOk"); ok.textContent = okLabel; ok.className = danger ? "danger" : "";
  d.returnValue = "";
  d.showModal();
  return new Promise((res) => d.addEventListener("close", () => res(d.returnValue === "ok"), { once: true }));
}

const usd = (cents) => {
  if (cents === null || cents === undefined || cents === "") return "";
  const n = Number(cents) / 100;
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const limitText = (amount) => amount === null ? "上限なし" : usd(amount);
const dollarsToCents = (v) => {
  const s = String(v).trim();
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) throw new Error("金額はドルで、小数2桁まで入力します");
  const [a, b = ""] = s.split(".");
  return String(Number(a) * 100 + Number((b + "00").slice(0, 2)));
};
const fmtTime = (s) => s ? new Date(s).toLocaleString("ja-JP") : "";

// ---------------------------------------------------------------- 状態
const S = { users: null, groups: null, policies: null, limits: null, tab: "users" };

async function loadPolicies() { S.policies = await api("GET", "policies"); updatePendingDot(); return S.policies; }
function updatePendingDot() { $("#pendingDot").hidden = !(S.policies && S.policies.pending && S.policies.deployed); }

// ---------------------------------------------------------------- タブ
window.addEventListener("hashchange", () => {
  const n = location.hash.slice(1);
  if (n in RENDER && n !== S.tab) showTab(n);
});

function showTab(name) {
  S.tab = name;
  for (const b of $$("#tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === name));
  for (const s of $$(".tab")) s.hidden = s.id !== "tab-" + name;
  location.hash = name;
  RENDER[name]().catch((e) => toast(e.message, "err"));
}

const RENDER = {
  users: renderUsers, groups: renderGroups, models: renderModels,
  report: async () => { if (!$("#reportForm").start.value) setPreset(); },
  limits: renderLimits, apply: renderApply,
};

// ---------------------------------------------------------------- ユーザー
function groupChecks(container, groups, checked = []) {
  container.replaceChildren(...groups.map((g) => h("label", { class: "check" },
    h("input", { type: "checkbox", value: g.name || g, checked: checked.includes(g.name || g) }), " ", g.name || g)));
}

async function renderUsers() {
  $("#userRows").replaceChildren(h("tr", {}, h("td", { colspan: 8, class: "muted" }, "読み込み中…")));
  const data = await api("GET", "users");
  S.users = data;
  groupChecks($("#addUser .groupChecks"), data.groups, data.groups.some((g) => g.name === "claude-standard") ? ["claude-standard"] : []);
  drawUsers();
}

function drawUsers() {
  const f = $("#userFilter").value.trim().toLowerCase();
  const rows = S.users.users.filter((u) => !f || (u.email || "").toLowerCase().includes(f) || u.groups.some((g) => g.toLowerCase().includes(f)));
  if (!rows.length) { $("#userRows").replaceChildren(h("tr", {}, h("td", { colspan: 8, class: "muted" }, "該当するユーザーはいません"))); return; }
  $("#userRows").replaceChildren(...rows.map((u) => {
    const lim = PERIODS.map((p) => {
      const x = u.usage[p];
      if (!x || x.limit === undefined) return "—";
      if (x.limit === null && !x.source) return "なし";
      const src = x.source ? ({ user: "個人", rbac_group: x.source.rbac_group_id, organization: "全社" }[x.source.type] || "") : "";
      return `${limitText(x.limit)}${src ? `（${src}）` : ""}`;
    }).join(" ／ ");
    const status = u.enabled ? (u.status === "FORCE_CHANGE_PASSWORD" ? "招待中" : "有効") : "無効";
    return h("tr", { class: u.enabled ? "" : "off" },
      h("td", {}, u.email || u.username),
      h("td", {}, h("span", { class: "tag " + (u.enabled ? (status === "招待中" ? "wait" : "on") : "offtag") }, status)),
      h("td", {}, u.groups.length ? u.groups.join(", ") : h("span", { class: "muted" }, "なし")),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(u.usage[p] ? u.usage[p].spend : 0))),
      h("td", { class: "small" }, lim),
      h("td", { class: "actions" },
        h("button", { class: "ghost", onclick: () => editUserGroups(u) }, "グループ"),
        h("button", { class: "ghost", onclick: () => gotoLimit("user", u.sub) }, "上限"),
        u.enabled
          ? h("button", { class: "ghost", onclick: (e) => toggleUser(e.target, u, false) }, "無効化")
          : h("button", { class: "ghost", onclick: (e) => toggleUser(e.target, u, true) }, "有効化"),
        h("button", { class: "ghost danger", onclick: (e) => deleteUser(e.target, u) }, "削除")));
  }));
}

async function editUserGroups(u) {
  const box = h("div", { class: "checks" });
  groupChecks(box, S.users.groups, u.groups);
  const body = h("div", {}, h("p", {}, u.email), box,
    h("p", { class: "muted small" }, "どれにも入れないと、基本ポリシー（全員向け）のモデルと上限になります。本人の次のトークン更新（最大1時間）で効きます。"));
  if (!(await confirmDlg("グループを変更", body, "変更"))) return;
  const groups = $$("input:checked", box).map((i) => i.value);
  await guard(null, async () => {
    await api("POST", `users/${encodeURIComponent(u.username)}/groups`, { groups });
    toast(`${u.email} のグループを変更しました`);
    await renderUsers();
  });
}

async function toggleUser(btn, u, enable) {
  if (!enable && !(await confirmDlg("ユーザーを無効化", `${u.email} を無効化し、サインイン中のセッションも取り消します。最大1時間で使えなくなります。`, "無効化", true))) return;
  await guard(btn, async () => {
    const r = await api("POST", `users/${encodeURIComponent(u.username)}/${enable ? "enable" : "disable"}`);
    toast(`${u.email} を${enable ? "有効化" : "無効化"}しました`); showWarn(r);
    await renderUsers();
  });
}

async function deleteUser(btn, u) {
  const body = h("div", {},
    h("p", {}, `${u.email} を Cognito から削除します。元に戻せません。個人の上限も削除します。`),
    h("p", { class: "muted small" }, "一時的に止めたいだけなら「無効化」を使います。これまでの利用額の記録はゲートウェイに残ります。"),
    h("label", {}, "確認のためメールアドレスを入力: ", h("input", { id: "confirmText", autocomplete: "off" })));
  if (!(await confirmDlg("ユーザーを削除", body, "削除", true))) return;
  if ($("#confirmText").value.trim().toLowerCase() !== (u.email || "").toLowerCase()) { toast("メールアドレスが一致しないため、削除しませんでした", "err"); return; }
  await guard(btn, async () => {
    const r = await api("DELETE", `users/${encodeURIComponent(u.username)}`);
    toast(`${u.email} を削除しました`); showWarn(r);
    await renderUsers();
  });
}

$("#addUser").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const groups = $$(".groupChecks input:checked", f).map((i) => i.value);
  await guard($("button[type=submit]", f), async () => {
    const r = await api("POST", "users", { email: f.email.value, groups });
    toast(`${f.email.value} を追加しました。招待メールが届きます`); showWarn(r);
    f.email.value = "";
    await renderUsers();
  });
});
$("#userFilter").addEventListener("input", () => S.users && drawUsers());

// ---------------------------------------------------------------- グループ
function modelsForGroup(pol, g) {
  const hit = pol.policies.find((p) => !p.all && p.groups.includes(g));
  const base = pol.policies[pol.policies.length - 1];
  return hit ? { models: hit.models, via: null } : { models: base ? base.models : [], via: "基本ポリシー" };
}
const modelLabel = (pol, id) => (pol.models.find((m) => m.id === id) || { label: id }).label;

async function renderGroups() {
  $("#groupRows").replaceChildren(h("tr", {}, h("td", { colspan: 9, class: "muted" }, "読み込み中…")));
  const [g, pol, lim] = await Promise.all([api("GET", "groups"), loadPolicies(), api("GET", "limits")]);
  S.groups = g; S.limits = lim;
  $("#addGroup .modelChecks").replaceChildren(...pol.models.map((m) => h("label", { class: "check" }, h("input", { type: "checkbox", value: m.id }), " ", m.label)));
  const rows = g.groups.map((gr) => {
    const mm = modelsForGroup(pol, gr.name);
    const lims = PERIODS.map((p) => {
      const l = lim.limits.find((x) => x.scope.type === "rbac_group" && x.scope.rbac_group_id === gr.name && x.period === p);
      return l ? limitText(l.amount) : "—";
    }).join(" ／ ");
    return h("tr", {},
      h("td", {}, gr.name), h("td", {}, gr.description), h("td", { class: "num" }, gr.members),
      h("td", {}, mm.models.map((m) => modelLabel(pol, m)).join(", "), mm.via ? h("span", { class: "muted small" }, `（${mm.via}）`) : ""),
      h("td", { class: "small" }, lims),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(gr.usage[p] || 0))),
      h("td", { class: "actions" },
        h("button", { class: "ghost", onclick: () => gotoLimit("rbac_group", gr.name) }, "上限"),
        h("button", { class: "ghost danger", onclick: (e) => deleteGroup(e.target, gr) }, "削除")));
  });
  if (Object.keys(g.ungrouped || {}).length) {
    rows.push(h("tr", { class: "muted" }, h("td", {}, "（グループの記録なし）"), h("td", {}), h("td", {}), h("td", {}), h("td", {}),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(g.ungrouped[p] || 0))), h("td", {})));
  }
  $("#groupRows").replaceChildren(...rows);
}

async function deleteGroup(btn, g) {
  const lims = (S.limits ? S.limits.limits : []).filter((l) => l.scope.type === "rbac_group" && l.scope.rbac_group_id === g.name);
  const body = h("div", {}, h("p", {}, `グループ ${g.name} を Cognito から削除します。`),
    lims.length ? h("p", {}, `このグループの上限 ${lims.length} 件も削除します。`) : "",
    h("p", { class: "muted small" }, "メンバーがいるとき、モデル設定や admin_groups で使われているときは削除できません。"));
  if (!(await confirmDlg("グループを削除", body, "削除", true))) return;
  await guard(btn, async () => {
    const r = await api("DELETE", `groups/${encodeURIComponent(g.name)}`);
    toast(`${g.name} を削除しました`); showWarn(r);
    await renderGroups();
  });
}

$("#addGroup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const models = $$(".modelChecks input:checked", f).map((i) => i.value);
  await guard($("button[type=submit]", f), async () => {
    const r = await api("POST", "groups", { name: f.name.value.trim(), description: f.description.value, models: models.length ? models : null });
    toast(`${f.name.value} を追加しました`); showWarn(r);
    f.reset();
    await renderGroups();
  });
});

// ---------------------------------------------------------------- モデル（policies）
let draft = null;

async function renderModels() {
  const pol = await loadPolicies();
  draft = pol.policies.map((p) => ({ src: p.src, all: p.all, groups: [...p.groups], models: [...p.models], otherMatch: p.otherMatch, desktop: p.desktop }));
  drawPolicies();
}

function drawPolicies() {
  const pol = S.policies;
  const msgs = [];
  if (pol.ng.length) msgs.push(h("div", { class: "msg err" }, "テンプレートの問題: ", pol.ng.join(" / ")));
  if (pol.warn.length) msgs.push(h("div", { class: "msg warn" }, pol.warn.join(" / ")));
  msgs.push(h("div", { class: "msg " + (pol.deployed ? (pol.pending ? "warn" : "ok") : "") },
    pol.deployed ? (pol.pending ? "テンプレートに未反映の変更があります。「反映（デプロイ）」で利用者に届けます。" : `反映済みです（${fmtTime(pol.deployedAt)}）。`)
      : "この管理画面からはまだ反映していません。保存したら「反映（デプロイ）」を実行してください。"));
  $("#policyMsgs").replaceChildren(...msgs);
  $("#modelHeads").textContent = "使えるモデル";
  const known = new Set(pol.knownGroups);
  const n = draft.length;
  $("#policyRows").replaceChildren(...draft.map((p, i) => {
    const groupCell = p.all
      ? h("td", {}, h("strong", {}, "上記に当てはまらない全員（基本ポリシー）"), h("div", { class: "muted small" }, "グループ未設定の人もここに入ります。最後から動かせません。"))
      : h("td", {},
        h("input", {
          class: "groups", value: p.groups.join(", "), list: "groupList", placeholder: "claude-sales, claude-dev",
          "aria-label": `${i + 1}行目の対象グループ`,
          oninput: (e) => { p.groups = e.target.value.split(",").map((s) => s.trim()).filter(Boolean); markUnknown(e.target, p, known); updateUnmatched(); },
        }),
        p.otherMatch.length ? h("div", { class: "muted small" }, `グループ以外の条件（${p.otherMatch.join(", ")}）はそのまま残ります`) : "");
    const modelCell = h("td", {}, ...pol.models.map((m) => h("label", { class: "check" },
      h("input", { type: "checkbox", checked: p.models.includes(m.id), onchange: (e) => {
        p.models = pol.models.map((x) => x.id).filter((id) => id === m.id ? e.target.checked : p.models.includes(id));
      } }), " ", m.label)));
    const ctl = p.all ? h("td", {}) : h("td", { class: "actions" },
      h("button", { class: "ghost", type: "button", disabled: i === 0, title: "上へ", onclick: () => { [draft[i - 1], draft[i]] = [draft[i], draft[i - 1]]; drawPolicies(); } }, "↑"),
      h("button", { class: "ghost", type: "button", disabled: i >= n - 2, title: "下へ", onclick: () => { [draft[i + 1], draft[i]] = [draft[i], draft[i + 1]]; drawPolicies(); } }, "↓"),
      h("button", { class: "ghost danger", type: "button", onclick: () => { draft.splice(i, 1); drawPolicies(); } }, "削除"));
    const tr = h("tr", {}, h("td", { class: "num" }, i + 1), groupCell, modelCell, ctl);
    const inp = $("input.groups", tr); if (inp) markUnknown(inp, p, known);
    return tr;
  }));
  let dl = $("#groupList");
  if (!dl) { dl = h("datalist", { id: "groupList" }); document.body.append(dl); }
  dl.replaceChildren(...pol.knownGroups.map((g) => h("option", { value: g })));
  updateUnmatched();
}

function markUnknown(input, p, known) {
  const bad = p.groups.filter((g) => !known.has(g));
  input.classList.toggle("bad", bad.length > 0);
  input.title = bad.length ? `Cognito にないグループ: ${bad.join(", ")}` : "";
}

function updateUnmatched() {
  const covered = new Set(draft.filter((p) => !p.all).flatMap((p) => p.groups));
  const rest = S.policies.knownGroups.filter((g) => !covered.has(g));
  $("#unmatched").textContent = rest.length ? `どの行にもないグループ（基本ポリシーが適用されます）: ${rest.join(", ")}` : "Cognito のグループはすべてどれかの行に入っています。";
}

$("#addPolicy").addEventListener("click", () => {
  const base = draft[draft.length - 1];
  draft.splice(draft.length - 1, 0, { src: null, all: false, groups: [], models: [...(base ? base.models : [])], otherMatch: [], desktop: false });
  drawPolicies();
  const ins = $$("#policyRows input.groups"); if (ins.length) ins[ins.length - 1].focus();
});
$("#resetPolicies").addEventListener("click", () => renderModels().catch((e) => toast(e.message, "err")));
$("#savePolicies").addEventListener("click", async (e) => {
  const known = new Set(S.policies.knownGroups);
  const unknown = [...new Set(draft.flatMap((p) => p.groups).filter((g) => !known.has(g)))];
  const body = h("div", {}, h("p", {}, "次の内容で gateway.yaml.template を書き換えます。利用者に届くのは「反映（デプロイ）」のあとです。"),
    h("ol", {}, ...draft.map((p) => h("li", {}, `${p.all ? "上記以外の全員" : p.groups.join(", ") || "（グループ未入力）"}: ${p.models.map((m) => modelLabel(S.policies, m)).join(", ") || "（モデルなし）"}`))),
    unknown.length ? h("p", { class: "msg warn" }, `Cognito にないグループがあります: ${unknown.join(", ")}（綴りを確認します。これから作るグループならこのままで構いません）`) : "");
  if (!(await confirmDlg("モデル設定を保存", body, "保存"))) return;
  await guard(e.target, async () => {
    const r = await api("POST", "policies", { etag: S.policies.etag, policies: draft.map((p) => ({ src: p.src, groups: p.groups, models: p.models })) });
    toast("テンプレートに保存しました。「反映（デプロイ）」で利用者に届けます"); showWarn(r);
    await renderModels();
  });
});

// ---------------------------------------------------------------- 利用料
const iso = (d) => d.toISOString().slice(0, 10);
function setPreset() {
  const f = $("#reportForm");
  const now = new Date();
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  const p = f.preset.value;
  if (p === "custom") return;
  let s, e;
  if (p === "thisMonth") { s = new Date(Date.UTC(y, m, 1)); e = new Date(Date.UTC(y, m + 1, 1)); }
  if (p === "lastMonth") { s = new Date(Date.UTC(y, m - 1, 1)); e = new Date(Date.UTC(y, m, 1)); }
  if (p === "last7") { s = new Date(Date.UTC(y, m, d - 6)); e = new Date(Date.UTC(y, m, d + 1)); }
  f.start.value = iso(s); f.end.value = iso(e);
}
$("#reportForm").preset.addEventListener("change", setPreset);
for (const n of ["start", "end"]) $("#reportForm")[n].addEventListener("input", () => { $("#reportForm").preset.value = "custom"; });

let lastReport = null;
$("#reportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  await guard($("button[type=submit]", f), async () => {
    const q = new URLSearchParams({ by: f.by.value, start: f.start.value, end: f.end.value });
    const r = await api("GET", "report?" + q);
    const byUser = f.by.value === "actor";
    lastReport = { ...r, byUser, start: f.start.value, end: f.end.value };
    $("#reportHead").replaceChildren(h("tr", {}, byUser ? [h("th", {}, "メールアドレス"), h("th", {}, "名前")] : [h("th", {}, "グループ")], h("th", { class: "num" }, "利用額")));
    const total = r.rows.reduce((a, x) => a + x.cents, 0);
    $("#reportRows").replaceChildren(...(r.rows.length ? r.rows.map((x) => h("tr", {},
      byUser ? [h("td", {}, x.email || x.user), h("td", {}, x.name || "")] : [h("td", {}, x.group || "（グループの記録なし）")],
      h("td", { class: "num" }, usd(x.cents)))) : [h("tr", {}, h("td", { colspan: 3, class: "muted" }, "この期間の利用はありません"))]));
    $("#reportFoot").replaceChildren(byUser ? h("tr", {}, h("th", { colspan: 2 }, "合計"), h("th", { class: "num" }, usd(total))) : h("tr", {}, h("th", {}, "合計（複数所属の人は重複して数えます）"), h("th", { class: "num" }, usd(total))));
    $("#reportInfo").textContent = `${f.start.value} 〜 ${f.end.value}（終了日を含まない、UTC） / ${r.rows.length} 行 / 集計時刻 ${fmtTime(r.refreshed)}`;
    $("#csv").disabled = false;
  });
});
$("#csv").addEventListener("click", () => {
  if (!lastReport) return;
  const q = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const head = lastReport.byUser ? "email,name,user_id,usd" : "group,usd";
  const lines = lastReport.rows.map((x) => lastReport.byUser
    ? [q(x.email), q(x.name), q(x.user), (x.cents / 100).toFixed(2)].join(",")
    : [q(x.group || ""), (x.cents / 100).toFixed(2)].join(","));
  const blob = new Blob(["﻿" + [head, ...lines].join("\r\n") + "\r\n"], { type: "text/csv" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `usage-${lastReport.byUser ? "users" : "groups"}-${lastReport.start}_${lastReport.end}.csv` });
  document.body.append(a); a.click(); a.remove();
});

// ---------------------------------------------------------------- 利用上限
let pendingLimitTarget = null;
function gotoLimit(type, target) { pendingLimitTarget = { type, target }; showTab("limits"); }

async function renderLimits() {
  $("#limitRows").replaceChildren(h("tr", {}, h("td", { colspan: 6, class: "muted" }, "読み込み中…")));
  S.limits = await api("GET", "limits");
  const f = $("#limitForm");
  if (pendingLimitTarget) { f.type.value = pendingLimitTarget.type; }
  fillLimitTargets();
  if (pendingLimitTarget) { f.target.value = pendingLimitTarget.target; pendingLimitTarget = null; f.dollars.focus(); }
  drawLimits();
}

function fillLimitTargets() {
  const f = $("#limitForm");
  const t = f.type.value;
  $("#limitTarget").hidden = t === "organization";
  $("#limitTarget").firstChild.textContent = t === "user" ? "ユーザー " : "グループ ";
  const opts = t === "user" ? S.limits.users.map((u) => h("option", { value: u.sub }, u.email || u.sub))
    : S.limits.groups.map((g) => h("option", { value: g }, g));
  f.target.replaceChildren(...opts);
}

const scopeName = (l) => l.scope.type === "organization" ? "全社の既定値" : l.scope.type === "rbac_group" ? l.scope.rbac_group_id : (l.email || `削除済み？ ${l.scope.user_id}`);
const scopeType = (l) => ({ organization: "全社", rbac_group: "グループ", user: "ユーザー" })[l.scope.type];

function drawLimits() {
  const f = $("#limitFilter").value.trim().toLowerCase();
  const order = { organization: 0, rbac_group: 1, user: 2 };
  const rows = S.limits.limits.filter((l) => !f || scopeName(l).toLowerCase().includes(f))
    .sort((a, b) => order[a.scope.type] - order[b.scope.type] || scopeName(a).localeCompare(scopeName(b)) || PERIODS.indexOf(a.period) - PERIODS.indexOf(b.period));
  $("#limitRows").replaceChildren(...(rows.length ? rows.map((l) => h("tr", {},
    h("td", {}, scopeType(l)), h("td", {}, scopeName(l)), h("td", {}, PERIOD_JA[l.period]),
    h("td", { class: "num" }, limitText(l.amount)), h("td", { class: "small" }, fmtTime(l.updated_at)),
    h("td", { class: "actions" }, h("button", { class: "ghost danger", onclick: (e) => deleteLimit(e.target, l) }, "削除")))) :
    [h("tr", {}, h("td", { colspan: 6, class: "muted" }, "上限は登録されていません"))]));
}

async function deleteLimit(btn, l) {
  if (!(await confirmDlg("上限を削除", `${scopeType(l)} ${scopeName(l)} の${PERIOD_JA[l.period]}の上限（${limitText(l.amount)}）を削除します。次の順位の上限がすぐに効きます。`, "削除", true))) return;
  await guard(btn, async () => {
    await api("DELETE", `limits/${encodeURIComponent(l.id)}`);
    toast("上限を削除しました");
    await renderLimits();
  });
}

$("#limitForm").type.addEventListener("change", fillLimitTargets);
$("#limitForm").unlimited.addEventListener("change", (e) => { $("#limitForm").dollars.disabled = e.target.checked; });
$("#limitFilter").addEventListener("input", () => S.limits && drawLimits());
$("#limitForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  await guard($("button[type=submit]", f), async () => {
    const type = f.type.value;
    const scope = type === "organization" ? { type } : type === "user" ? { type, user_id: f.target.value } : { type, rbac_group_id: f.target.value };
    if (type !== "organization" && !f.target.value) throw new Error("対象を選んでください");
    const amount = f.unlimited.checked ? null : dollarsToCents(f.dollars.value);
    const who = type === "organization" ? "全社の既定値" : f.target.selectedOptions[0].textContent;
    const ok = await confirmDlg("上限を設定", `${who} の${PERIOD_JA[f.period.value]}の上限を ${limitText(amount)} にします。すぐに効きます。`, "設定");
    if (!ok) return;
    await api("POST", "limits", { scope, period: f.period.value, amount });
    toast("上限を設定しました");
    f.dollars.value = "";
    await renderLimits();
  });
});

// ---------------------------------------------------------------- 反映
let applyNext = 0, applyTimer = null;
async function renderApply() {
  const pol = await loadPolicies();
  $("#applyInfo").textContent = pol.deployed
    ? (pol.pending ? `未反映の変更があります（前回の反映: ${fmtTime(pol.deployedAt)}）。` : `テンプレートは反映済みです（${fmtTime(pol.deployedAt)}）。`)
    : "この管理画面からはまだ反映していません。";
  applyNext = 0; $("#applyLog").textContent = "";
  await pollApply();
}
async function pollApply() {
  clearTimeout(applyTimer);
  const r = await api("GET", "apply?since=" + applyNext);
  if (r.lines.length) {
    const pre = $("#applyLog");
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.append(r.lines.join("\n") + "\n");
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }
  applyNext = r.next;
  const label = { idle: "", running: "実行中…", ok: "完了しました", ng: "失敗しました（ログを確認）" }[r.state];
  $("#applyState").textContent = label + (r.logfile ? `　ログ: ${r.logfile}` : "");
  $("#applyState").className = "state " + r.state;
  $("#applyBtn").disabled = r.state === "running";
  if (r.state === "running") applyTimer = setTimeout(() => pollApply().catch((e) => toast(e.message, "err")), 2000);
  else if (r.state !== "idle") loadPolicies().then(() => { if (S.tab === "apply") $("#applyInfo").textContent = S.policies.pending ? "未反映の変更があります。" : `テンプレートは反映済みです（${fmtTime(S.policies.deployedAt)}）。`; }).catch(() => {});
}
$("#applyBtn").addEventListener("click", async (e) => {
  if (!(await confirmDlg("反映する", "stamp-config.sh で組み立てて検査し、通れば ./scripts/deploy.sh を実行します（10〜15分）。実行中はモデル設定を変えても今回の反映には含まれません。", "反映する"))) return;
  await guard(e.target, async () => {
    await api("POST", "apply");
    applyNext = 0; $("#applyLog").textContent = "";
    await pollApply();
  });
});

// ---------------------------------------------------------------- 起動
for (const b of $$("#tabs button")) b.addEventListener("click", () => showTab(b.dataset.tab));
for (const b of $$("[data-reload]")) b.addEventListener("click", () => RENDER[b.dataset.reload]().catch((e) => toast(e.message, "err")));
api("GET", "status").then((s) => { $("#env").textContent = `ユーザープール ${s.pool} ／ ${s.gw} ／ ${s.region}`; }).catch((e) => toast(e.message, "err"));
loadPolicies().catch(() => {});
showTab((location.hash || "#users").slice(1) in RENDER ? location.hash.slice(1) || "users" : "users");
