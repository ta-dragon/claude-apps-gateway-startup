"use strict";
// 管理画面の画面側。データは必ず textContent で入れ、innerHTML にはデータを渡さない。

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const PERIODS = ["daily", "weekly", "monthly"];
const PERIOD_JA = { daily: "日", weekly: "週", monthly: "月" };
const TABS = ["users", "groups", "models", "report", "limits", "apply"];

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false && c !== "") el.append(c instanceof Node ? c : String(c));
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

// ---------------------------------------------------------------- 通知
// 成功は数秒で消える通知。失敗は閉じるまで残る（タブを移ると消える）。
let toastTimer;
function toast(msg, kind = "ok") {
  if (kind === "err") return showError(msg);
  const t = $("#toast");
  t.textContent = msg; t.className = "show " + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ""; }, kind === "warn" ? 9000 : 5000);
}
function showError(msg) { $("#alertText").textContent = msg; $("#alert").hidden = false; }
function clearError() { $("#alert").hidden = true; }
$("#alertClose").addEventListener("click", clearError);
function showWarn(res) { if (res && res.warn && res.warn.length) toast(res.warn.join(" / "), "warn"); }

async function guard(btn, fn) {
  if (btn) btn.disabled = true;
  try { clearError(); return await fn(); } catch (e) { showError(e.message); } finally { if (btn) btn.disabled = false; }
}

// 入力欄の下にエラーを出す
function fieldError(input, msg) {
  const label = input.closest("label") || input.parentElement;
  let el = $(".ferr", label);
  if (!msg) { input.removeAttribute("aria-invalid"); if (el) el.remove(); return; }
  if (!el) { el = h("span", { class: "ferr", id: input.name + "-err" }); label.append(el); }
  el.textContent = msg;
  input.setAttribute("aria-invalid", "true");
  input.setAttribute("aria-errormessage", el.id);
  input.focus();
}

// 確認ダイアログ。requireText を渡すと、その文字列を入力するまで OK を押せない
function confirmDlg(title, body, okLabel = "OK", { danger = false, requireText = null } = {}) {
  const d = $("#dlg");
  $("#dlgTitle").textContent = title;
  const b = $("#dlgBody");
  b.replaceChildren(typeof body === "string" ? h("p", {}, body) : body);
  const ok = $("#dlgOk");
  ok.textContent = okLabel; ok.className = danger ? "danger" : ""; ok.disabled = false;
  if (requireText) {
    const inp = h("input", { autocomplete: "off", "aria-describedby": "dlgReqHint", spellcheck: "false" });
    const hint = h("span", { id: "dlgReqHint", class: "muted small" }, `確認のため ${requireText} と入力します`);
    const sync = () => { ok.disabled = inp.value.trim().toLowerCase() !== requireText.toLowerCase(); };
    inp.addEventListener("input", sync);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (!ok.disabled) ok.click(); } });
    b.append(h("label", { class: "confirm" }, hint, inp));
    sync();
    setTimeout(() => inp.focus(), 0);
  }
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
function dollarsToCents(s) {
  s = String(s).trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return null;
  const [a, b = ""] = s.split(".");
  return String(Number(a) * 100 + Number((b + "00").slice(0, 2)));
}
const fmtTime = (s) => s ? new Date(s).toLocaleString("ja-JP") : "";

// ---------------------------------------------------------------- 状態
const S = {
  tab: null, status: null, users: null, groups: null, policies: null, limits: null,
  draft: null, draftBase: null, draftEtag: null, apply: { state: "idle" }, userSort: null, reportDone: false,
};
const adminGroups = () => new Set((S.policies && S.policies.adminGroups) || []);
const groupLabel = (g) => adminGroups().has(g) ? [g, h("span", { class: "tag admin" }, "管理者権限")] : [g];

async function loadPolicies() {
  S.policies = await api("GET", "policies");
  // 下書きは、変更がないときだけサーバーの内容で作り直す
  if (!isDirty()) resetDraft();
  updateChrome();
  return S.policies;
}

function resetDraft() {
  const toDraft = (p) => ({ src: p.src, all: p.all, groups: [...p.groups], models: [...p.models], otherMatch: p.otherMatch });
  S.draft = S.policies.policies.map(toDraft);
  S.draftBase = S.policies.policies.map(toDraft);
  S.draftEtag = S.policies.etag;
}
const keyOf = (d) => JSON.stringify((d || []).map((p) => [p.src, p.groups, p.models]));
const isDirty = () => !!S.draft && keyOf(S.draft) !== keyOf(S.draftBase);

window.addEventListener("beforeunload", (e) => { if (isDirty()) { e.preventDefault(); e.returnValue = ""; } });

