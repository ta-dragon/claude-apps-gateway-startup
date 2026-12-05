// 画面の操作をまとめたもの
const { expect } = require("@playwright/test");
const env = require("./env");

// テスト環境の URL を覚えておき、各テストの初めにログインしてタブを開く
async function open(page, url, tab = "home") {
  await env.login(page.context(), url);
  await page.goto(`/#${tab}`);
  await expect(page.locator(`#t-${tab}`)).toHaveAttribute("aria-selected", "true");
  await ready(page, tab);
}

async function tab(page, name) {
  await page.locator(`#t-${name}`).click();
  await ready(page, name);
}

// そのタブの読み込みが終わるまで待つ
async function ready(page, name) {
  await expect(page.locator(`#tab-${name}`)).toBeVisible();
  const loading = { users: "#userRows", groups: "#groupRows", tags: "#tagRows", limits: "#limitRows" }[name];
  if (loading) await expect(page.locator(loading)).not.toContainText("読み込み中");
  if (name === "home") await expect(page.locator("#homeInfo")).toContainText("集計時刻");
  if (name === "report") await expect(page.locator("#reportInfo")).toContainText("集計時刻");
  if (name === "apply") await expect(page.locator("#applyHead")).not.toHaveText("読み込み中…");
}

const dlg = (page) => page.locator("#dlg");

// 確認ダイアログを確かめて OK を押す。requireText があれば入力してから押す
async function confirm(page, { title, contains = [], requireText = null, ok = null } = {}) {
  const d = dlg(page);
  await expect(d).toBeVisible();
  if (title) await expect(page.locator("#dlgTitle")).toHaveText(title);
  for (const c of [].concat(contains)) await expect(page.locator("#dlgBody")).toContainText(c);
  if (ok) await expect(page.locator("#dlgOk")).toHaveText(ok);
  if (requireText !== null) {
    await expect(page.locator("#dlgOk")).toBeDisabled();
    await d.locator("label.confirm input").last().fill(requireText);
  }
  await expect(page.locator("#dlgOk")).toBeEnabled();
  await page.locator("#dlgOk").click();
  await expect(d).toBeHidden();
}

async function cancel(page) {
  await expect(dlg(page)).toBeVisible();
  await page.locator("#dlgCancel").click();
  await expect(dlg(page)).toBeHidden();
}

const toast = (page) => page.locator("#toast");
async function expectToast(page, text) { await expect(toast(page)).toContainText(text); }
async function expectNoError(page) { await expect(page.locator("#alert")).toBeHidden(); }
async function expectError(page, text) {
  await expect(page.locator("#alert")).toBeVisible();
  await expect(page.locator("#alertText")).toContainText(text);
}

// 表の中で、ある文字を含む行
const row = (page, tbody, text) => page.locator(`${tbody} tr`).filter({ hasText: text });

module.exports = { open, tab, ready, dlg, confirm, cancel, toast, expectToast, expectNoError, expectError, row };
