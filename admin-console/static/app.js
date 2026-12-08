"use strict";
// 管理画面の画面側。データは必ず textContent で入れ、innerHTML にはデータを渡さない。

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const PERIODS = ["daily", "weekly", "monthly"];
const PERIOD_JA = { daily: "日", weekly: "週", monthly: "月" };
const TABS = ["home", "users", "groups", "tags", "report", "limits", "apply"];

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
  // ログインが切れたら、ログインの画面へ移る（入力中の内容は残らない）
  // ログインし直したら、今開いているタブ（#users など）に戻る
  if (r.status === 401 && j && j.login) { location.assign("/login?next=" + encodeURIComponent("/" + location.hash)); throw new Error(j.error); }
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

// 画面の変化を読み上げで知らせる（見た目には出さない）
function say(msg) { const el = $("#srStatus"); el.textContent = ""; setTimeout(() => { el.textContent = msg; }, 50); }
// 描き直すと押したボタンが消えるので、id か aria-label が同じ要素にフォーカスを戻す
function focusKey(el) {
  if (!el || el === document.body) return null;
  if (el.id) return `#${CSS.escape(el.id)}`;
  const l = el.getAttribute("aria-label");
  return l ? `[aria-label="${CSS.escape(l)}"]` : null;
}
function refocus(container, key, fallback = null) {
  const el = key ? $(key, container) : null;
  if (el && !el.disabled) el.focus(); else if (fallback) fallback.focus();
}

// 確認ダイアログ。requireText を渡すと、その文字列を入力するまで OK を押せない。notice は知らせるだけ（やめるを出さない）
// validate を渡すと、OK を押したときに呼び、false なら閉じない（入力欄の下にエラーを出す）
function confirmDlg(title, body, okLabel = "OK", { danger = false, requireText = null, notice = false, validate = null } = {}) {
  const d = $("#dlg");
  $("#dlgTitle").textContent = title;
  const b = $("#dlgBody");
  b.replaceChildren(typeof body === "string" ? h("p", {}, body) : body);
  const ok = $("#dlgOk");
  ok.textContent = okLabel; ok.className = danger ? "danger" : ""; ok.disabled = false;
  ok.onclick = validate ? (e) => { if (!validate()) e.preventDefault(); } : null;
  $("#dlgCancel").hidden = notice;
  if (requireText) {
    const inp = h("input", { autocomplete: "off", "aria-describedby": "dlgReqHint", spellcheck: "false" });
    const hint = h("span", { id: "dlgReqHint", class: "muted small" }, `確認のため ${requireText} と入力してください`);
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
  sel: new Set(), userVisible: [],
};
const adminGroups = () => new Set((S.policies && S.policies.adminGroups) || []);

// 部署タグ（部・課・係など、何段でも入れ子にできる）。名前は Cognito のグループ名（tag-…）
let TAGS = new Map();
function setTags(list) { TAGS = new Map((list || []).map((t) => [t.name, t])); }
const isTag = (n) => typeof n === "string" && n.startsWith("tag-");
// いちばん上からその部署までの並び
function tagPath(name) {
  const out = [];
  while (TAGS.has(name) && !out.includes(name)) { out.unshift(name); name = TAGS.get(name).parent; }
  return out;
}
const tagDepth = (name) => Math.max(tagPath(name).length - 1, 0);
function tagLabel(name) {
  if (!TAGS.has(name)) return name;
  return tagPath(name).map((n) => TAGS.get(n).label).join(" / ");
}
// 上の部署のすぐ後に、その下の部署を続けた並び（各要素に depth を付ける）
function tagTree() {
  const all = [...TAGS.values()];
  const by = (a, b) => a.label.localeCompare(b.label, "ja");
  const out = [], seen = new Set();
  const walk = (t, depth) => {
    if (seen.has(t.name)) return;
    seen.add(t.name); out.push({ ...t, depth });
    for (const c of all.filter((x) => x.parent === t.name).sort(by)) walk(c, depth + 1);
  };
  for (const r of all.filter((t) => !TAGS.has(t.parent)).sort(by)) walk(r, 0);
  for (const t of all.sort(by)) walk(t, 0);  // 輪になっているものも落とさない
  return out;
}
// その人の所属（入っている部署のうち、いちばん下のもの）
function userTag(u) {
  const ts = (u.tags || []).filter((n) => TAGS.has(n));
  return ts.sort((a, b) => tagDepth(b) - tagDepth(a))[0] || null;
}
function fillTagSelect(sel, value = "") {
  sel.replaceChildren(h("option", { value: "" }, "なし"), ...tagTree().map((t) => h("option", { value: t.name }, tagLabel(t.name))));
  sel.value = value || "";
}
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
const keyOf = (d) => JSON.stringify((d || []).map((p) => [p.src, p.groups, [...p.models].sort()]));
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
  else if (dirty) { text = "モデルに未保存の変更があります"; go = "groups"; cls += " warn"; }
  else if (pending) { text = S.policies.deployed ? "保存済みで未反映の変更があります" : "反映の記録がありません"; go = "apply"; cls += " warn"; }
  chip.hidden = !text;
  if (text) { chip.textContent = text; chip.className = cls; chip.onclick = () => showTab(go); }
}