// ヘッダーの状態表示とタブの印
function updateChrome() {
  const dirty = isDirty();
  $("#dirtyMark").hidden = !dirty;
  const running = S.apply.state === "running";
  const pending = S.policies && S.policies.pending;
  const am = $("#applyMark");
  am.hidden = !(running || pending);
  am.textContent = running ? "実行中" : "未反映";
  am.className = "mark " + (running ? "run" : "");
  const chip = $("#statusChip");
  let text = null, go = null, cls = "chip";
  if (running) { text = "反映を実行中…"; go = "apply"; cls += " run"; }
  else if (dirty) { text = "モデル設定に未保存の変更があります"; go = "models"; cls += " warn"; }
  else if (pending) { text = S.policies.deployed ? "保存済みで未反映の変更があります" : "反映の記録がありません"; go = "apply"; cls += " warn"; }
  chip.hidden = !text;
  if (text) { chip.textContent = text; chip.className = cls; chip.onclick = () => showTab(go); }
}

// ---------------------------------------------------------------- タブ（矢印キーで移動できる）
window.addEventListener("hashchange", () => {
  const n = location.hash.slice(1);
  if (TABS.includes(n) && n !== S.tab) showTab(n);
});
$("#tabs").addEventListener("keydown", (e) => {
  const i = TABS.indexOf(S.tab);
  let n = null;
  if (e.key === "ArrowRight") n = TABS[(i + 1) % TABS.length];
  if (e.key === "ArrowLeft") n = TABS[(i + TABS.length - 1) % TABS.length];
  if (e.key === "Home") n = TABS[0];
  if (e.key === "End") n = TABS[TABS.length - 1];
  if (n) { e.preventDefault(); showTab(n); $(`#t-${n}`).focus(); }
});

function showTab(name) {
  S.tab = name;
  clearError();
  for (const b of $$("#tabs [role=tab]")) {
    const on = b.dataset.tab === name;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  for (const s of $$(".tab")) s.hidden = s.id !== "tab-" + name;
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
  RENDER[name]().catch((e) => showError(e.message));
}

const RENDER = {
  users: renderUsers, groups: renderGroups, models: renderModels, report: renderReport,
  limits: renderLimits, apply: renderApply,
};

// ---------------------------------------------------------------- ユーザー
function groupChecks(container, groups, checked = []) {
  container.replaceChildren(...groups.map((g) => {
    const name = g.name || g;
    return h("label", { class: "check" }, h("input", { type: "checkbox", value: name, checked: checked.includes(name) }), " ", ...groupLabel(name));
  }));
}

function loadingRow(tbody, cols) { tbody.replaceChildren(h("tr", {}, h("td", { colspan: cols, class: "muted" }, "読み込み中…"))); }

async function renderUsers() {
  loadingRow($("#userRows"), 8);
  const [data] = await Promise.all([api("GET", "users"), S.policies ? null : loadPolicies()]);
  S.users = data;
  groupChecks($("#addUser .groupChecks"), data.groups, data.groups.some((g) => g.name === "claude-standard") ? ["claude-standard"] : []);
  drawUsers();
}

function effLimitText(x) {
  if (!x || x.limit === undefined) return "—";
  if (x.limit === null && !x.source) return "上限なし";
  const src = x.source ? ({ user: "個人", rbac_group: x.source.rbac_group_id, organization: "全社" }[x.source.type] || "") : "";
  return `${limitText(x.limit)}${src ? `（${src}）` : ""}`;
}

function drawUsers() {
  const f = $("#userFilter").value.trim().toLowerCase();
  let rows = S.users.users.filter((u) => !f || (u.email || "").toLowerCase().includes(f) || u.groups.some((g) => g.toLowerCase().includes(f)));
  if (S.userSort) {
    const sp = (u) => Number(u.usage[S.userSort] ? u.usage[S.userSort].spend : 0);
    rows = [...rows].sort((a, b) => sp(b) - sp(a));
  }
  for (const th of $$("#userTable th[aria-sort]")) th.setAttribute("aria-sort", $("button", th).dataset.sort === S.userSort ? "descending" : "none");
  if (!rows.length) {
    $("#userRows").replaceChildren(h("tr", {}, h("td", { colspan: 8, class: "empty" },
      f ? "条件に合うユーザーはいません。絞り込みを変えてください。" : "ユーザーがいません。「ユーザーを追加」から登録します。")));
    return;
  }
  $("#userRows").replaceChildren(...rows.map((u) => {
    const who = u.email || u.username;
    const status = u.enabled ? (u.status === "FORCE_CHANGE_PASSWORD" ? "招待中" : "有効") : "無効";
    return h("tr", { class: u.enabled ? "" : "off" },
      h("td", { class: "strong" }, who),
      h("td", {}, h("span", { class: "tag " + (u.enabled ? (status === "招待中" ? "wait" : "on") : "offtag") }, status)),
      h("td", {}, u.groups.length ? u.groups.flatMap((g, i) => [i ? ", " : "", ...groupLabel(g)]) : h("span", { class: "muted" }, "なし（基本ポリシー）")),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(u.usage[p] ? u.usage[p].spend : 0))),
      h("td", { class: "small" }, PERIODS.map((p) => effLimitText(u.usage[p])).join(" ／ ")),
      h("td", { class: "actions" },
        h("button", { class: "ghost", type: "button", "aria-label": `${who} のグループを変更`, onclick: () => editUserGroups(u) }, "グループ"),
        h("button", { class: "ghost", type: "button", "aria-label": `${who} の上限を設定`, onclick: () => gotoLimit("user", u.sub) }, "上限"),
        u.enabled
          ? h("button", { class: "ghost", type: "button", "aria-label": `${who} を無効化`, onclick: (e) => toggleUser(e.currentTarget, u, false) }, "無効化")
          : h("button", { class: "ghost", type: "button", "aria-label": `${who} を有効化`, onclick: (e) => toggleUser(e.currentTarget, u, true) }, "有効化"),
        h("button", { class: "ghost danger", type: "button", "aria-label": `${who} を削除`, onclick: (e) => deleteUser(e.currentTarget, u) }, "削除")));
  }));
}

