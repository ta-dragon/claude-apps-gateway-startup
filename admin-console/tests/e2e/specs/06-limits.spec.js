// 利用上限: 全社・グループ・ユーザーの上限の設定・上書き・上限なし・削除と、ほかの画面への反映
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.beforeEach(async ({ page }) => { await ui.open(page, url, "limits"); });

async function setLimit(page, { type, target = null, period = "monthly", dollars = null, unlimited = false, confirmText = null }) {
  const f = page.locator("#limitForm");
  await f.locator("select[name=type]").selectOption(type);
  if (target) await f.locator("select[name=target]").selectOption({ label: target });
  if (unlimited) await f.locator(`input[name=unlimited_${period}]`).check();
  else await f.locator(`input[name=dollars_${period}]`).fill(dollars);
  await f.getByRole("button", { name: "設定" }).click();
  if (confirmText !== false) await ui.confirm(page, { title: "上限を設定", contains: confirmText ? [confirmText] : [], ok: "設定" });
}
const limitRow = (page, name, per) => page.locator("#limitRows tr").filter({ has: page.locator("td.strong", { hasText: name }) }).filter({ has: page.locator("td", { hasText: new RegExp(`^${per}$`) }) });

test("上限がないときの案内: 対象を「全社の既定値」にしておく", async ({ page }) => {
  await expect(page.locator("#limitRows")).toContainText("上限は1件も登録されていません。今は全員が無制限です");
  await expect(page.locator("#limitForm select[name=type]")).toHaveValue("organization");
  await expect(page.locator("#limitTarget")).toBeHidden();
  for (const p of ["daily", "weekly", "monthly"]) await expect(page.locator(`#now-${p}`)).toHaveText("未設定");
});

test("全社の既定値: 対象の欄を隠し、設定するとホームの注意が消える", async ({ page }) => {
  await page.locator("#limitForm select[name=type]").selectOption("organization");
  await expect(page.locator("#limitTarget")).toBeHidden();
  await setLimit(page, { type: "organization", dollars: "100", confirmText: "全社の既定値 の月の上限を $100.00 にします" });
  await ui.expectToast(page, "全社の既定値 の月の上限を $100.00 にしました");
  const r = limitRow(page, "全社の既定値", "月");
  await expect(r).toContainText("全社");
  await expect(r.locator("td.num")).toHaveText("$100.00");
  await ui.tab(page, "home");
  await expect(page.locator("#attnList")).not.toContainText("全社の既定の上限が未設定です");
});

test("金額の形を確かめる", async ({ page }) => {
  await setLimit(page, { type: "organization", dollars: "百ドル", confirmText: false });
  await expect(page.locator("#limitForm .ferr")).toContainText("ドルの金額で、小数2桁まで入れてください");
  await expect(page.locator("#dlg")).toBeHidden();
});

test("同じ対象・同じ期間は上書きする", async ({ page }) => {
  await setLimit(page, { type: "organization", dollars: "$1,200.50" });
  await ui.expectToast(page, "$1,200.50 にしました");
  await expect(page.locator("#limitRows tr")).toHaveCount(1);
  await expect(limitRow(page, "全社の既定値", "月").locator("td.num")).toHaveText("$1,200.50");
  await expect(page.locator("#now-monthly")).toHaveText("設定済み: $1,200.50");
  await expect(page.locator("#limitForm input[name=dollars_monthly]")).toHaveValue("");
});

test("グループ（1人あたり）: グループの画面にも出る", async ({ page }) => {
  await setLimit(page, { type: "rbac_group", target: "claude-standard", period: "daily", dollars: "5", confirmText: "この部署・グループの一人ひとりに効きます" });
  await expect(limitRow(page, "claude-standard", "日")).toContainText("グループ");
  await ui.tab(page, "groups");
  await expect(page.locator("#groupRows tr").filter({ hasText: "claude-standard" }).first()).toContainText("$5.00 ／ — ／ —");
});

test("上限なし: 金額の欄を使えなくし、「上限なし」で登録する", async ({ page }) => {
  await page.locator("#limitForm input[name=unlimited_weekly]").check();
  await expect(page.locator("#limitForm input[name=dollars_weekly]")).toBeDisabled();
  await expect(page.locator("#limitForm input[name=dollars_daily]")).toBeEnabled();
  await setLimit(page, { type: "user", target: "b@example.co.jp", period: "weekly", unlimited: true, confirmText: "上限なし にします" });
  await expect(limitRow(page, "b@example.co.jp", "週").locator("td.num")).toHaveText("上限なし");
});