// ---------------------------------------------------------------- タブ（矢印キーで移動できる）
window.addEventListener("hashchange", () => {
  const n = location.hash.slice(1) === "models" ? "groups" : location.hash.slice(1);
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
  render(name);
}

// 画面を描く。失敗したらエラーを出し、「読み込み中…」のままの行を残さない
function render(name) {
  return RENDER[name]().catch((e) => {
    showError(e.message);
    for (const td of $$(`#tab-${name} td.muted`)) if (td.textContent === "読み込み中…") td.textContent = "読み込めませんでした。上のエラーを確かめてから、再読み込みしてください。";
    if (name === "home") $("#homeInfo").textContent = "読み込めませんでした";
  });
}

const RENDER = {
  home: renderHome, users: renderUsers, groups: renderGroups, tags: renderTags, report: renderReport,
  limits: renderLimits, apply: renderApply,
};

// ---------------------------------------------------------------- ホーム（ダッシュボード）
const mdLabel = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
// 目盛りの最大値（1・2・2.5・5 の10のべき乗倍）
function niceMax(v) {
  if (!(v > 0)) return 100;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const axisUsd = (c) => "$" + Number((c / 100).toFixed(2)).toLocaleString("en-US");

async function renderHome() {
  $("#homeInfo").textContent = "読み込み中…";
  const [d] = await Promise.all([api("GET", "dashboard"), loadPolicies()]);
  S.home = d;
  setTags(d.tags);
  drawHome();
}

function drawHome() {
  const d = S.home;
  $("#homeInfo").textContent = `集計時刻 ${fmtTime(d.refreshed)}`;
  // 今月の合計と、このペースでの月末の見込み
  const m = d.totals.monthly;
  const today = d.daily[d.daily.length - 1].date;
  const day = Number(today.slice(8, 10));
  const dim = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
  $("#heroAmount").textContent = usd(m);
  $("#heroSub").textContent = `${Number(today.slice(5, 7))}月1日 9:00 からの合計` + (day >= 3 && m > 0 && day < dim ? `。このペースなら月末に約 ${usd((m / day) * dim)}` : "");
  const u = d.users;
  const stat = (k, v, sub) => h("div", {}, h("dt", {}, k), h("dd", {}, v), h("div", { class: "sub" }, sub));
  $("#heroStats").replaceChildren(
    stat("今日", usd(d.totals.daily), "9:00 から"),
    stat("今週", usd(d.totals.weekly), "月曜 9:00 から"),
    stat("今月使った人", `${u.activeMonth} 人`, `登録 ${u.total} 人（招待中 ${u.invited}・無効 ${u.disabled}）`));
  drawAttention(d);
  drawDaily(d.daily);
  // よく使った人
  const top = d.topUsers, tmax = top.length ? top[0].cents : 0;
  $("#topUsers").replaceChildren(...(top.length ? top.map((x) => h("li", {},
    h("span", { class: "who", title: x.email }, x.email + (x.deleted ? "（削除済み）" : "")),
    h("span", { class: "track", "aria-hidden": "true" }, h("span", { class: "fill", "data-w": tmax ? (x.cents / tmax) * 100 : 0 })),
    h("span", { class: "val" }, usd(x.cents)))) : [h("li", { class: "empty" }, "今月の利用はまだありません。")]));
  $("#topMore").textContent = u.activeMonth > top.length ? `ほかに ${u.activeMonth - top.length} 人が使っています。全員の金額は「利用料」で見られます。` : "";
  for (const f of $$("#topUsers .fill")) f.style.width = Math.max(Number(f.dataset.w), 0.5) + "%";
  // グループ別
  const gs = [...d.groups].sort((a, b) => (b.usage.monthly || 0) - (a.usage.monthly || 0));
  const grows = gs.map((g) => h("tr", {}, h("td", { class: "strong" }, ...groupLabel(g.name)), h("td", { class: "num" }, g.members),
    h("td", { class: "num" }, usd(g.usage.daily || 0)), h("td", { class: "num" }, usd(g.usage.monthly || 0))));
  if (d.ungrouped && d.ungrouped.monthly) grows.push(h("tr", { class: "muted" }, h("td", {}, "グループの記録なし"), h("td", {}), h("td", { class: "num" }, usd(d.ungrouped.daily || 0)), h("td", { class: "num" }, usd(d.ungrouped.monthly || 0))));
  $("#homeGroups").replaceChildren(...(grows.length ? grows : [h("tr", {}, h("td", { colspan: 4, class: "empty" }, "グループがありません。"))]));
  // 部署別（いちばん上の部署）
  const tops = tagTree().filter((t) => t.depth === 0).map((t0) => d.tags.find((x) => x.name === t0.name)).filter(Boolean);
  $("#homeTags").replaceChildren(...(tops.length ? tops.map((t) => {
    const used = Number(t.usage.monthly || 0), cap = t.budget ? Number(t.budget) : 0;
    const pct = cap > 0 ? Math.round((used / cap) * 100) : null;
    const lvl = pct === null ? "" : pct >= 100 ? "over" : pct >= 80 ? "near" : "";
    return h("li", { class: "budget " + lvl },
      h("div", { class: "budgetText" }, h("span", { class: "strong" }, t.label), h("span", { class: "num" }, usd(used) + (cap ? ` / ${usd(cap)}` : ""))),
      cap ? h("div", { class: "meter", role: "img", "aria-label": `目安の${pct}%` }, h("span", { "data-pct": Math.min(pct, 100) })) : "",
      h("div", { class: "muted small" }, `${t.members} 人`, pct === null ? "・目安なし" : h("span", { class: "pct" }, `・目安の ${pct}%`)));
  }) : [h("li", { class: "empty" }, "部署はまだありません。「部署」で作れます。")]));
  for (const s of $$("#homeTags .meter span")) s.style.width = s.dataset.pct + "%";
}

// 確認が必要なこと。急ぐものから並べる
function drawAttention(d) {
  const items = [];
  const add = (kind, label, text, btn, go) => items.push(h("li", { class: kind === "info" ? "info" : "" }, h("span", { class: "tag " + kind }, label), h("span", { class: "what" }, text),
    btn ? h("button", { class: "ghost", type: "button", onclick: go }, btn) : ""));
  const pol = S.policies;
  if (S.apply.state === "running") add("run", "反映中", `モデル設定を利用者に反映しています（${fmtTime(S.apply.started)} に開始）。`, "反映の画面へ", () => showTab("apply"));
  else if (S.apply.state === "ng") add("err", "反映失敗", "前回の反映が失敗しました。利用者のモデル設定は前のままです。", "反映の画面へ", () => showTab("apply"));
  if (isDirty()) add("warn", "未保存", "グループのモデル設定に、まだ保存していない変更があります。", "グループの画面へ", () => showTab("groups"));
  if (pol && pol.pending && S.apply.state !== "running") {
    const n = deployRows().filter((r) => r.changed).length;
    add("warn", "未反映", !pol.deployed ? "この管理画面から反映した記録がありません。今の利用者の設定と一致しているか分かりません。"
      : n ? `保存したモデル設定のうち ${n} 件が、まだ利用者に届いていません。` : "保存したモデル設定（判定の順番）が、まだ利用者に届いていません。", "反映の画面へ", () => showTab("apply"));
  }
  const near = d.nearLimit;
  for (const x of near.slice(0, 5)) {
    const over = x.pct >= 100;
    add(over ? "err" : "warn", over ? "上限到達" : "上限間近",
      `${x.email} が${PERIOD_JA[x.period]}の上限の ${x.pct}%（${usd(x.spend)} / ${usd(x.limit)}）を使っています。${over ? "この期間が終わるまで使えません。" : ""}`,
      "上限を見る", () => gotoLimit("user", x.sub));
  }
  if (near.length > 5) add("warn", "上限間近", `ほかに ${near.length - 5} 人が上限の 80% を超えています。`, "ユーザーの画面へ", () => showTab("users"));
  for (const t of d.tags.filter((x) => x.budget)) {
    const pct = Math.round((Number(t.usage.monthly || 0) / Number(t.budget)) * 100);
    if (pct >= 80) add(pct >= 100 ? "err" : "warn", pct >= 100 ? "目安超え" : "目安間近",
      `${tagLabel(t.name)} が今月の目安の ${pct}%（${usd(t.usage.monthly || 0)} / ${usd(t.budget)}）です。目安を超えても利用は止まりません。`, "部署の画面へ", () => showTab("tags"));
  }
  if (d.users.invited) add("info", "招待中", `${d.users.invited} 人が、まだ初回のサインインをしていません。`, "ユーザーの画面へ", () => showTab("users"));
  if (d.users.noGroup) add("info", "グループなし", `${d.users.noGroup} 人がどのグループにも入っていません（既定のモデルを使います）。`, "ユーザーの画面へ", () => showTab("users"));
  if (!Object.keys(d.orgLimits || {}).length) add("info", "既定の上限なし", "全社の既定の上限が未設定です。個人・グループ・部署の上限がない人は、無制限に使えます。", "上限の画面へ", () => showTab("limits"));
  $("#attnList").replaceChildren(...(items.length ? items : [h("li", { class: "none" }, "確認が必要なことはありません。")]));
}

// 日ごとの利用額（縦棒）。マウスを重ねるか、矢印キーで1日ずつ金額を出す
function drawDaily(daily) {
  const n = daily.length;
  const peak = daily.reduce((a, x) => (x.cents > a.cents ? x : a), daily[0]);
  const max = niceMax(peak.cents);
  const sum = daily.reduce((a, x) => a + x.cents, 0);
  const box = $("#dailyChart");
  const ticks = [0, max / 2, max];
  const tip = h("div", { class: "ctip", hidden: true });
  const cols = h("div", { class: "cols" }, ...daily.map((x, i) => h("div", { class: "col", "data-i": i }, h("span", { class: "bar", "data-h": (x.cents / max) * 100 }))));
  const plot = h("div", { class: "plot" }, ...ticks.slice(1).map((t) => h("span", { class: "gl", "data-b": (t / max) * 100 })), cols, tip);
  const yax = h("div", { class: "yaxis", "aria-hidden": "true" }, ...ticks.map((t) => h("span", { "data-b": (t / max) * 100 }, axisUsd(t))));
  const xax = h("div", { class: "xaxis", "aria-hidden": "true" }, ...daily.map((x, i) => h("span", {}, i === n - 1 ? "今日" : (n - 1 - i) % 7 === 0 ? mdLabel(x.date) : "")));
  box.replaceChildren(yax, plot, h("span"), xax);
  for (const el of $$("[data-b]", box)) el.style.bottom = el.dataset.b + "%";
  for (const el of $$(".bar", box)) { const v = Number(el.dataset.h); el.style.height = v > 0 ? `max(${v}%, 2px)` : "0"; }
  box.setAttribute("aria-label", `${mdLabel(daily[0].date)} から今日までの日ごとの利用額。合計 ${usd(sum)}、いちばん多い日は ${mdLabel(peak.date)} の ${usd(peak.cents)}。数値は「表で見る」で確認できます。`);
  let cur = -1;
  const show = (i) => {
    for (const c of $$(".col.on", cols)) c.classList.remove("on");
    cur = i;
    if (i < 0) { tip.hidden = true; return; }
    const x = daily[i];
    cols.children[i].classList.add("on");
    tip.textContent = `${mdLabel(x.date)}${i === n - 1 ? "（今日・途中）" : ""}  ${usd(x.cents)}`;
    tip.hidden = false;
    tip.style.left = ((i + 0.5) / n) * 100 + "%";
    tip.style.bottom = `calc(${Math.min((x.cents / max) * 100, 100)}% + 8px)`;
    tip.className = "ctip" + (i < 3 ? " l" : i > n - 4 ? " r" : "");
  };
  cols.onmouseover = (e) => { const c = e.target.closest(".col"); if (c) show(Number(c.dataset.i)); };
  cols.onmouseleave = () => show(document.activeElement === box ? cur : -1);
  box.onfocus = () => show(cur < 0 ? n - 1 : cur);
  box.onblur = () => show(-1);
  box.onkeydown = (e) => {
    const k = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (e.key === "Home") { e.preventDefault(); show(0); } else if (e.key === "End") { e.preventDefault(); show(n - 1); } else if (k) { e.preventDefault(); show(Math.min(n - 1, Math.max(0, (cur < 0 ? n - 1 : cur) + k))); }
  };
  $("#chartSub").textContent = `${mdLabel(daily[0].date)} 〜 今日の ${n} 日間・合計 ${usd(sum)}。棒にマウスを重ねると金額が出ます。`;
  $("#dailyRows").replaceChildren(...[...daily].reverse().map((x, i) => h("tr", {}, h("td", {}, x.date + (i === 0 ? "（今日・途中）" : "")), h("td", { class: "num" }, usd(x.cents)))));
}

// ---------------------------------------------------------------- ユーザー
function groupChecks(container, groups, checked = []) {
  container.replaceChildren(...groups.map((g) => {
    const name = g.name || g;
    return h("label", { class: "check" }, h("input", { type: "checkbox", value: name, checked: checked.includes(name) }), " ", ...groupLabel(name));
  }));
}

function loadingRow(tbody, cols) { tbody.replaceChildren(h("tr", {}, h("td", { colspan: cols, class: "muted" }, "読み込み中…"))); }

async function renderUsers() {
  loadingRow($("#userRows"), 10);
  const [data] = await Promise.all([api("GET", "users"), S.policies ? null : loadPolicies()]);
  S.users = data;
  setTags(data.tags);
  const gc = $("#addUser .groupChecks");
  const picked = gc.children.length ? $$("input:checked", gc).map((i) => i.value)
    : data.groups.some((g) => g.name === "claude-standard") ? ["claude-standard"] : [];
  groupChecks(gc, data.groups, picked.filter((n) => data.groups.some((g) => g.name === n)));
  const ts = $("#addUser .tagSelect"); fillTagSelect(ts, ts.value);
  const names = new Set(data.users.map((u) => u.username));
  S.sel = new Set([...S.sel].filter((n) => names.has(n)));
  drawUsers();
}

function effLimitText(x) {
  if (!x || x.limit === undefined) return "—";
  if (x.limit === null && !x.source) return "上限なし";
  const src = x.source ? ({ user: "個人", rbac_group: tagLabel(x.source.rbac_group_id), organization: "全社" }[x.source.type] || "") : "";
  return `${limitText(x.limit)}${src ? `（${src}）` : ""}`;
}

function drawUsers() {
  const f = $("#userFilter").value.trim().toLowerCase();
  let rows = S.users.users.filter((u) => !f || (u.email || "").toLowerCase().includes(f) || u.groups.some((g) => g.toLowerCase().includes(f))
    || (userTag(u) && tagLabel(userTag(u)).toLowerCase().includes(f)));
  if (S.userSort) {
    const { key, dir } = S.userSort, sign = dir === "asc" ? 1 : -1;
    if (key === "email") rows = [...rows].sort((a, b) => sign * (a.email || a.username).localeCompare(b.email || b.username));
    else {
      const sp = (u) => (u.usage[key] ? Number(u.usage[key].spend) : null);
      // 利用額を受け取れなかった人（未取得）は、どちらの向きでも最後に置く
      rows = [...rows].sort((a, b) => { const x = sp(a), y = sp(b); return x === null || y === null ? (x === null) - (y === null) : sign * (x - y); });
    }
  }
  for (const th of $$("#userTable th[aria-sort]")) {
    const k = $("button", th).dataset.sort;
    th.setAttribute("aria-sort", S.userSort && S.userSort.key === k ? (S.userSort.dir === "asc" ? "ascending" : "descending") : "none");
  }
  S.userVisible = rows.map((u) => u.username);
  updateBulk();
  if (!rows.length) {
    $("#userRows").replaceChildren(h("tr", {}, h("td", { colspan: 10, class: "empty" },
      f ? "条件に合うユーザーはいません。絞り込みを変えてください。" : "ユーザーがいません。「ユーザーを追加」から登録してください。")));
    return;
  }
  $("#userRows").replaceChildren(...rows.map((u) => {
    const who = u.email || u.username;
    const status = u.enabled ? (u.status === "FORCE_CHANGE_PASSWORD" ? "招待中" : "有効") : "無効";
    const picked = S.sel.has(u.username);
    return h("tr", { class: [u.enabled ? "" : "off", picked ? "picked" : ""].join(" ").trim() },
      h("td", { class: "sel" }, h("input", { type: "checkbox", checked: picked, "aria-label": `${who} を選ぶ`, onchange: (e) => {
        if (e.target.checked) S.sel.add(u.username); else S.sel.delete(u.username);
        e.target.closest("tr").classList.toggle("picked", e.target.checked);
        updateBulk();
      } })),
      h("td", { class: "strong" }, who),
      h("td", {}, h("span", { class: "tag " + (u.enabled ? (status === "招待中" ? "wait" : "on") : "offtag") }, status)),
      h("td", {}, u.groups.length ? u.groups.flatMap((g, i) => [i ? ", " : "", ...groupLabel(g)]) : h("span", { class: "muted" }, "なし（既定のモデル）")),
      h("td", {}, userTag(u) ? tagLabel(userTag(u)) : h("span", { class: "muted" }, "なし")),
      // ゲートウェイから値を受け取れなかった人は $0.00 ではなく「未取得」と出す
      ...PERIODS.map((p) => h("td", { class: "num" }, u.usage[p] ? usd(u.usage[p].spend) : h("span", { class: "muted", title: "ゲートウェイから利用額を受け取れませんでした。再読み込みしてください" }, "未取得"))),
      h("td", { class: "small" }, PERIODS.map((p) => effLimitText(u.usage[p])).join(" ／ ")),
      h("td", { class: "actions" },
        h("button", { class: "ghost", type: "button", "aria-label": `${who} のグループと所属を変更`, onclick: () => editUserGroups(u) }, "変更"),
        h("button", { class: "ghost", type: "button", "aria-label": `${who} の上限を設定`, onclick: () => gotoLimit("user", u.sub) }, "上限"),
        u.enabled
          ? h("button", { class: "ghost", type: "button", "aria-label": `${who} を無効化`, onclick: (e) => toggleUser(e.currentTarget, u, false) }, "無効化")
          : h("button", { class: "ghost", type: "button", "aria-label": `${who} を有効化`, onclick: (e) => toggleUser(e.currentTarget, u, true) }, "有効化"),
        h("button", { class: "ghost danger", type: "button", "aria-label": `${who} を削除`, onclick: (e) => deleteUser(e.currentTarget, u) }, "削除")));
  }));
}

// 押すたびに、金額は 多い順 → 少ない順 → 元の順、メールアドレスは A→Z → Z→A → 元の順
for (const b of $$("#userTable .sort")) b.addEventListener("click", () => {
  const key = b.dataset.sort, first = key === "email" ? "asc" : "desc", second = first === "asc" ? "desc" : "asc";
  const cur = S.userSort && S.userSort.key === key ? S.userSort.dir : null;
  S.userSort = cur === null ? { key, dir: first } : cur === first ? { key, dir: second } : null;
  drawUsers();
  const how = !S.userSort ? "元の順" : key === "email" ? (S.userSort.dir === "asc" ? "A から Z の順" : "Z から A の順") : (S.userSort.dir === "asc" ? "少ない順" : "多い順");
  say(`${b.textContent}を${how}に並べました`);
});

// ---- 選んだ人をまとめて操作する
const selectedUsers = () => (S.users ? S.users.users.filter((u) => S.sel.has(u.username)) : []);
// 確認画面に出す名前（多いときは先頭の数人とほかの人数）
function someNames(list, n = 5) {
  const xs = list.map((u) => (typeof u === "string" ? u : u.email || u.username));
  return xs.length > n ? `${xs.slice(0, n).join(", ")} ほか ${xs.length - n} 人` : xs.join(", ");
}
function updateBulk() {
  const us = selectedUsers();
  $("#bulkBar").hidden = !us.length;
  $("#bulkCount").textContent = `${us.length} 人を選んでいます`;
  $("#bulkDisable").disabled = !us.some((u) => u.enabled);
  $("#bulkEnable").disabled = !us.some((u) => !u.enabled);
  $("#bulkGroups").disabled = !us.length;
  const vis = S.userVisible || [];
  const n = vis.filter((x) => S.sel.has(x)).length;
  const all = $("#selAll");
  all.checked = vis.length > 0 && n === vis.length;
  all.indeterminate = n > 0 && n < vis.length;
}
$("#selAll").addEventListener("change", (e) => {
  for (const n of S.userVisible || []) { if (e.target.checked) S.sel.add(n); else S.sel.delete(n); }
  drawUsers();
});
$("#bulkClear").addEventListener("click", () => { S.sel.clear(); drawUsers(); $("#userFilter").focus(); });

// 1人ずつ順に実行し、できた人とできなかった人を分ける
async function runBulk(users, label, fn) {
  const btns = $$("#bulkBar button");
  for (const b of btns) b.disabled = true;
  clearError();
  const ok = [], ng = [], warns = [];
  for (const [i, u] of users.entries()) {
    $("#bulkCount").textContent = `${label}しています… ${i + 1} / ${users.length}`;
    try { const r = await fn(u); ok.push(u); if (r && r.warn) warns.push(...r.warn); } catch (e) { ng.push({ u, msg: e.message }); }
  }
  for (const b of btns) b.disabled = false;
  if (ok.length) toast(`${ok.length} 人を${label}しました`);
  if (warns.length) toast([...new Set(warns)].join(" / "), "warn");
  if (ng.length) showError(`${ng.length} 人は${label}できませんでした（選んだままにしています）: ${ng.map((x) => `${x.u.email}（${x.msg}）`).join(" / ")}`);
  S.sel = new Set(ng.map((x) => x.u.username));
  try { await renderUsers(); } catch (e) { showError(e.message); }
  say(`${ok.length} 人を${label}しました${ng.length ? `。${ng.length} 人はできませんでした` : ""}`);
}

$("#bulkGroups").addEventListener("click", async () => {
  const us = selectedUsers();
  if (!us.length) return;
  // 全員が入っているグループに、最初からチェックを付けておく
  const common = S.users.groups.map((g) => g.name).filter((g) => us.every((u) => u.groups.includes(g)));
  const box = h("div", { class: "checks" });
  groupChecks(box, S.users.groups, common);
  const sel = h("select", { name: "tag" });
  fillTagSelect(sel, "");
  sel.prepend(h("option", { value: "__keep" }, "変えない"));
  sel.value = "__keep";
  const body = h("div", {}, h("p", { class: "strong" }, `${us.length} 人: ${someNames(us)}`),
    h("fieldset", {}, h("legend", {}, "グループ（使えるモデル）"), box),
    h("p", { class: "muted small" }, "選んだ人全員を、チェックしたグループの組み合わせにそろえます。チェックを外したグループからは外れます。どれにも入れないと、既定のモデルと全社の上限になります。"),
    h("label", { class: "confirm" }, "所属（部署）", sel),
    h("p", { class: "muted small" }, "選んだ部署の上にある部署すべてにも入ります。本人の次のトークン更新（最大1時間）で効きます。"));
  if (!(await confirmDlg("選んだ人のグループと所属を変更", body, `${us.length} 人を変更`))) return;
  const groups = $$("input:checked", box).map((i) => i.value);
  const admins = groups.filter((g) => adminGroups().has(g));
  const newAdmins = us.filter((u) => admins.some((g) => !u.groups.includes(g)));
  if (newAdmins.length && !(await confirmDlg("管理者権限を付けます", `${someNames(newAdmins)} を ${admins.join(", ")} に入れます。このグループの人は管理 API で利用上限を変更できます。よろしいですか。`, "管理者権限を付ける", { danger: true }))) return;
  const tag = sel.value;
  await runBulk(us, "変更", (u) => api("POST", `users/${encodeURIComponent(u.username)}/groups`, tag === "__keep" ? { groups } : { groups, tag: tag || null }));
});
$("#bulkDisable").addEventListener("click", async () => {
  const us = selectedUsers().filter((u) => u.enabled);
  if (!us.length) return;
  if (!(await confirmDlg("選んだ人を無効化", `${someNames(us)} を無効化し、サインイン中のセッションも取り消します。最大1時間で使えなくなります。「有効化」で元に戻せます。`, `${us.length} 人を無効化`, { danger: true }))) return;
  await runBulk(us, "無効化", (u) => api("POST", `users/${encodeURIComponent(u.username)}/disable`));
});
$("#bulkEnable").addEventListener("click", async () => {
  const us = selectedUsers().filter((u) => !u.enabled);
  if (us.length) await runBulk(us, "有効化", (u) => api("POST", `users/${encodeURIComponent(u.username)}/enable`));
});

// 行を消したあと、同じ位置（なければ最後）の行の最初のボタンにフォーカスを置く
function focusRowAt(tbody, idx, fallback) {
  const rows = $$(`${tbody} tr`).filter((r) => $("button", r));
  const r = rows[Math.min(idx, rows.length - 1)];
  (r ? $("button", r) : fallback).focus();
}

// 管理者グループに新しく入れるときは、はっきり確認する
async function confirmAdminGrant(email, before, after) {
  const added = after.filter((g) => adminGroups().has(g) && !before.includes(g));
  if (!added.length) return true;
  return confirmDlg("管理者権限を付けます", `${email} を ${added.join(", ")} に入れます。このグループの人は管理 API で利用上限を変更できます。よろしいですか。`, "管理者権限を付ける", { danger: true });
}

async function editUserGroups(u) {
  const box = h("div", { class: "checks" });
  groupChecks(box, S.users.groups, u.groups);
  const sel = h("select", { name: "tag" });
  fillTagSelect(sel, userTag(u));
  const body = h("div", {}, h("p", { class: "strong" }, u.email),
    h("fieldset", {}, h("legend", {}, "グループ（使えるモデル）"), box),
    h("p", { class: "muted small" }, "どれにも入れないと、既定のモデルと全社の上限になります。"),
    h("label", { class: "confirm" }, "所属（部署）", sel),
    h("p", { class: "muted small" }, "選んだ部署の上にある部署すべてにも入ります。本人の次のトークン更新（最大1時間）で効きます。"));
  if (!(await confirmDlg("グループと所属を変更", body, "変更"))) return;
  const groups = $$("input:checked", box).map((i) => i.value);
  if (!(await confirmAdminGrant(u.email, u.groups, groups))) return;
  await guard(null, async () => {
    await api("POST", `users/${encodeURIComponent(u.username)}/groups`, { groups, tag: sel.value || null });
    toast(`${u.email} のグループと所属を変更しました`);
    await renderUsers();
  });
}

async function toggleUser(btn, u, enable) {
  if (!enable && !(await confirmDlg("ユーザーを無効化", `${u.email} を無効化し、サインイン中のセッションも取り消します。最大1時間で使えなくなります。「有効化」で元に戻せます。`, "無効化", { danger: true }))) return;
  await guard(btn, async () => {
    const r = await api("POST", `users/${encodeURIComponent(u.username)}/${enable ? "enable" : "disable"}`);
    toast(`${u.email} を${enable ? "有効化" : "無効化"}しました`); showWarn(r);
    await renderUsers();
    refocus($("#userRows"), `[aria-label="${CSS.escape(`${u.email || u.username} を${enable ? "無効化" : "有効化"}`)}"]`, $("#userFilter"));
  });
}

async function deleteUser(btn, u) {
  const body = h("div", {},
    h("p", {}, `${u.email} を Cognito から削除します。元に戻せません。この人の個人の上限も削除します。`),
    h("p", { class: "muted small" }, "一時的に止めたいだけなら「無効化」を使ってください。これまでの利用額の記録はゲートウェイに残ります。"));
  if (!(await confirmDlg("ユーザーを削除", body, "削除する", { danger: true, requireText: u.email }))) return;
  const idx = $$("#userRows tr").indexOf(btn.closest("tr"));
  await guard(btn, async () => {
    const r = await api("DELETE", `users/${encodeURIComponent(u.username)}`);
    toast(`${u.email} を削除しました`); showWarn(r);
    await renderUsers();
    focusRowAt("#userRows", idx, $("#userFilter"));
  });
}

$("#addUser").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  // 改行・カンマ・空白で区切って何人でも受け付ける（Excel の列の貼り付けも）
  const list = [...new Set(f.email.value.split(/[\s,;、，；]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const bad = list.filter((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
  if (!list.length || bad.length) {
    fieldError(f.email, `メールアドレスの形で入力してください（例: yamada@example.co.jp）${bad.length ? `: ${someNames(bad, 3)}` : ""}`);
    return;
  }
  const have = new Set(S.users.users.map((u) => (u.email || "").toLowerCase()));
  const dup = list.filter((x) => have.has(x));
  if (dup.length) { fieldError(f.email, `すでに登録されています: ${someNames(dup, 3)}。外してから、もう一度押してください`); return; }
  fieldError(f.email, null);
  const groups = $$(".groupChecks input:checked", f).map((i) => i.value);
  const tag = f.tag.value || null;
  if (list.length > 1) {
    const body = h("div", {}, h("p", {}, `次の ${list.length} 人を追加し、招待メールを送ります。`),
      h("ul", { class: "emails" }, ...list.map((x) => h("li", {}, x))),
      h("p", { class: "muted small" }, `グループ: ${groups.join(", ") || "なし（既定のモデル）"} ／ 所属: ${tag ? tagLabel(tag) : "なし"}`),
      list.length > 50 ? h("p", { class: "warnText" }, "Cognito の既定のメール送信は1日50通までです。51人目からの招待メールは届かないおそれがあります。") : "");
    if (!(await confirmDlg("ユーザーをまとめて追加", body, `${list.length} 人を追加して招待メールを送る`))) return;
  }
  if (!(await confirmAdminGrant(someNames(list, 3), [], groups))) return;
  if (list.length === 1) {
    const email = list[0];
    await guard($("button[type=submit]", f), async () => {
      const r = await api("POST", "users", { email, groups, tag });
      toast(`${email} を追加しました。招待メールが届きます`); showWarn(r);
      f.email.value = "";
      await renderUsers();
    });
    return;
  }
  const btn = $("button[type=submit]", f), label = btn.textContent;
  btn.disabled = true; clearError();
  const ok = [], ng = [], warns = [];
  for (const [i, email] of list.entries()) {
    btn.textContent = `追加しています… ${i + 1} / ${list.length}`;
    try { const r = await api("POST", "users", { email, groups, tag }); ok.push(email); if (r && r.warn) warns.push(...r.warn); } catch (err) { ng.push({ email, msg: err.message }); }
  }
  btn.disabled = false; btn.textContent = label;
  f.email.value = ng.map((x) => x.email).join("\n");  // できなかった人だけ残す
  if (ok.length) toast(`${ok.length} 人を追加しました。招待メールが届きます`);
  if (warns.length) toast([...new Set(warns)].join(" / "), "warn");
  if (ng.length) showError(`${ng.length} 人は追加できませんでした（入力欄に残しています）: ${ng.map((x) => `${x.email}（${x.msg}）`).join(" / ")}`);
  try { await renderUsers(); } catch (err) { showError(err.message); }
});
$("#userFilter").addEventListener("input", () => S.users && drawUsers());

// ---------------------------------------------------------------- グループとモデル
// グループの表で、使えるモデルをグループごとに直接変える。中身は「判定の順番」の表と同じ下書き（S.draft）
const modelLabel = (id) => ((S.policies && S.policies.models.find((m) => m.id === id)) || { label: id }).label;
const sameModels = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
const draftRowOf = (g) => S.draft.findIndex((p) => !p.all && p.groups.includes(g));

// そのグループのモデルを変える。他のグループと共通の行なら、そのグループだけの行を同じ位置に分けて作る
function setGroupModels(g, models) {
  const i = draftRowOf(g);
  const row = { src: null, all: false, groups: [g], models, otherMatch: [] };
  if (i < 0) S.draft.splice(S.draft.length - 1, 0, row);
  else if (S.draft[i].groups.length === 1) S.draft[i].models = models;
  else { S.draft[i].groups = S.draft[i].groups.filter((x) => x !== g); S.draft.splice(i, 0, row); }
  tidyGroup(g);
}
// チェックを元に戻したときは、行の形も保存済みの形に戻す（未保存の印が残らないように）
function tidyGroup(g) {
  const i = draftRowOf(g);
  if (i < 0) return;
  const r = S.draft[i];
  if (r.src !== null || r.groups.length !== 1) return;
  const b = S.draftBase.find((p) => !p.all && p.groups.includes(g));
  if (!b) { if (sameModels(r.models, S.draft[S.draft.length - 1].models)) S.draft.splice(i, 1); return; }
  const orig = S.draft.find((p) => p.src === b.src);
  if (orig && sameModels(r.models, orig.models)) {
    orig.groups = b.groups.filter((x) => x === g || orig.groups.includes(x));
    S.draft.splice(S.draft.indexOf(r), 1);
  }
}
// 既定に戻す: そのグループを行から外す（行にそのグループしかなければ行ごと外す）
function clearGroupModels(g) {
  const i = draftRowOf(g);
  if (i < 0) return;
  if (S.draft[i].groups.length === 1) S.draft.splice(i, 1);
  else S.draft[i].groups = S.draft[i].groups.filter((x) => x !== g);
}

async function renderGroups() {
  loadingRow($("#groupRows"), 8);
  const [g, pol, lim] = await Promise.all([api("GET", "groups"), loadPolicies(), api("GET", "limits")]);
  S.groups = g; S.limits = lim;
  const mc = $("#addGroup .modelChecks");
  if (!mc.children.length) mc.replaceChildren(...pol.models.map((m) => h("label", { class: "check" }, h("input", { type: "checkbox", value: m.id }), " ", m.label)));
  drawPolicies();
}

// モデルのチェック欄。onPick に選んだモデルの一覧を渡す
function modelBoxes(idBase, label, models, onPick, disabled = false) {
  const all = S.policies.models;
  return h("div", { class: "checks", role: "group", "aria-label": label }, ...all.map((m) => h("label", { class: "check" },
    h("input", { type: "checkbox", id: `${idBase}-${m.id}`, checked: models.includes(m.id), disabled, onchange: (e) => {
      onPick(all.map((x) => x.id).filter((id) => (id === m.id ? e.target.checked : models.includes(id))));
    } }), " ", m.label)));
}

function drawGroups() {
  const pol = S.policies, g = S.groups, lim = S.limits;
  const dep = pol.deployed ? normDeployed(pol.deployed) : null;
  const focused = document.activeElement && document.activeElement.id;
  const stateTags = (now, saved, live) => [
    !sameModels(now, saved) ? h("span", { class: "tag chg" }, "未保存") : "",
    dep && sameModels(now, saved) && !sameModels(saved, live) ? h("span", { class: "tag pend", title: "保存済みですが、まだ利用者に届いていません。「反映（デプロイ）」で届けてください" }, "反映待ち", h("span", { class: "sr" }, "（保存済みで、まだ利用者に届いていません）")) : "",
  ];
  const redraw = () => drawPolicies();
  const rows = g.groups.map((gr) => {
    const i = draftRowOf(gr.name);
    const row = i >= 0 ? S.draft[i] : null;
    const now = modelsIn(S.draft, gr.name), saved = modelsIn(S.draftBase, gr.name), live = modelsIn(dep, gr.name);
    const locked = !!(row && row.otherMatch.length);
    const lims = PERIODS.map((p) => {
      const l = lim.limits.find((x) => x.scope.type === "rbac_group" && x.scope.rbac_group_id === gr.name && x.period === p);
      return l ? limitText(l.amount) : "—";
    }).join(" ／ ");
    const usedIn = S.draftBase.some((p) => p.groups.includes(gr.name));
    const live2 = (pol.deployedGroups || []).includes(gr.name);
    const block = gr.members > 0 ? `所属 ${gr.members} 人` : usedIn ? "モデルの設定で使用中（「既定に戻す」を保存すると消せます）" : live2 ? "反映済みの設定に残っています（反映すると消せます）" : adminGroups().has(gr.name) ? "管理者グループ" : null;
    const others = row ? row.groups.filter((x) => x !== gr.name) : [];
    const changed = !sameModels(now, saved);
    return h("tr", { class: changed ? "changed" : "" },
      h("td", {}, h("div", { class: "strong" }, ...groupLabel(gr.name)), gr.description ? h("div", { class: "muted small" }, gr.description) : ""),
      h("td", { class: "num" }, gr.members),
      h("td", {},
        modelBoxes(`gm-${gr.name}`, `${gr.name} の使えるモデル`, now, (ms) => { setGroupModels(gr.name, ms); redraw(); }, locked),
        h("div", { class: "modelnote" }, ...stateTags(now, saved, live),
          !now.length ? h("span", { class: "ferr" }, "モデルを1つ以上選んでください") : "",
          locked ? h("span", { class: "muted small" }, "グループ以外の条件があるため、下の「判定の順番」で変えてください") :
            !row ? h("span", { class: "muted small" }, "既定と同じ") :
              [others.length ? h("span", { class: "muted small" }, `${others.join(", ")} と共通の設定（変えると、このグループだけの設定になります）`) : "",
                h("button", { class: "link", type: "button", "aria-label": `${gr.name} のモデルを既定と同じにする`, onclick: () => { clearGroupModels(gr.name); redraw(); } }, "既定に戻す")])),
      h("td", { class: "small" }, lims),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(gr.usage[p] || 0))),
      h("td", { class: "actions" },
        h("button", { class: "ghost", type: "button", "aria-label": `${gr.name} の上限を設定`, onclick: () => gotoLimit("rbac_group", gr.name) }, "上限"),
        block ? h("span", { class: "blocked", title: "削除するには先にこれを解消してください" }, `削除不可：${block}`)
          : h("button", { class: "ghost danger", type: "button", "aria-label": `${gr.name} を削除`, onclick: (e) => deleteGroup(e.currentTarget, gr) }, "削除")));
  });
  // 既定のモデル（どのグループにも入っていない人と、個別の設定がないグループの人）
  const base = S.draft[S.draft.length - 1], baseSaved = S.draftBase[S.draftBase.length - 1];
  const baseLive = dep ? (dep.find((p) => p.all) || { models: [] }).models : null;
  rows.push(h("tr", { class: "baserow" + (sameModels(base.models, baseSaved.models) ? "" : " changed") },
    h("td", {}, h("div", { class: "strong" }, "既定のモデル"), h("div", { class: "muted small" }, "グループに入っていない人と、個別の設定がないグループの人")),
    h("td", { class: "num muted" }, "—"),
    h("td", {}, modelBoxes("gm-default", "既定のモデル", base.models, (ms) => { base.models = ms; redraw(); }),
      h("div", { class: "modelnote" }, ...stateTags(base.models, baseSaved.models, baseLive), !base.models.length ? h("span", { class: "ferr" }, "モデルを1つ以上選んでください") : "")),
    h("td", { class: "small muted" }, "全社の既定値"), h("td"), h("td"), h("td"), h("td")));
  if (Object.keys(g.ungrouped || {}).length) {
    rows.push(h("tr", { class: "muted" }, h("td", {}, "グループの記録なし"), h("td", {}), h("td", {}), h("td", {}),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(g.ungrouped[p] || 0))), h("td", {})));
  }
  $("#groupRows").replaceChildren(...rows);
  if (focused) { const el = document.getElementById(focused); if (el) el.focus(); }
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
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) { fieldError(f.name, "英数字で始め、英数字と . _ - だけを使ってください（64文字以内）"); return; }
  fieldError(f.name, null);
  const models = $$(".modelChecks input:checked", f).map((i) => i.value);
  if (models.length && isDirty()) { showError("モデルに未保存の変更があります。先に「保存」か「変更を取り消す」をしてから、モデルを選んでグループを追加してください（モデルを選ばずに追加して、あとで表で選ぶこともできます）。"); return; }
  await guard($("button[type=submit]", f), async () => {
    const r = await api("POST", "groups", { name, description: f.description.value, models: models.length ? models : null });
    toast(models.length ? `${name} を追加し、モデルを保存しました。利用者に届けるには「反映（デプロイ）」を実行してください` : `${name} を追加しました`); showWarn(r);
    f.reset();
    await renderGroups();
  });
});