for (const b of $$("#userTable .sort")) b.addEventListener("click", () => { S.userSort = S.userSort === b.dataset.sort ? null : b.dataset.sort; drawUsers(); });

// 管理者グループに新しく入れるときは、はっきり確認する
async function confirmAdminGrant(email, before, after) {
  const added = after.filter((g) => adminGroups().has(g) && !before.includes(g));
  if (!added.length) return true;
  return confirmDlg("管理者権限を付けます", `${email} を ${added.join(", ")} に入れます。このグループの人は管理 API で利用上限を変更できます。よろしいですか。`, "管理者権限を付ける", { danger: true });
}

async function editUserGroups(u) {
  const box = h("div", { class: "checks" });
  groupChecks(box, S.users.groups, u.groups);
  const body = h("div", {}, h("p", { class: "strong" }, u.email), box,
    h("p", { class: "muted small" }, "どれにも入れないと、基本ポリシーのモデルと全社の上限になります。本人の次のトークン更新（最大1時間）で効きます。"));
  if (!(await confirmDlg("グループを変更", body, "変更"))) return;
  const groups = $$("input:checked", box).map((i) => i.value);
  if (!(await confirmAdminGrant(u.email, u.groups, groups))) return;
  await guard(null, async () => {
    await api("POST", `users/${encodeURIComponent(u.username)}/groups`, { groups });
    toast(`${u.email} のグループを変更しました`);
    await renderUsers();
  });
}

async function toggleUser(btn, u, enable) {
  if (!enable && !(await confirmDlg("ユーザーを無効化", `${u.email} を無効化し、サインイン中のセッションも取り消します。最大1時間で使えなくなります。「有効化」で元に戻せます。`, "無効化", { danger: true }))) return;
  await guard(btn, async () => {
    const r = await api("POST", `users/${encodeURIComponent(u.username)}/${enable ? "enable" : "disable"}`);
    toast(`${u.email} を${enable ? "有効化" : "無効化"}しました`); showWarn(r);
    await renderUsers();
  });
}

async function deleteUser(btn, u) {
  const body = h("div", {},
    h("p", {}, `${u.email} を Cognito から削除します。元に戻せません。この人の個人の上限も削除します。`),
    h("p", { class: "muted small" }, "一時的に止めたいだけなら「無効化」を使います。これまでの利用額の記録はゲートウェイに残ります。"));
  if (!(await confirmDlg("ユーザーを削除", body, "削除する", { danger: true, requireText: u.email }))) return;
  await guard(btn, async () => {
    const r = await api("DELETE", `users/${encodeURIComponent(u.username)}`);
    toast(`${u.email} を削除しました`); showWarn(r);
    await renderUsers();
  });
}

$("#addUser").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const email = f.email.value.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { fieldError(f.email, "メールアドレスの形で入力します（例: yamada@example.co.jp）"); return; }
  fieldError(f.email, null);
  const groups = $$(".groupChecks input:checked", f).map((i) => i.value);
  if (!(await confirmAdminGrant(email, [], groups))) return;
  await guard($("button[type=submit]", f), async () => {
    const r = await api("POST", "users", { email, groups });
    toast(`${email} を追加しました。招待メールが届きます`); showWarn(r);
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
const modelLabel = (id) => ((S.policies && S.policies.models.find((m) => m.id === id)) || { label: id }).label;

async function renderGroups() {
  loadingRow($("#groupRows"), 9);
  const [g, pol, lim] = await Promise.all([api("GET", "groups"), loadPolicies(), api("GET", "limits")]);
  S.groups = g; S.limits = lim;
  const mc = $("#addGroup .modelChecks");
  if (!mc.children.length) mc.replaceChildren(...pol.models.map((m) => h("label", { class: "check" }, h("input", { type: "checkbox", value: m.id }), " ", m.label)));
  const rows = g.groups.map((gr) => {
    const mm = modelsForGroup(pol, gr.name);
    const lims = PERIODS.map((p) => {
      const l = lim.limits.find((x) => x.scope.type === "rbac_group" && x.scope.rbac_group_id === gr.name && x.period === p);
      return l ? limitText(l.amount) : "—";
    }).join(" ／ ");
    const usedIn = pol.policies.some((p) => p.groups.includes(gr.name));
    const block = gr.members > 0 ? `所属 ${gr.members} 人` : usedIn ? "モデル設定で使用中" : adminGroups().has(gr.name) ? "管理者グループ" : null;
    return h("tr", {},
      h("td", { class: "strong" }, ...groupLabel(gr.name)), h("td", {}, gr.description), h("td", { class: "num" }, gr.members),
      h("td", {}, mm.models.map(modelLabel).join(", "), mm.via ? h("span", { class: "muted small" }, `（${mm.via}）`) : ""),
      h("td", { class: "small" }, lims),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(gr.usage[p] || 0))),
      h("td", { class: "actions" },
        h("button", { class: "ghost", type: "button", "aria-label": `${gr.name} の上限を設定`, onclick: () => gotoLimit("rbac_group", gr.name) }, "上限"),
        block ? h("span", { class: "blocked", title: "削除するには先にこれを解消します" }, `削除不可：${block}`)
          : h("button", { class: "ghost danger", type: "button", "aria-label": `${gr.name} を削除`, onclick: (e) => deleteGroup(e.currentTarget, gr) }, "削除")));
  });
  if (Object.keys(g.ungrouped || {}).length) {
    rows.push(h("tr", { class: "muted" }, h("td", {}, "グループの記録なし"), h("td", {}), h("td", {}), h("td", {}), h("td", {}),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(g.ungrouped[p] || 0))), h("td", {})));
  }
  $("#groupRows").replaceChildren(...(rows.length ? rows : [h("tr", {}, h("td", { colspan: 9, class: "empty" }, "グループがありません。「グループを追加」から作ります。"))]));
}