test("ユーザー: 上限を超えた人はホームに「上限到達」と出る", async ({ page }) => {
  // b は今日 $0.40 使っている
  await setLimit(page, { type: "user", target: "b@example.co.jp", period: "daily", dollars: "0.30" });
  await ui.tab(page, "users");
  await expect(ui.row(page, "#userRows", "b@example.co.jp")).toContainText("$0.30（個人） ／ 上限なし（個人） ／ $1,200.50（全社）");
  await expect(ui.row(page, "#userRows", "a@example.co.jp")).toContainText("上限なし ／ 上限なし ／ $1,200.50（全社）");
  await ui.tab(page, "home");
  const item = page.locator("#attnList li").filter({ hasText: "上限到達" });
  await expect(item).toContainText("b@example.co.jp が日の上限の 133%（$0.40 / $0.30）");
  await item.getByRole("button", { name: "上限を見る" }).click();
  await ui.ready(page, "limits");
  await expect(page.locator("#limitForm select[name=target] option:checked")).toHaveText("b@example.co.jp");
});

test("部署がないときは、部署を対象に選べない", async ({ page }) => {
  await page.locator("#limitForm select[name=type]").selectOption("tag");
  await expect(page.locator("#limitTargetLabel")).toHaveText("部署");
  await expect(page.locator("#limitForm select[name=target] option")).toHaveCount(0);
  await page.locator("#limitForm input[name=dollars_monthly]").fill("10");
  await page.locator("#limitForm").getByRole("button", { name: "設定" }).click();
  await expect(page.locator("#limitForm .ferr")).toHaveText("対象を選んでください");
});

test("絞り込み", async ({ page }) => {
  await page.locator("#limitFilter").fill("b@");
  await expect(page.locator("#limitRows tr")).toHaveCount(2);
  await page.locator("#limitFilter").fill("該当なし");
  await expect(page.locator("#limitRows")).toContainText("条件に合う上限はありません");
});

test("削除すると次の順位の上限が効く", async ({ page }) => {
  await page.getByRole("button", { name: "b@example.co.jp の日の上限を削除" }).click();
  await ui.confirm(page, { title: "上限を削除", contains: "ユーザー b@example.co.jp の日の上限（$0.30）を削除します", ok: "削除する" });
  await ui.expectToast(page, "上限を削除しました");
  await expect(limitRow(page, "b@example.co.jp", "日")).toHaveCount(0);
  await ui.tab(page, "users");
  // b は claude-standard のグループの上限（日 $5.00）になる
  await expect(ui.row(page, "#userRows", "b@example.co.jp")).toContainText("$5.00（claude-standard）");
});

test("ユーザーを削除すると、その人の上限も消える", async ({ page }) => {
  await ui.tab(page, "users");
  await page.getByRole("button", { name: "b@example.co.jp を削除" }).click();
  await ui.confirm(page, { requireText: "b@example.co.jp", ok: "削除する" });
  await ui.expectToast(page, "b@example.co.jp を削除しました");
  await ui.tab(page, "limits");
  await expect(page.locator("#limitRows")).not.toContainText("b@example.co.jp");
  await expect(page.locator("#limitRows")).not.toContainText("Cognito にいない人");
});

test("日・週・月をまとめて設定し、空欄の期間は変えない", async ({ page }) => {
  const f = page.locator("#limitForm");
  await f.locator("select[name=type]").selectOption("rbac_group");
  await f.locator("select[name=target]").selectOption({ label: "claude-standard" });
  await expect(page.locator("#now-daily")).toHaveText("設定済み: $5.00");
  await expect(page.locator("#now-weekly")).toHaveText("未設定");
  await f.getByRole("button", { name: "設定" }).click();
  await expect(f.locator(".ferr")).toHaveText("日・週・月のどれかに金額を入れるか、「上限なし」を選んでください");
  await f.locator("input[name=dollars_weekly]").fill("20");
  await f.locator("input[name=unlimited_monthly]").check();
  await f.getByRole("button", { name: "設定" }).click();
  await ui.confirm(page, { title: "上限を設定", contains: "claude-standard（1人あたり） の週の上限を $20.00、月の上限を 上限なし にします", ok: "設定" });
  await ui.expectToast(page, "claude-standard の週の上限を $20.00、月の上限を 上限なし にしました");
  await expect(limitRow(page, "claude-standard", "日").locator("td.num")).toHaveText("$5.00");
  await expect(limitRow(page, "claude-standard", "週").locator("td.num")).toHaveText("$20.00");
  await expect(limitRow(page, "claude-standard", "月").locator("td.num")).toHaveText("上限なし");
  // 設定したあとも同じ対象を選んだままで、入力欄は空に戻る
  await expect(f.locator("select[name=target] option:checked")).toHaveText("claude-standard");
  await expect(page.locator("#now-weekly")).toHaveText("設定済み: $20.00");
  await expect(f.locator("input[name=unlimited_monthly]")).not.toBeChecked();
  await expect(f.locator("input[name=dollars_monthly]")).toBeEnabled();
});