// ---------------------------------------------------------------- 部署（部・課・係など）
async function renderTags() {
  loadingRow($("#tagRows"), 8);
  const [d, lim] = await Promise.all([api("GET", "tags"), api("GET", "limits")]);
  S.tagData = d; S.limits = lim;
  setTags(d.tags);
  fillTagParents();
  drawTags();
}

function fillTagParents() {
  const sel = $("#addTag").parent;
  const v = sel.value;
  sel.replaceChildren(h("option", { value: "" }, "なし（いちばん上）"), ...tagTree().map((t) => h("option", { value: t.name }, tagLabel(t.name))));
  sel.value = TAGS.has(v) ? v : "";
}

function budgetCell(t) {
  if (!t.budget) return h("td", { class: "muted" }, "なし");
  const used = Number(t.usage.monthly || 0), cap = Number(t.budget);
  const pct = cap > 0 ? Math.round((used / cap) * 100) : 0;
  const lvl = pct >= 100 ? "over" : pct >= 80 ? "near" : "";
  return h("td", { class: "budget " + lvl },
    h("div", { class: "budgetText" }, h("span", { class: "num" }, `${usd(used)} / ${usd(cap)}`), h("span", { class: "pct" }, `${pct}%`)),
    h("div", { class: "meter", role: "img", "aria-label": `目安の${pct}%` }, h("span", { style: null, "data-pct": Math.min(pct, 100) })));
}