async function deleteGroup(btn, g) {
  const lims = (S.limits ? S.limits.limits : []).filter((l) => l.scope.type === "rbac_group" && l.scope.rbac_group_id === g.name);
  const body = h("div", {}, h("p", {}, `グループ ${g.name} を Cognito から削除します。元に戻せません。`),
    lims.length ? h("p", {}, `このグループの上限 ${lims.length} 件も削除します。`) : "");
  if (!(await confirmDlg("グループを削除", body, "削除する", { danger: true, requireText: g.name }))) return;
  await guard(btn, async () => {
    const r = await api("DELETE", `groups/${encodeURIComponent(g.name)}`);
    toast(`${g.name} を削除しました`); showWarn(r);
    await renderGroups();
  });
}

$("#addGroup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const name = f.name.value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) { fieldError(f.name, "英数字で始め、英数字と . _ - だけを使います（64文字以内）"); return; }
  fieldError(f.name, null);
  const models = $$(".modelChecks input:checked", f).map((i) => i.value);
  await guard($("button[type=submit]", f), async () => {
    const r = await api("POST", "groups", { name, description: f.description.value, models: models.length ? models : null });
    toast(`${name} を追加しました`); showWarn(r);
    f.reset();
    await renderGroups();
  });
});

// ---------------------------------------------------------------- モデル（policies）
async function renderModels() {
  await loadPolicies();
  drawPolicies();
}

// 下書きと保存済みの差（行ごと）
function draftChanges() {
  const base = new Map(S.draftBase.map((p, i) => [p.src, { p, i }]));
  const out = [];
  S.draft.forEach((p, i) => {
    const name = p.all ? "基本ポリシー（上記以外の全員）" : (p.groups.join(", ") || "（グループ未入力）");
    if (p.src === null) { out.push({ i, kind: "追加", text: `${name}: ${p.models.map(modelLabel).join(", ")}` }); return; }
    const b = base.get(p.src);
    const parts = [];
    if (JSON.stringify(b.p.groups) !== JSON.stringify(p.groups)) parts.push(`グループ ${b.p.groups.join(", ")} → ${p.groups.join(", ") || "（なし）"}`);
    const plus = p.models.filter((m) => !b.p.models.includes(m)), minus = b.p.models.filter((m) => !p.models.includes(m));
    if (plus.length) parts.push(`${plus.map(modelLabel).join(", ")} を使えるようにする`);
    if (minus.length) parts.push(`${minus.map(modelLabel).join(", ")} を使えなくする`);
    if (b.i !== i) parts.push(`順番 ${b.i + 1} → ${i + 1}`);
    if (parts.length) out.push({ i, kind: "変更", text: `${name}: ${parts.join(" / ")}` });
  });
  const kept = new Set(S.draft.map((p) => p.src));
  for (const b of S.draftBase) if (!kept.has(b.src)) out.push({ i: -1, kind: "削除", text: `${b.groups.join(", ")}: ${b.models.map(modelLabel).join(", ")}` });
  return out;
}

function draftProblems() {
  const known = new Set(S.policies.knownGroups);
  return S.draft.map((p) => {
    const errs = [], warns = [];
    if (!p.models.length) errs.push("モデルを1つ以上選びます");
    if (!p.all && !p.groups.length) errs.push("対象グループを入力します");
    if (!p.all && p.groups.some((g) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(g))) errs.push("グループ名は英数字と . _ - だけです");
    const unknown = p.groups.filter((g) => !known.has(g));
    if (unknown.length) warns.push(`Cognito にないグループ: ${unknown.join(", ")}（綴りを確認。これから作るなら このままで可）`);
    return { errs, warns };
  });
}