function drawTags() {
  const d = S.tagData;
  const lim = S.limits.limits;
  const rows = tagTree().map((t0) => {
    const t = d.tags.find((x) => x.name === t0.name);
    const lims = PERIODS.map((p) => {
      const l = lim.find((x) => x.scope.type === "rbac_group" && x.scope.rbac_group_id === t.name && x.period === p);
      return l ? limitText(l.amount) : "—";
    }).join(" ／ ");
    const block = t.children.length ? `下に部署が ${t.children.length} つ` : t.members ? `所属 ${t.members} 人` : null;
    const people = t.children.length ? `${t.members}（直属 ${t.direct}）` : String(t.members);
    return h("tr", { class: t0.depth ? "child" : "", "data-depth": t0.depth },
      h("td", { class: t0.depth ? "" : "strong" }, t0.depth ? h("span", { class: "branch", "aria-hidden": "true" }) : "", t.label,
        h("span", { class: "muted small id" }, t.name.slice(4))),
      h("td", { class: "num" }, people),
      h("td", { class: "small" }, lims),
      ...PERIODS.map((p) => h("td", { class: "num" }, usd(t.usage[p] || 0))),
      budgetCell(t),
      h("td", { class: "actions" },
        h("button", { class: "ghost", type: "button", "aria-label": `${t.label} の1人あたりの上限を設定`, onclick: () => gotoLimit("tag", t.name) }, "上限"),
        h("button", { class: "ghost", type: "button", "aria-label": `${t.label} の目安と表示名を変更`, onclick: () => editTag(t) }, "編集"),
        block ? h("span", { class: "blocked", title: "削除するには先にこれを解消してください" }, `削除不可：${block}`)
          : h("button", { class: "ghost danger", type: "button", "aria-label": `${t.label} を削除`, onclick: (e) => deleteTag(e.currentTarget, t) }, "削除")));
  });
  $("#tagRows").replaceChildren(...(rows.length ? rows : [h("tr", {}, h("td", { colspan: 8, class: "empty" }, "部署がありません。「部署を追加」から、まずいちばん上の部署（例: 営業部）を作ってください。"))]));
  for (const m of $$("#tagRows .meter span")) m.style.width = m.dataset.pct + "%";
  // 段の深さに応じて字下げする（CSP のため style 属性ではなく JS で設定）
  for (const tr of $$("#tagRows tr[data-depth]")) tr.cells[0].style.paddingLeft = (12 + Number(tr.dataset.depth) * 22) + "px";
  $("#tagInfo").textContent = `所属のない人 ${d.untagged} 人 ／ 全 ${d.users} 人`;
  const over = d.tags.filter((t) => t.budget && Number(t.usage.monthly || 0) >= Number(t.budget)).length;
  const mk = $("#tagMark");
  mk.hidden = !over; mk.textContent = `目安超え ${over}`; mk.className = "mark over";
}

async function editTag(t) {
  const label = h("input", { name: "editLabel", value: t.label, autocomplete: "off" });
  const budget = h("input", { name: "editBudget", value: t.budget ? (Number(t.budget) / 100).toFixed(2) : "", inputmode: "decimal", placeholder: "なしなら空欄", autocomplete: "off" });
  const body = h("div", {},
    h("label", { class: "confirm" }, "表示名", label),
    h("label", { class: "confirm" }, "今月の目安（ドル）", budget),
    h("p", { class: "muted small" }, "目安は部署の合計の目安です。超えても利用は止まりません。止めたいときは「上限」で1人あたりの上限を設定してください。"));
  const validate = () => {
    fieldError(label, null); fieldError(budget, null);
    if (!label.value.trim()) { fieldError(label, "表示名を入れてください（例: 営業部）"); return false; }
    if (budget.value.trim() && dollarsToCents(budget.value) === null) { fieldError(budget, "目安はドルの金額で、小数2桁まで入れてください（例: 500 や 120.50）"); return false; }
    return true;
  };
  if (!(await confirmDlg(`${tagLabel(t.name)} を編集`, body, "保存", { validate }))) return;
  const cents = budget.value.trim() ? dollarsToCents(budget.value) : null;
  await guard(null, async () => {
    await api("POST", `tags/${encodeURIComponent(t.name)}`, { label: label.value.trim(), budget: cents });
    toast(`${label.value.trim()} を保存しました`);
    await renderTags();
  });
}

async function deleteTag(btn, t) {
  const lims = S.limits.limits.filter((l) => l.scope.type === "rbac_group" && l.scope.rbac_group_id === t.name);
  const body = h("div", {}, h("p", {}, `${tagLabel(t.name)} を削除します。元に戻せません。これまでの利用額の記録はゲートウェイに残ります。`),
    lims.length ? h("p", {}, `この部署の上限 ${lims.length} 件も削除します。`) : "");
  if (!(await confirmDlg("部署を削除", body, "削除する", { danger: true, requireText: t.label }))) return;
  await guard(btn, async () => {
    const r = await api("DELETE", `tags/${encodeURIComponent(t.name)}`);
    toast(`${t.label} を削除しました`); showWarn(r);
    await renderTags();
  });
}

$("#addTag").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  for (const n of ["label", "id", "budget"]) fieldError(f[n], null);
  const label = f.label.value.trim(), id = f.id.value.trim().toLowerCase();
  if (!label) { fieldError(f.label, "表示名を入れてください（例: 営業部）"); return; }
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) { fieldError(f.id, "英小文字・数字・- を使い、英小文字か数字で始めてください（例: sales, sales-1）"); return; }
  let budget = null;
  if (f.budget.value.trim()) {
    budget = dollarsToCents(f.budget.value);
    if (budget === null) { fieldError(f.budget, "ドルの金額で、小数2桁まで入れてください（例: 500）"); return; }
  }
  await guard($("button[type=submit]", f), async () => {
    await api("POST", "tags", { parent: f.parent.value || null, label, id, budget });
    toast(`${label} を追加しました`);
    f.label.value = ""; f.id.value = ""; f.budget.value = "";
    await renderTags();
  });
});