function drawPolicies() {
  const pol = S.policies;
  const msgs = [];
  if (pol.ng.length) msgs.push(h("div", { class: "msg err" }, "設定ファイルに問題があります: ", pol.ng.join(" / ")));
  if (pol.warn.length) msgs.push(h("div", { class: "msg warn" }, pol.warn.join(" / ")));
  if (S.draftEtag !== pol.etag) msgs.push(h("div", { class: "msg warn" }, "編集中に設定ファイルがほかで変更されました。保存すると失敗します。「変更を取り消す」で読み込み直してください。"));
  $("#policyMsgs").replaceChildren(...msgs);
  const changes = draftChanges();
  const changedRows = new Map(changes.filter((c) => c.i >= 0).map((c) => [c.i, c.kind]));
  const probs = draftProblems();
  const n = S.draft.length;
  $("#policyRows").replaceChildren(...S.draft.map((p, i) => {
    const pr = probs[i];
    const groupCell = p.all
      ? h("td", {}, h("span", { class: "strong" }, "上記に当てはまらない全員（基本ポリシー）"), h("div", { class: "muted small" }, "グループ未設定の人もここに入ります。最後から動かせません。"))
      : h("td", {},
        h("input", {
          class: "groups", value: p.groups.join(", "), list: "groupList", placeholder: "例: claude-sales, claude-dev",
          "aria-label": `${i + 1}行目の対象グループ（カンマ区切り）`, "aria-invalid": pr.errs.length ? "true" : null,
          onchange: (e) => { p.groups = e.target.value.split(",").map((s) => s.trim()).filter(Boolean); drawPolicies(); },
        }),
        p.otherMatch.length ? h("div", { class: "muted small" }, `グループ以外の条件（${p.otherMatch.join(", ")}）はそのまま残ります`) : "");
    const modelCell = h("td", {}, h("div", { class: "checks", role: "group", "aria-label": `${i + 1}行目のモデル` }, ...pol.models.map((m) => h("label", { class: "check" },
      h("input", { type: "checkbox", checked: p.models.includes(m.id), onchange: (e) => {
        p.models = pol.models.map((x) => x.id).filter((id) => id === m.id ? e.target.checked : p.models.includes(id));
        drawPolicies();
      } }), " ", m.label))),
      ...pr.errs.map((x) => h("div", { class: "ferr" }, x)), ...pr.warns.map((x) => h("div", { class: "fwarn" }, x)));
    const ctl = p.all ? h("td", {}) : h("td", { class: "actions" },
      h("button", { class: "ghost", type: "button", disabled: i === 0, "aria-label": `${i + 1}行目を上へ`, onclick: () => { [S.draft[i - 1], S.draft[i]] = [S.draft[i], S.draft[i - 1]]; drawPolicies(); } }, "上へ"),
      h("button", { class: "ghost", type: "button", disabled: i >= n - 2, "aria-label": `${i + 1}行目を下へ`, onclick: () => { [S.draft[i + 1], S.draft[i]] = [S.draft[i], S.draft[i + 1]]; drawPolicies(); } }, "下へ"),
      h("button", { class: "ghost", type: "button", "aria-label": `${i + 1}行目を外す`, onclick: () => { S.draft.splice(i, 1); drawPolicies(); } }, "外す"));
    const kind = changedRows.get(i);
    return h("tr", { class: kind ? "changed" : "" },
      h("td", { class: "num" }, i + 1, kind ? h("span", { class: "tag chg" }, kind) : ""), groupCell, modelCell, ctl);
  }));
  let dl = $("#groupList");
  if (!dl) { dl = h("datalist", { id: "groupList" }); document.body.append(dl); }
  dl.replaceChildren(...pol.knownGroups.map((g) => h("option", { value: g })));
  // どの行にもないグループ
  const covered = new Set(S.draft.filter((p) => !p.all).flatMap((p) => p.groups));
  const rest = pol.knownGroups.filter((g) => !covered.has(g));
  $("#unmatched").textContent = rest.length ? `どの行にもないグループ（基本ポリシーのモデルになります）: ${rest.join(", ")}` : "Cognito のグループはすべて、どれかの行に入っています。";
  // 保存の状態
  const dirty = isDirty(), invalid = probs.some((x) => x.errs.length);
  const removed = changes.filter((c) => c.kind === "削除").length;
  $("#draftState").textContent = !dirty ? "保存済みです" : invalid ? "直す必要がある行があります" : `未保存の変更 ${changes.length} 件${removed ? `（うち行の削除 ${removed}）` : ""}`;
  $("#draftState").className = dirty ? (invalid ? "err" : "warnText") : "muted";
  $("#savePolicies").disabled = !dirty || invalid;
  $("#resetPolicies").disabled = !dirty;
  updateChrome();
}

$("#addPolicy").addEventListener("click", () => {
  const base = S.draft[S.draft.length - 1];
  S.draft.splice(S.draft.length - 1, 0, { src: null, all: false, groups: [], models: [...(base ? base.models : [])], otherMatch: [] });
  drawPolicies();
  const ins = $$("#policyRows input.groups"); if (ins.length) ins[ins.length - 1].focus();
});
$("#resetPolicies").addEventListener("click", async () => {
  if (!(await confirmDlg("変更を取り消す", "モデル設定の未保存の変更をすべて取り消して、保存済みの内容に戻します。", "取り消す"))) return;
  resetDraft(); await renderModels();
});
$("#savePolicies").addEventListener("click", async (e) => {
  const changes = draftChanges();
  const body = h("div", {}, h("p", {}, "次の変更を保存します。利用者に届くのは「反映（デプロイ）」のあとです。"),
    h("ul", { class: "changes" }, ...changes.map((c) => h("li", {}, h("span", { class: "tag chg" }, c.kind), " ", c.text))));
  if (!(await confirmDlg("モデル設定を保存", body, "保存"))) return;
  await guard(e.currentTarget, async () => {
    const r = await api("POST", "policies", { etag: S.draftEtag, policies: S.draft.map((p) => ({ src: p.src, groups: p.groups, models: p.models })) });
    showWarn(r);
    S.draftBase = null; S.draft = null;
    await loadPolicies();
    drawPolicies();
    toast("保存しました。利用者に届けるには「反映（デプロイ）」を実行します");
  });
});

// ---------------------------------------------------------------- 利用料
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
function setPreset() {
  const f = $("#reportForm");
  const now = new Date();
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  const p = f.preset.value;
  if (p === "custom") return;
  let s, e;  // e は含む最終日
  if (p === "thisMonth") { s = new Date(Date.UTC(y, m, 1)); e = new Date(Date.UTC(y, m + 1, 0)); }
  if (p === "lastMonth") { s = new Date(Date.UTC(y, m - 1, 1)); e = new Date(Date.UTC(y, m, 0)); }
  if (p === "last7") { s = new Date(Date.UTC(y, m, d - 6)); e = new Date(Date.UTC(y, m, d)); }
  f.start.value = iso(s); f.end.value = iso(e);
}
$("#reportForm").preset.addEventListener("change", setPreset);
for (const n of ["start", "end"]) $("#reportForm")[n].addEventListener("input", () => { $("#reportForm").preset.value = "custom"; });

async function renderReport() {
  if (!$("#reportForm").start.value) setPreset();
  if (!S.reportDone) { S.reportDone = true; await runReport(); }
}

let lastReport = null;
async function runReport(btn) {
  const f = $("#reportForm");
  fieldError(f.end, null);
  if (!f.start.value || !f.end.value) { fieldError(f.end, "開始日と終了日を入れます"); return; }
  if (f.end.value < f.start.value) { fieldError(f.end, "終了日は開始日と同じか後にします"); return; }
  const endEx = addDays(f.end.value, 1);
  if ((new Date(endEx) - new Date(f.start.value)) / 86400000 > 31) { fieldError(f.end, "一度に集計できるのは31日までです"); return; }
  await guard(btn, async () => {
    loadingRow($("#reportRows"), 3);
    const q = new URLSearchParams({ by: f.by.value, start: f.start.value, end: endEx });
    const r = await api("GET", "report?" + q);
    const byUser = f.by.value === "actor";
    lastReport = { ...r, byUser, start: f.start.value, end: f.end.value };
    $("#reportHead").replaceChildren(h("tr", {}, byUser ? [h("th", { scope: "col" }, "メールアドレス"), h("th", { scope: "col" }, "名前")] : [h("th", { scope: "col" }, "グループ")], h("th", { scope: "col", class: "num" }, "利用額")));
    const total = r.rows.reduce((a, x) => a + x.cents, 0);
    $("#reportRows").replaceChildren(...(r.rows.length ? r.rows.map((x) => h("tr", {},
      byUser ? [h("td", {}, x.email || x.user), h("td", {}, x.name || "")] : [h("td", {}, x.group || "グループの記録なし")],
      h("td", { class: "num" }, usd(x.cents)))) : [h("tr", {}, h("td", { colspan: 3, class: "empty" }, "この期間の利用はありません。"))]));
    $("#reportFoot").replaceChildren(h("tr", {}, h("th", { scope: "row", colspan: byUser ? 2 : 1 }, byUser ? "合計" : "合計（複数所属の人は重複して数えます）"), h("td", { class: "num total" }, usd(total))));
    $("#reportInfo").textContent = `${f.start.value} 〜 ${f.end.value}（UTC の日） ・ ${r.rows.length} 行 ・ 集計時刻 ${fmtTime(r.refreshed)}`;
    $("#csv").disabled = false;
  });
}
$("#reportForm").addEventListener("submit", (e) => { e.preventDefault(); runReport($("button[type=submit]", e.target)); });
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
  loadingRow($("#limitRows"), 6);
  S.limits = await api("GET", "limits");
  const f = $("#limitForm");
  if (pendingLimitTarget) f.type.value = pendingLimitTarget.type;
  fillLimitTargets();
  if (pendingLimitTarget) { f.target.value = pendingLimitTarget.target; pendingLimitTarget = null; f.dollars.focus(); }
  drawLimits();
}