// ---------------------------------------------------------------- 判定の順番（policies の行）と保存
// 下書きと保存済みの差（行ごと）
function draftChanges() {
  const base = new Map(S.draftBase.map((p, i) => [p.src, { p, i }]));
  const out = [];
  S.draft.forEach((p, i) => {
    const name = p.all ? "既定のモデル（グループに入っていない人）" : (p.groups.join(", ") || "（グループ未入力）");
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
// グループごとに、使えるモデルがどう変わるか（保存の確認画面用）
function groupChanges() {
  const names = [...new Set([...S.policies.knownGroups, ...S.draft.flatMap((p) => p.groups), ...S.draftBase.flatMap((p) => p.groups)])].filter((g) => !isTag(g));
  const out = names.filter((g) => !sameModels(modelsIn(S.draftBase, g), modelsIn(S.draft, g)))
    .map((g) => ({ name: g, before: modelsIn(S.draftBase, g), after: modelsIn(S.draft, g) }));
  const b0 = S.draftBase[S.draftBase.length - 1].models, b1 = S.draft[S.draft.length - 1].models;
  if (!sameModels(b0, b1)) out.push({ name: "既定のモデル", before: b0, after: b1 });
  return out;
}

function draftProblems() {
  const known = new Set(S.policies.knownGroups);
  return S.draft.map((p) => {
    const errs = [], warns = [];
    if (!p.models.length) errs.push("モデルを1つ以上選んでください");
    if (!p.all && !p.groups.length) errs.push("対象グループを入力してください");
    if (!p.all && p.groups.some((g) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(g))) errs.push("グループ名は英数字と . _ - だけです");
    const unknown = p.groups.filter((g) => !known.has(g));
    if (unknown.length) warns.push(`Cognito にないグループ: ${unknown.join(", ")}（綴りを確かめてください。これから作るグループなら、このままで構いません）`);
    return { errs, warns };
  });
}

function drawPolicies() {
  const pol = S.policies;
  const rowsEl = $("#policyRows");
  const keep = rowsEl.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  const msgs = [];
  if (pol.ng.length) msgs.push(h("div", { class: "msg err" }, "設定ファイルに問題があります: ", pol.ng.join(" / ")));
  if (pol.warn.length) msgs.push(h("div", { class: "msg warn" }, pol.warn.join(" / ")));
  if (S.draftEtag !== pol.etag) msgs.push(h("div", { class: "msg warn" }, "編集中に設定ファイルがほかで変更されました。保存すると失敗します。「変更を取り消す」で読み込み直してください。"));
  if (!isDirty() && pol.pending && S.apply.state !== "running") msgs.push(h("div", { class: "msg warn row-msg" },
    h("span", {}, pol.deployed ? "保存したモデルのうち、まだ利用者に届いていないものがあります（表の「反映待ち」）。" : "この管理画面から反映した記録がありません。保存済みのモデルが利用者に届いているか分かりません。"),
    h("button", { class: "ghost", type: "button", onclick: () => showTab("apply") }, "反映の画面へ")));
  $("#policyMsgs").replaceChildren(...msgs);
  const changes = draftChanges();
  const changedRows = new Map(changes.filter((c) => c.i >= 0).map((c) => [c.i, c.kind]));
  const probs = draftProblems();
  const n = S.draft.length;
  $("#policyRows").replaceChildren(...S.draft.map((p, i) => {
    const pr = probs[i];
    const groupCell = p.all
      ? h("td", {}, h("span", { class: "strong" }, "上のどの行にも当てはまらない人（既定のモデル）"), h("div", { class: "muted small" }, "グループに入っていない人もここに入ります。最後から動かせません。"))
      : h("td", {},
        h("input", {
          class: "groups", value: p.groups.join(", "), list: "groupList", placeholder: "例: claude-sales, claude-dev",
          "aria-label": `${i + 1}行目の対象グループ（カンマ区切り）`, "aria-invalid": pr.errs.length ? "true" : null,
          onchange: (e) => { p.groups = e.target.value.split(",").map((s) => s.trim()).filter(Boolean); drawPolicies(); },
        }),
        p.otherMatch.length ? h("div", { class: "muted small" }, `グループ以外の条件（${p.otherMatch.join(", ")}）はそのまま残ります`) : "");
    const modelCell = h("td", {}, modelBoxes(`pm-${i}`, `${i + 1}行目のモデル`, p.models, (ms) => { p.models = ms; drawPolicies(); }),
      ...pr.errs.map((x) => h("div", { class: "ferr" }, x)), ...pr.warns.map((x) => h("div", { class: "fwarn" }, x)));
    const ctl = p.all ? h("td", {}) : h("td", { class: "actions" },
      h("button", { class: "ghost", type: "button", disabled: i === 0, "aria-label": `${i + 1}行目を上へ`, onclick: () => movePolicy(i, i - 1) }, "上へ"),
      h("button", { class: "ghost", type: "button", disabled: i >= n - 2, "aria-label": `${i + 1}行目を下へ`, onclick: () => movePolicy(i, i + 1) }, "下へ"),
      h("button", { class: "ghost", type: "button", "aria-label": `${i + 1}行目を外す`, onclick: () => {
        S.draft.splice(i, 1); drawPolicies();
        refocus(rowsEl, `[aria-label="${i + 1}行目を外す"]`, $("#addPolicy"));
        say(`${i + 1}行目を外しました`);
      } }, "外す"));
    const kind = changedRows.get(i);
    return h("tr", { class: kind ? "changed" : "" },
      h("td", { class: "num" }, i + 1, kind ? h("span", { class: "tag chg" }, kind) : ""), groupCell, modelCell, ctl);
  }));
  let dl = $("#groupList");
  if (!dl) { dl = h("datalist", { id: "groupList" }); document.body.append(dl); }
  dl.replaceChildren(...pol.knownGroups.map((g) => h("option", { value: g })));
  // どの行にもないグループ
  const covered = new Set(S.draft.filter((p) => !p.all).flatMap((p) => p.groups));
  const rest = pol.knownGroups.filter((g) => !covered.has(g) && !isTag(g));
  $("#unmatched").textContent = rest.length ? `どの行にもないグループ（既定のモデルになります）: ${rest.join(", ")}` : "Cognito のグループはすべて、どれかの行に入っています。";
  if (S.groups && S.limits) drawGroups();
  // 保存の状態
  const dirty = isDirty(), invalid = probs.some((x) => x.errs.length);
  const gc = groupChanges().length;
  $("#draftState").textContent = !dirty ? (pol.pending ? "保存済みです（利用者に届けるには反映が必要です）" : "保存済みです")
    : invalid ? "直す必要があるところがあります（赤字）"
      : `未保存の変更があります（${gc ? `${gc} グループのモデル` : "判定の順番"}）。保存するまで、どこにも書き込まれません`;
  $("#draftState").className = dirty ? (invalid ? "err" : "warnText") : "muted";
  $("#saveBar").classList.toggle("dirty", dirty);
  $("#savePolicies").disabled = !dirty || invalid;
  $("#resetPolicies").disabled = !dirty;
  if (keep) refocus(rowsEl, keep);
  updateChrome();
}

// 行を動かし、動かした先の行の同じボタン（端なら反対向きのボタン）にフォーカスを移す
function movePolicy(from, to) {
  [S.draft[to], S.draft[from]] = [S.draft[from], S.draft[to]];
  drawPolicies();
  const rowsEl = $("#policyRows");
  const dir = to < from ? "上へ" : "下へ", back = to < from ? "下へ" : "上へ";
  refocus(rowsEl, `[aria-label="${to + 1}行目を${dir}"]`, $(`[aria-label="${to + 1}行目を${back}"]`, rowsEl));
  say(`${from + 1}行目を${to + 1}行目に移しました`);
}

$("#addPolicy").addEventListener("click", () => {
  const base = S.draft[S.draft.length - 1];
  S.draft.splice(S.draft.length - 1, 0, { src: null, all: false, groups: [], models: [...(base ? base.models : [])], otherMatch: [] });
  drawPolicies();
  const ins = $$("#policyRows input.groups"); if (ins.length) ins[ins.length - 1].focus();
});
$("#resetPolicies").addEventListener("click", async () => {
  if (!(await confirmDlg("変更を取り消す", "モデルの未保存の変更をすべて取り消して、保存済みの内容に戻します。", "取り消す"))) return;
  S.draft = null; S.draftBase = null;
  await guard(null, async () => { await loadPolicies(); drawPolicies(); });
});
$("#savePolicies").addEventListener("click", async (e) => {
  const gc = groupChanges();
  const changes = draftChanges();
  const body = h("div", {},
    h("p", {}, "次の内容で保存します。保存しただけでは利用者に届きません。届けるには、このあと「反映（デプロイ）」を実行してください。"),
    gc.length ? h("ul", { class: "changes" }, ...gc.map((c) => h("li", {}, h("span", { class: "strong" }, c.name), `: ${c.before.map(modelLabel).join(", ") || "なし"} → ${c.after.map(modelLabel).join(", ")}`))) : "",
    h("details", { class: "rule" }, h("summary", {}, "行の変更として見る"),
      h("ul", { class: "changes" }, ...changes.map((c) => h("li", {}, h("span", { class: "tag chg" }, c.kind), " ", c.text)))));
  if (!gc.length) body.insertBefore(h("p", { class: "muted" }, "グループごとのモデルは変わりません（2つ以上のグループに入っている人の判定の順番だけが変わります）。"), body.children[1]);
  if (!(await confirmDlg("モデルを保存", body, "保存"))) return;
  await guard(e.currentTarget, async () => {
    const r = await api("POST", "policies", { etag: S.draftEtag, policies: S.draft.map((p) => ({ src: p.src, groups: p.groups, models: p.models })) });
    showWarn(r);
    S.draftBase = null; S.draft = null;
    await loadPolicies();
    drawPolicies();
    toast("保存しました。利用者に届けるには「反映（デプロイ）」を実行してください");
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

// 表示中の集計結果。送信した時点の期間・集計単位を持ち、画面の表示と CSV は必ずこれを使う
let lastReport = null, reportSeq = 0;
// 部署ごとの集計で、削除済みの部署も含めて「いちばん上からの段数」を出す。上の部署が分からなければ null
function reportTagDepth(name, all) {
  let n = 0;
  const seen = new Set();
  while (all.has(name)) {
    if (seen.has(name)) return null;
    seen.add(name);
    const p = all.get(name).parent;
    if (!p) return n;
    name = p; n += 1;
  }
  return null;
}
function reportTagLabel(name, all) {
  const path = [];
  const seen = new Set();
  while (all.has(name) && !seen.has(name)) { seen.add(name); path.unshift(all.get(name).label); name = all.get(name).parent; }
  return path.join(" / ");
}

async function runReport(btn) {
  const f = $("#reportForm");
  fieldError(f.end, null);
  if (!f.start.value || !f.end.value) { fieldError(f.end, "開始日と終了日を入れてください"); return; }
  if (f.end.value < f.start.value) { fieldError(f.end, "終了日は開始日と同じ日か、それより後にしてください"); return; }
  // 送信した時点の値で固定する（待っている間にフォームを変えても、結果と期間・CSV 名がずれないように）
  const sel = { start: f.start.value, end: f.end.value, endEx: addDays(f.end.value, 1), mode: f.by.value };
  if ((new Date(sel.endEx) - new Date(sel.start)) / 86400000 > 31) { fieldError(f.end, "一度に集計できるのは31日までです"); return; }
  const seq = ++reportSeq;
  // 集計中・失敗時は、前の結果の CSV を出せないようにする
  lastReport = null;
  $("#csv").disabled = true;
  $("#reportInfo").textContent = `${sel.start} 〜 ${sel.end} を集計しています…`;
  await guard(btn, async () => {
    loadingRow($("#reportRows"), 3);
    $("#reportFoot").replaceChildren();
    const byUser = sel.mode === "actor";
    const q = new URLSearchParams({ by: byUser ? "actor" : "rbac_group_id", start: sel.start, end: sel.endEx });
    let r;
    try { r = await api("GET", "report?" + q); } catch (e) {
      if (seq !== reportSeq) return;  // あとから送った集計がある
      $("#reportRows").replaceChildren(); $("#reportInfo").textContent = `${sel.start} 〜 ${sel.end} の集計に失敗しました。`;
      throw e;
    }
    if (seq !== reportSeq) return;  // あとから送った集計がある。古い結果は表示しない
    if (r.start !== sel.start || r.end !== sel.endEx) throw new Error("集計結果の期間が送信した期間と違います。もう一度集計してください");
    const notes = [];
    let counted = r.rows;
    if (!byUser) {
      setTags(r.tags);
      r.rows = r.rows.filter((x) => sel.mode === "tag" ? isTag(x.group) : !isTag(x.group));
      counted = r.rows;
      if (sel.mode === "tag") {
        // 削除済みの部署も、削除したときに残した上の部署をたどって段数を出す
        const all = new Map([...(r.archivedTags || []).map((t) => [t.name, { ...t, deleted: true }]), ...r.tags.map((t) => [t.name, t])]);
        const order = new Map(tagTree().map((t, i) => [t.name, i]));
        r.rows = r.rows.map((x) => {
          const t = all.get(x.group);
          const depth = reportTagDepth(x.group, all);
          const label = t ? reportTagLabel(x.group, all) + (t.deleted ? "（削除済み）" : "") : `${x.group}（削除済み・上の部署不明）`;
          return { ...x, label, depth };
        }).sort((a, b) => (order.get(a.group) ?? 1e9) - (order.get(b.group) ?? 1e9) || a.label.localeCompare(b.label, "ja"));
        // いちばん上の部署の行だけを足す（下の部署の分は上の部署に含まれているため）
        counted = r.rows.filter((x) => x.depth === 0);
        const unknown = r.rows.filter((x) => x.depth === null);
        if (unknown.length) notes.push(`上の部署が分からない削除済みの部署（${unknown.map((x) => x.group).join(", ")}）は合計に入れていません。その部署がいちばん上の部署だった場合、合計は実際より少なくなります。`);
      }
    }
    lastReport = { ...r, byUser, mode: sel.mode, start: sel.start, end: sel.end };
    const mode = sel.mode;
    $("#reportHead").replaceChildren(h("tr", {}, byUser ? [h("th", { scope: "col" }, "メールアドレス"), h("th", { scope: "col" }, "名前")] : [h("th", { scope: "col" }, mode === "tag" ? "部署" : "グループ")], h("th", { scope: "col", class: "num" }, "利用額")));
    const total = counted.reduce((a, x) => a + x.cents, 0);
    $("#reportRows").replaceChildren(...(r.rows.length ? r.rows.map((x) => h("tr", {},
      byUser ? [h("td", {}, x.email || x.user), h("td", {}, x.name || "")] : [h("td", {}, x.label || x.group || "グループの記録なし")],
      h("td", { class: "num" }, usd(x.cents)))) : [h("tr", {}, h("td", { colspan: 3, class: "empty" }, "この期間の利用はありません。"))]));
    const totalLabel = byUser ? "合計" : mode === "tag" ? "合計（いちばん上の部署の行の合計。下の部署の分は上の部署に含まれます）" : "合計（複数所属の人は重複して数えます）";
    $("#reportFoot").replaceChildren(h("tr", {}, h("th", { scope: "row", colspan: byUser ? 2 : 1 }, totalLabel), h("td", { class: "num total" }, usd(total))));
    $("#reportInfo").textContent = `${sel.start} 〜 ${sel.end}（UTC の日） ・ ${r.rows.length} 行 ・ 集計時刻 ${fmtTime(r.refreshed)}${notes.length ? " ・ " + notes.join(" ") : ""}`;
    $("#csv").disabled = false;
  });
}
$("#reportForm").addEventListener("submit", (e) => { e.preventDefault(); runReport($("button[type=submit]", e.target)); });
$("#csv").addEventListener("click", () => {
  if (!lastReport) return;
  const q = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const tag = lastReport.mode === "tag";
  const head = lastReport.byUser ? "email,name,user_id,usd" : tag ? "department,group,usd" : "group,usd";
  const lines = lastReport.rows.map((x) => lastReport.byUser
    ? [q(x.email), q(x.name), q(x.user), (x.cents / 100).toFixed(2)].join(",")
    : tag ? [q(x.label), q(x.group), (x.cents / 100).toFixed(2)].join(",")
      : [q(x.group || ""), (x.cents / 100).toFixed(2)].join(","));
  const blob = new Blob(["﻿" + [head, ...lines].join("\r\n") + "\r\n"], { type: "text/csv" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `usage-${lastReport.byUser ? "users" : tag ? "departments" : "groups"}-${lastReport.start}_${lastReport.end}.csv` });
  document.body.append(a); a.click(); a.remove();
});

// ---------------------------------------------------------------- 利用上限
let pendingLimitTarget = null, limitFormInit = false;
function gotoLimit(type, target) { pendingLimitTarget = { type, target }; showTab("limits"); }

async function renderLimits() {
  loadingRow($("#limitRows"), 6);
  S.limits = await api("GET", "limits");
  setTags(S.limits.tags);
  const f = $("#limitForm");
  // 上限が1件もないうちは、まず全社の既定値を決めるよう、対象を「全社の既定値」にしておく
  if (!limitFormInit && !pendingLimitTarget && !S.limits.limits.length) f.type.value = "organization";
  limitFormInit = true;
  if (pendingLimitTarget) f.type.value = pendingLimitTarget.type;
  fillLimitTargets();
  if (pendingLimitTarget) { f.target.value = pendingLimitTarget.target; pendingLimitTarget = null; showLimitNow(); f.dollars_daily.focus(); }
  drawLimits();
}

function fillLimitTargets() {
  const f = $("#limitForm");
  const t = f.type.value;
  $("#limitTarget").hidden = t === "organization";
  $("#limitTargetLabel").textContent = { user: "ユーザー", rbac_group: "グループ", tag: "部署" }[t] || "";
  const opts = t === "user" ? S.limits.users.map((u) => h("option", { value: u.sub }, u.email || u.sub))
    : t === "tag" ? tagTree().map((x) => h("option", { value: x.name }, tagLabel(x.name)))
      : S.limits.groups.map((g) => h("option", { value: g }, g));
  const prev = f.target.value;
  f.target.replaceChildren(...opts);
  if (opts.some((o) => o.value === prev)) f.target.value = prev;  // 設定し直したあとも、同じ対象を選んだままにする
  showLimitNow();
}

// フォームで選んでいる対象
function limitScope(f) {
  const type = f.type.value;
  return type === "organization" ? { type } : type === "user" ? { type, user_id: f.target.value } : { type: "rbac_group", rbac_group_id: f.target.value };
}
const sameScope = (a, b) => a.type === b.type && (a.user_id || null) === (b.user_id || null) && (a.rbac_group_id || null) === (b.rbac_group_id || null);
// 選んでいる対象に、いま設定してある値を期間ごとに出す
function showLimitNow() {
  const f = $("#limitForm");
  const sc = limitScope(f);
  const picked = S.limits && (sc.type === "organization" || f.target.value);
  for (const p of PERIODS) {
    const l = picked && S.limits.limits.find((x) => x.period === p && sameScope(x.scope, sc));
    $(`#now-${p}`).textContent = !picked ? "" : l ? `設定済み: ${limitText(l.amount)}` : "未設定";
  }
}
const limitPhrase = (sets) => sets.map((x) => `${PERIOD_JA[x.period]}の上限を ${limitText(x.amount)}`).join("、");

const scopeName = (l) => l.scope.type === "organization" ? "全社の既定値" : l.scope.type === "rbac_group" ? tagLabel(l.scope.rbac_group_id) : (l.email || `Cognito にいない人（${l.scope.user_id}）`);
const scopeKind = (l) => l.scope.type === "rbac_group" && isTag(l.scope.rbac_group_id) ? "tag" : l.scope.type;
const scopeType = (l) => ({ organization: "全社", rbac_group: "グループ", tag: "部署", user: "ユーザー" })[scopeKind(l)];

function drawLimits() {
  const f = $("#limitFilter").value.trim().toLowerCase();
  const order = { organization: 0, rbac_group: 1, tag: 2, user: 3 };
  const rows = S.limits.limits.filter((l) => !f || scopeName(l).toLowerCase().includes(f))
    .sort((a, b) => order[scopeKind(a)] - order[scopeKind(b)] || scopeName(a).localeCompare(scopeName(b)) || PERIODS.indexOf(a.period) - PERIODS.indexOf(b.period));
  const empty = S.limits.limits.length
    ? "条件に合う上限はありません。"
    : "上限は1件も登録されていません。今は全員が無制限です。上のフォームで、まず全社の既定値を設定してください。";
  $("#limitRows").replaceChildren(...(rows.length ? rows.map((l) => h("tr", {},
    h("td", {}, scopeType(l)), h("td", { class: "strong" }, scopeName(l)), h("td", {}, PERIOD_JA[l.period]),
    h("td", { class: "num" }, limitText(l.amount)), h("td", { class: "small muted" }, fmtTime(l.updated_at)),
    h("td", { class: "actions" }, h("button", { class: "ghost danger", type: "button", "aria-label": `${scopeName(l)} の${PERIOD_JA[l.period]}の上限を削除`, onclick: (e) => deleteLimit(e.currentTarget, l) }, "削除")))) :
    [h("tr", {}, h("td", { colspan: 6, class: "empty" }, empty))]));
}

async function deleteLimit(btn, l) {
  if (!(await confirmDlg("上限を削除", `${scopeType(l)} ${scopeName(l)} の${PERIOD_JA[l.period]}の上限（${limitText(l.amount)}）を削除します。次の順位の上限がすぐに効きます。`, "削除する", { danger: true }))) return;
  const idx = $$("#limitRows tr").indexOf(btn.closest("tr"));
  await guard(btn, async () => {
    await api("DELETE", `limits/${encodeURIComponent(l.id)}`);
    toast("上限を削除しました");
    await renderLimits();
    focusRowAt("#limitRows", idx, $("#limitFilter"));
  });
}

$("#limitForm").type.addEventListener("change", fillLimitTargets);
$("#limitForm").target.addEventListener("change", showLimitNow);
for (const p of PERIODS) {
  $("#limitForm")[`unlimited_${p}`].addEventListener("change", (e) => {
    const inp = $("#limitForm")[`dollars_${p}`];
    inp.disabled = e.target.checked; fieldError(inp, null);
  });
}
$("#limitFilter").addEventListener("input", () => S.limits && drawLimits());
$("#limitForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const type = f.type.value;
  for (const p of PERIODS) fieldError(f[`dollars_${p}`], null);
  if (type !== "organization" && !f.target.value) { fieldError(f.target, "対象を選んでください"); return; }
  fieldError(f.target, null);
  // 入れた期間だけを設定する（空欄の期間は変えない）
  const sets = [];
  for (const p of PERIODS) {
    if (f[`unlimited_${p}`].checked) { sets.push({ period: p, amount: null }); continue; }
    const inp = f[`dollars_${p}`];
    if (!inp.value.trim()) continue;
    const amount = dollarsToCents(inp.value);
    if (amount === null) { fieldError(inp, "ドルの金額で、小数2桁まで入れてください（例: 100 や 12.50）。無制限にするなら「上限なし」を選んでください"); return; }
    sets.push({ period: p, amount });
  }
  if (!sets.length) { fieldError(f.dollars_daily, "日・週・月のどれかに金額を入れるか、「上限なし」を選んでください"); return; }
  const scope = limitScope(f);
  const who = type === "organization" ? "全社の既定値" : f.target.selectedOptions[0].textContent;
  const per1 = type === "rbac_group" || type === "tag" ? "（1人あたり）" : "";
  if (!(await confirmDlg("上限を設定", `${who}${per1} の${limitPhrase(sets)} にします。${per1 ? "この部署・グループの一人ひとりに効きます。" : ""}すぐに効きます。`, "設定"))) return;
  await guard($("button[type=submit]", f), async () => {
    const done = [];
    try {
      for (const x of sets) {
        try { await api("POST", "limits", { scope, period: x.period, amount: x.amount }); } catch (err) {
          throw new Error(`${done.length ? `${limitPhrase(done)} にしました。` : ""}${PERIOD_JA[x.period]}の上限は設定できませんでした: ${err.message}`);
        }
        done.push(x);
      }
      toast(`${who} の${limitPhrase(sets)} にしました`);
    } finally {
      for (const x of done) { f[`dollars_${x.period}`].value = ""; f[`unlimited_${x.period}`].checked = false; f[`dollars_${x.period}`].disabled = false; }
      if (done.length) await renderLimits();
    }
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
// あるグループ（だけ）に入っている人が使えるモデル。上の行から順に見て、最初に当てはまった行のモデル
function modelsIn(pols, g) {
  if (!pols) return null;
  const hit = pols.find((p) => !p.all && p.groups.includes(g));
  if (hit) return hit.models;
  const base = pols[pols.length - 1];
  return base && base.all ? base.models : [];
}
// グループごとに「今、利用者が使えるモデル」（反映済み）と「反映後」（保存済み）を並べる。最後の行はグループに入っていない人
function deployRows() {
  const pol = S.policies;
  const cur = pol.policies;
  const dep = pol.deployed ? normDeployed(pol.deployed) : null;
  const names = [...new Set([...pol.knownGroups, ...cur.flatMap((p) => p.groups), ...(dep || []).flatMap((p) => p.groups)])].filter((g) => !isTag(g));
  const baseOf = (pols) => (pols ? ((pols.find((p) => p.all) || { models: [] }).models) : null);
  const rows = names.map((g) => ({ group: g, before: modelsIn(dep, g), after: modelsIn(cur, g) }));
  rows.push({ group: null, before: baseOf(dep), after: baseOf(cur) });
  const key = (m) => JSON.stringify([...m].sort());
  for (const r of rows) r.changed = !r.before || key(r.before) !== key(r.after);
  return rows;
}
const policyLine = (p) => `${p.all ? "既定のモデル（上のどれにも当てはまらない人）" : p.groups.join(", ")}: ${p.models.map(modelLabel).join(", ")}`;

const modelsText = (m) => (m && m.length ? m.map(modelLabel).join(", ") : "なし");

function drawApplyDiff() {
  const pol = S.policies;
  const running = S.apply.state === "running";
  const dirty = isDirty();
  const rows = deployRows();
  const changed = rows.filter((r) => r.changed);
  const orderOnly = !!pol.deployed && pol.pending && !changed.length;
  // いちばん上の一文: いま利用者に届いていない変更があるか
  let head, sub, cls;
  if (running) { head = "反映を実行中です"; sub = "終わるまで10〜15分かかります。この画面を離れても続きます。"; cls = "run"; }
  else if (!pol.deployed) { head = "反映の記録がありません"; sub = "この管理画面からまだ一度も反映していないため、利用者に今どのモデルが届いているか分かりません。反映すると、下の「反映後」の内容が届き、記録が残ります。"; cls = "warn"; }
  else if (pol.pending) { head = orderOnly ? "利用者にまだ届いていない変更があります" : `利用者にまだ届いていない変更が ${changed.length} 件あります`; sub = `保存はしてありますが、反映するまで利用者のモデルは前回の反映（${fmtTime(pol.deployedAt)}）のままです。`; cls = "warn"; }
  else { head = "保存済みの変更は、すべて利用者に届いています"; sub = `前回の反映: ${fmtTime(pol.deployedAt)}。モデルを変えるときは「グループとモデル」の画面から始めてください。`; cls = "ok"; }
  const hd = $("#applyHead");
  hd.textContent = head; hd.className = "apply-head " + cls;
  $("#applySub").textContent = sub;
  // 手順のどこにいるか（未保存なら 2、保存済みで未反映なら 3、すべて届いていれば全部済み）
  const now = dirty ? "save" : (running || pol.pending || !pol.deployed) ? "apply" : null;
  const order = ["edit", "save", "apply"];
  const at = now ? order.indexOf(now) : order.length;
  for (const li of $$("#applySteps li")) {
    const k = order.indexOf(li.dataset.step);
    li.className = k === at ? "now" : k < at ? "done" : "";
    li.setAttribute("aria-current", k === at ? "step" : "false");
  }
  const box = [];
  if (dirty) box.push(h("div", { class: "msg warn row-msg" },
    h("span", {}, "「グループとモデル」の画面に、まだ保存していない変更があります。反映されるのは保存済みの内容だけです。"),
    h("button", { class: "ghost", type: "button", onclick: () => showTab("groups") }, "保存しに行く")));
  // グループごとの比較
  const nameCell = (r) => h("td", { class: "strong" }, r.group === null ? "既定のモデル" : groupLabel(r.group), r.group === null ? h("div", { class: "muted small" }, "グループに入っていない人など") : "");
  const table = (list, compare) => h("div", { class: "scroll" }, h("table", { class: "list compact difftable" },
    h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "グループ"),
      compare ? [h("th", { scope: "col" }, "今、利用者が使えるモデル"), h("th", { scope: "col" }, "反映後")] : h("th", { scope: "col" }, "利用者が使えるモデル"))),
    h("tbody", {}, ...list.map((r) => h("tr", { class: compare && r.changed ? "changed" : "" }, nameCell(r),
      compare ? [h("td", { class: r.before ? "" : "muted" }, r.before ? modelsText(r.before) : "記録なし"), h("td", {}, modelsText(r.after), r.changed && r.before ? h("span", { class: "tag chg" }, "変わる") : "")]
        : h("td", {}, modelsText(r.after)))))));
  if (!pol.deployed) {
    box.push(h("h3", {}, "反映後に利用者が使えるモデル"), table(rows, true));
  } else if (pol.pending) {
    if (changed.length) {
      box.push(h("h3", {}, "反映すると変わるもの"), table(changed, true));
      const same = rows.filter((r) => !r.changed);
      if (same.length) box.push(h("details", { class: "rule" }, h("summary", {}, `変わらないグループ（${same.length}）`), table(same, false)));
    } else {
      box.push(h("p", {}, "グループごとのモデルは変わりません。2つ以上のグループに入っている人の判定の順番が変わります。"));
    }
    const dep = normDeployed(pol.deployed), cur = pol.policies.map((p) => ({ all: p.all, groups: p.groups, models: p.models }));
    box.push(h("details", { class: "rule", open: orderOnly }, h("summary", {}, "判定の順番で比べる"),
      h("div", { class: "diff" },
        h("div", {}, h("h3", {}, "今の利用者の設定"), h("ol", { class: "policies" }, ...dep.map((p) => h("li", {}, policyLine(p))))),
        h("div", {}, h("h3", {}, "反映後"), h("ol", { class: "policies" }, ...cur.map((p, i) => h("li", { class: JSON.stringify(dep[i]) === JSON.stringify(p) ? "" : "chg" }, policyLine(p))))))));
  } else {
    box.push(h("details", { class: "rule" }, h("summary", {}, "今、利用者が使えるモデルを見る"), table(rows, false)));
  }
  $("#applyDiff").replaceChildren(...box);
  const btn = $("#applyBtn");
  const needed = pol.pending || !pol.deployed;
  btn.textContent = needed ? "反映する" : "もう一度反映する";
  btn.className = needed ? "" : "ghost";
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
  $("#logPath").textContent = r.build ? `（CodeBuild ${r.build}${r.by ? `、${r.by} が開始` : ""}）` : "";
  $("#applyState").textContent = { idle: "", running: "実行中です。10〜15分かかります…", ok: "", ng: "" }[r.state];
  $("#applyBtn").disabled = r.state === "running";
  // 反映が終わったときは、先に設定を読み直す（未反映の変更が残っているかで、下の案内を決めるため）
  const finished = was === "running" && r.state !== "running";
  if (finished) await loadPolicies().catch(() => {});
  const res = $("#applyResult");
  // 前回の反映のあとに保存した変更があるときは、前回の「終わりました」は出さない（見出しが最新の状態を示す）
  if (r.state === "ok" && !(S.policies && S.policies.pending)) res.replaceChildren(h("div", { class: "msg ok" }, `反映が終わりました（${fmtTime(r.finished)}）。利用者には、次のトークン更新（最大1時間）で新しいモデル設定が届きます。`));
  else if (r.state === "ng") res.replaceChildren(h("div", { class: "msg err" }, "反映に失敗しました。利用者の設定は前のままです。下の実行ログの NG の行を見て直してから、もう一度反映してください。"));
  else if (r.state === "running") res.replaceChildren(h("div", { class: "msg run" }, `${fmtTime(r.started)} に開始しました。`));
  else res.replaceChildren();
  if (finished) {
    if (S.tab === "apply") drawApplyDiff();
    else toast(r.state === "ok" ? "反映が終わりました" : "反映に失敗しました。「反映」の画面で実行ログを確かめてください", r.state === "ok" ? "ok" : "warn");
  }
  else if (was !== r.state && S.tab === "apply" && S.policies) drawApplyDiff();
  updateChrome();
  if (r.state === "running") applyTimer = setTimeout(() => pollApply().catch(() => {}), 2500);
}

$("#applyBtn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  // 確認画面に出すのは、この画面の接続先。CodeBuild は、これと .env が食い違えば deploy.sh を実行しない
  const t = await guard(btn, () => api("GET", "apply/target"));
  if (!t) return;
  const pol = S.policies;
  const target = h("dl", { class: "target" },
    h("dt", {}, "AWS アカウント"), h("dd", {}, t.account || "—"),
    h("dt", {}, "ホスト名"), h("dd", {}, t.hostname || "—"),
    h("dt", {}, "ユーザープール"), h("dd", {}, t.pool || "—"),
    h("dt", {}, "リージョン"), h("dd", {}, t.region || "—"),
    h("dt", {}, "実行する CodeBuild"), h("dd", {}, t.project || "—"));
  if (t.problems.length) {
    await confirmDlg("反映できません", h("div", {},
      h("p", {}, "管理画面の設定に足りないものがあります。管理画面を置いたときの設定（aws/deploy-console.sh）を確かめてください。"),
      h("ul", {}, ...t.problems.map((x) => h("li", { class: "err" }, x))), target), "閉じる", { notice: true });
    return;
  }
  const changed = pol.deployed ? deployRows().filter((r) => r.changed) : [];
  const body = h("div", {}, target,
    h("p", {}, "保存済みのモデル設定を、このゲートウェイの利用者全員に届けます。CodeBuild で deploy.sh を実行し、10〜15分かかります。終わると各利用者の次のトークン更新（最大1時間）で効きます。反映が終わるまで、モデルは保存できません。"),
    changed.length ? h("ul", { class: "changes" }, ...changed.map((r) => h("li", {}, h("span", { class: "strong" }, r.group === null ? "既定のモデル" : r.group), `: ${modelsText(r.before)} → ${modelsText(r.after)}`)))
      : h("ol", { class: "policies" }, ...pol.policies.map((p) => h("li", {}, policyLine(p)))));
  if (!(await confirmDlg("反映する", body, "反映する"))) return;
  await guard(btn, async () => {
    // 確認画面で見たテンプレート（etag）と反映先をそのまま送る。サーバーで違っていれば始めない
    await api("POST", "apply", { etag: pol.etag, target: { account: t.account, hostname: t.hostname, pool: t.pool, region: t.region, project: t.project } });
    applyNext = 0; $("#applyLog").textContent = "";
    await pollApply();
  }).catch(() => {});
  if (!S.apply || S.apply.state !== "running") { await loadPolicies().catch(() => {}); drawApplyDiff(); }
});

// ---------------------------------------------------------------- 起動
for (const b of $$("#tabs [role=tab]")) b.addEventListener("click", () => showTab(b.dataset.tab));
for (const b of $$("[data-reload]")) b.addEventListener("click", () => { clearError(); render(b.dataset.reload); });
api("GET", "status").then((s) => {
  S.status = s;
  $("#envGw").textContent = (s.gw || "").replace(/^https?:\/\//, "");
  $("#envPool").textContent = s.pool;
  $("#envRegion").textContent = s.region;
  $("#whoami").textContent = s.user || "";
}).catch((e) => showError(e.message));
$("#logoutBtn").addEventListener("click", async (e) => {
  const r = await guard(e.currentTarget, () => api("POST", "logout"));
  if (r) location.assign(r.url);
});
// 反映の実行状態はどの画面にいても追う
pollApply().catch(() => {});
const first = location.hash.slice(1) === "models" ? "groups" : location.hash.slice(1);
showTab(TABS.includes(first) ? first : "home");