function fillLimitTargets() {
  const f = $("#limitForm");
  const t = f.type.value;
  $("#limitTarget").hidden = t === "organization";
  $("#limitTargetLabel").textContent = t === "user" ? "ユーザー" : "グループ";
  const opts = t === "user" ? S.limits.users.map((u) => h("option", { value: u.sub }, u.email || u.sub))
    : S.limits.groups.map((g) => h("option", { value: g }, g));
  f.target.replaceChildren(...opts);
}

const scopeName = (l) => l.scope.type === "organization" ? "全社の既定値" : l.scope.type === "rbac_group" ? l.scope.rbac_group_id : (l.email || `Cognito にいない人（${l.scope.user_id}）`);
const scopeType = (l) => ({ organization: "全社", rbac_group: "グループ", user: "ユーザー" })[l.scope.type];

function drawLimits() {
  const f = $("#limitFilter").value.trim().toLowerCase();
  const order = { organization: 0, rbac_group: 1, user: 2 };
  const rows = S.limits.limits.filter((l) => !f || scopeName(l).toLowerCase().includes(f))
    .sort((a, b) => order[a.scope.type] - order[b.scope.type] || scopeName(a).localeCompare(scopeName(b)) || PERIODS.indexOf(a.period) - PERIODS.indexOf(b.period));
  const empty = S.limits.limits.length
    ? "条件に合う上限はありません。"
    : "上限は1件も登録されていません。今は全員が無制限です。上のフォームで、まず全社の既定値を設定します。";
  $("#limitRows").replaceChildren(...(rows.length ? rows.map((l) => h("tr", {},
    h("td", {}, scopeType(l)), h("td", { class: "strong" }, scopeName(l)), h("td", {}, PERIOD_JA[l.period]),
    h("td", { class: "num" }, limitText(l.amount)), h("td", { class: "small muted" }, fmtTime(l.updated_at)),
    h("td", { class: "actions" }, h("button", { class: "ghost danger", type: "button", "aria-label": `${scopeName(l)} の${PERIOD_JA[l.period]}の上限を削除`, onclick: (e) => deleteLimit(e.currentTarget, l) }, "削除")))) :
    [h("tr", {}, h("td", { colspan: 6, class: "empty" }, empty))]));
}

async function deleteLimit(btn, l) {
  if (!(await confirmDlg("上限を削除", `${scopeType(l)} ${scopeName(l)} の${PERIOD_JA[l.period]}の上限（${limitText(l.amount)}）を削除します。次の順位の上限がすぐに効きます。`, "削除する", { danger: true }))) return;
  await guard(btn, async () => {
    await api("DELETE", `limits/${encodeURIComponent(l.id)}`);
    toast("上限を削除しました");
    await renderLimits();
  });
}

$("#limitForm").type.addEventListener("change", fillLimitTargets);
$("#limitForm").unlimited.addEventListener("change", (e) => { $("#limitForm").dollars.disabled = e.target.checked; fieldError($("#limitForm").dollars, null); });
$("#limitFilter").addEventListener("input", () => S.limits && drawLimits());
$("#limitForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const type = f.type.value;
  if (type !== "organization" && !f.target.value) { fieldError(f.target, "対象を選びます"); return; }
  let amount = null;
  if (!f.unlimited.checked) {
    amount = dollarsToCents(f.dollars.value);
    if (amount === null) { fieldError(f.dollars, "ドルの金額を小数2桁までで入れます（例: 100 や 12.50）。無制限にするなら「上限なしにする」"); return; }
  }
  fieldError(f.dollars, null);
  const scope = type === "organization" ? { type } : type === "user" ? { type, user_id: f.target.value } : { type, rbac_group_id: f.target.value };
  const who = type === "organization" ? "全社の既定値" : f.target.selectedOptions[0].textContent;
  if (!(await confirmDlg("上限を設定", `${who} の${PERIOD_JA[f.period.value]}の上限を ${limitText(amount)} にします。すぐに効きます。`, "設定"))) return;
  await guard($("button[type=submit]", f), async () => {
    await api("POST", "limits", { scope, period: f.period.value, amount });
    toast(`${who} の${PERIOD_JA[f.period.value]}の上限を ${limitText(amount)} にしました`);
    f.dollars.value = "";
    await renderLimits();
  });
});

// ---------------------------------------------------------------- 反映
// 反映済みの policies（サーバーの生の形）を、画面の形にそろえる
function normDeployed(raw) {
  return (raw || []).map((p) => {
    const m = p.match || {};
    const c = p.code || p.cli || {};
    return { all: Object.keys(m).length === 0, groups: m.groups || [], models: c.availableModels || [] };
  });
}
const policyLine = (p) => `${p.all ? "上記以外の全員（基本ポリシー）" : p.groups.join(", ")}: ${p.models.map(modelLabel).join(", ")}`;

function drawApplyDiff() {
  const pol = S.policies;
  const cur = pol.policies.map((p) => ({ all: p.all, groups: p.groups, models: p.models }));
  const box = [];
  if (isDirty()) box.push(h("div", { class: "msg warn" }, "モデルの画面に未保存の変更があります。反映されるのは保存済みの内容だけです。"));
  if (!pol.deployed) {
    box.push(h("p", {}, "この管理画面から反映した記録がありません。次の内容で反映します。"));
    box.push(h("ol", { class: "policies" }, ...cur.map((p) => h("li", {}, policyLine(p)))));
  } else {
    const dep = normDeployed(pol.deployed);
    const same = JSON.stringify(dep) === JSON.stringify(cur);
    if (same) box.push(h("p", { class: "ok" }, `保存済みの内容はすべて反映済みです（${fmtTime(pol.deployedAt)}）。`));
    else {
      box.push(h("p", {}, `前回の反映（${fmtTime(pol.deployedAt)}）から、次のように変わります。`));
      box.push(h("div", { class: "diff" },
        h("div", {}, h("h3", {}, "今の利用者の設定"), h("ol", { class: "policies" }, ...dep.map((p) => h("li", {}, policyLine(p))))),
        h("div", {}, h("h3", {}, "反映後"), h("ol", { class: "policies" }, ...cur.map((p, i) => h("li", { class: JSON.stringify(dep[i]) === JSON.stringify(p) ? "" : "chg" }, policyLine(p)))))));
    }
  }
  $("#applyDiff").replaceChildren(...box);
}

let applyNext = 0, applyTimer = null;
async function renderApply() {
  await loadPolicies();
  drawApplyDiff();
  applyNext = 0; $("#applyLog").textContent = "";
  await pollApply();
}

async function pollApply() {
  clearTimeout(applyTimer);
  const r = await api("GET", "apply?since=" + applyNext);
  const was = S.apply.state;
  S.apply = r;
  if (r.lines.length) {
    const pre = $("#applyLog");
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.append(r.lines.join("\n") + "\n");
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }
  applyNext = r.next;
  const box = $("#logBox");
  box.hidden = r.state === "idle";
  if (r.state === "running" || r.state === "ng") box.open = true;
  $("#logPath").textContent = r.logfile ? `（${r.logfile}）` : "";
  $("#applyState").textContent = { idle: "", running: "実行中です。10〜15分かかります…", ok: "", ng: "" }[r.state];
  $("#applyBtn").disabled = r.state === "running";
  const res = $("#applyResult");
  if (r.state === "ok") res.replaceChildren(h("div", { class: "msg ok" }, `反映が終わりました（${fmtTime(r.finished)}）。利用者には、次のトークン更新（最大1時間）で新しいモデル設定が届きます。`));
  else if (r.state === "ng") res.replaceChildren(h("div", { class: "msg err" }, "反映に失敗しました。利用者の設定は前のままです。下の実行ログの NG の行を見て直し、もう一度反映します。"));
  else if (r.state === "running") res.replaceChildren(h("div", { class: "msg run" }, `反映を実行中です（${fmtTime(r.started)} に開始）。この画面を離れても続きます。`));
  else res.replaceChildren();
  if (was === "running" && r.state !== "running") { await loadPolicies(); if (S.tab === "apply") drawApplyDiff(); }
  updateChrome();
  if (r.state === "running") applyTimer = setTimeout(() => pollApply().catch(() => {}), 2500);
}

$("#applyBtn").addEventListener("click", async (e) => {
  const st = S.status || {};
  const cur = S.policies.policies;
  const body = h("div", {},
    h("dl", { class: "target" },
      h("dt", {}, "接続先"), h("dd", {}, st.gw || "—"),
      h("dt", {}, "ユーザープール"), h("dd", {}, st.pool || "—"),
      h("dt", {}, "リージョン"), h("dd", {}, st.region || "—")),
    h("p", {}, "次のモデル設定を、このゲートウェイの利用者全員に反映します。deploy.sh に10〜15分かかります。"),
    h("ol", { class: "policies" }, ...cur.map((p) => h("li", {}, policyLine(p)))));
  if (!(await confirmDlg("反映する", body, "反映する"))) return;
  await guard(e.currentTarget, async () => {
    await api("POST", "apply");
    applyNext = 0; $("#applyLog").textContent = "";
    await pollApply();
  });
});

// ---------------------------------------------------------------- 起動
for (const b of $$("#tabs [role=tab]")) b.addEventListener("click", () => showTab(b.dataset.tab));
for (const b of $$("[data-reload]")) b.addEventListener("click", () => RENDER[b.dataset.reload]().catch((e) => showError(e.message)));
api("GET", "status").then((s) => {
  S.status = s;
  $("#envGw").textContent = (s.gw || "").replace(/^https?:\/\//, "");
  $("#envPool").textContent = s.pool;
  $("#envRegion").textContent = s.region;
}).catch((e) => showError(e.message));
// 反映の実行状態はどの画面にいても追う
pollApply().catch(() => {});
const first = location.hash.slice(1);
showTab(TABS.includes(first) ? first : "users");
