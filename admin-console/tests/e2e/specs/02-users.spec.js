// ユーザー: 一覧・絞り込み・並べ替え・追加・グループの変更・無効化・削除
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.beforeEach(async ({ page }) => { await ui.open(page, url, "users"); });
test.afterEach(() => env.setMockFail(null));

const userRow = (page, email) => ui.row(page, "#userRows", email);
const mockUser = (email) => Object.values(env.mockState().users).find((u) => u.email === email);

test("一覧: 状態・グループ・利用額・上限", async ({ page }) => {
  await expect(page.locator("#userRows tr")).toHaveCount(3);
  const a = userRow(page, "a@example.co.jp");
  await expect(a).toContainText("有効");
  await expect(a).toContainText("claude-power");
  await expect(a.locator("td.num").nth(0)).toHaveText(/^\$1\.2[34]$/);
  await expect(a.locator("td.num").nth(2)).toHaveText(/^\$1\.7[34]$/);
  await expect(a).toContainText("上限なし ／ 上限なし ／ 上限なし");
  const c = userRow(page, "c@example.co.jp");
  await expect(c).toContainText("招待中");
  await expect(c).toContainText("なし（既定のモデル）");
  await expect(c.locator("td.num").nth(0)).toHaveText("$0.00");
});

test("絞り込み: メール・グループで絞り、合わなければ案内を出す", async ({ page }) => {
  await page.locator("#userFilter").fill("power");
  await expect(page.locator("#userRows tr")).toHaveCount(1);
  await expect(page.locator("#userRows")).toContainText("a@example.co.jp");
  await page.locator("#userFilter").fill("b@");
  await expect(page.locator("#userRows tr")).toHaveCount(1);
  await expect(page.locator("#userRows")).toContainText("b@example.co.jp");
  await page.locator("#userFilter").fill("該当なし");
  await expect(page.locator("#userRows")).toContainText("条件に合うユーザーはいません");
});

test("並べ替え: 金額の列で多い順にし、もう一度押すと戻す", async ({ page }) => {
  const daily = page.locator("#userTable button.sort[data-sort=daily]");
  await daily.click();
  await expect(page.locator("#userTable th:has(button[data-sort=daily])")).toHaveAttribute("aria-sort", "descending");
  const first = page.locator("#userRows tr td.strong");
  await expect(first.nth(0)).toHaveText("a@example.co.jp");
  await expect(first.nth(1)).toHaveText("b@example.co.jp");
  await daily.click();
  await expect(page.locator("#userTable th:has(button[data-sort=daily])")).toHaveAttribute("aria-sort", "none");
});

test("追加: メールアドレスの形を確かめる", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  await form.locator("input[name=email]").fill("not-an-email");
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await expect(form.locator(".ferr")).toContainText("メールアドレスの形で入力してください");
  await expect(form.locator("input[name=email]")).toHaveAttribute("aria-invalid", "true");
  expect(mockUser("not-an-email")).toBeUndefined();
});

test("追加: 既定のグループ（claude-standard）で招待する", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  await expect(form.locator(".groupChecks input[value=claude-standard]")).toBeChecked();
  await form.locator("input[name=email]").fill("new1@example.co.jp");
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.expectToast(page, "new1@example.co.jp を追加しました");
  const r = userRow(page, "new1@example.co.jp");
  await expect(r).toContainText("招待中");
  await expect(r).toContainText("claude-standard");
  await expect(form.locator("input[name=email]")).toHaveValue("");
  expect(mockUser("new1@example.co.jp").groups).toEqual(["claude-standard"]);
});

test("追加: 同じメールアドレスはエラーになる", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  await page.locator("#addUser input[name=email]").fill("a@example.co.jp");
  await page.locator("#addUser").getByRole("button", { name: "追加して招待メールを送る" }).click();
  await expect(page.locator("#alert")).toBeVisible();
  await page.locator("#alertClose").click();
  await expect(page.locator("#alert")).toBeHidden();
});

test("追加: 管理者グループに入れるときは確かめ、やめれば追加しない", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  await form.locator("input[name=email]").fill("boss@example.co.jp");
  await form.locator(".groupChecks input[value=claude-admins]").check();
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await expect(page.locator("#dlgTitle")).toHaveText("管理者権限を付けます");
  await ui.cancel(page);
  expect(mockUser("boss@example.co.jp")).toBeUndefined();
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.confirm(page, { title: "管理者権限を付けます", contains: "claude-admins", ok: "管理者権限を付ける" });
  await ui.expectToast(page, "boss@example.co.jp を追加しました");
  await expect(userRow(page, "boss@example.co.jp")).toContainText("管理者権限");
});

test("グループの変更: 新しいグループに入れて、古いグループから外す", async ({ page }) => {
  await page.getByRole("button", { name: "b@example.co.jp のグループと所属を変更" }).click();
  const body = page.locator("#dlgBody");
  await expect(body.locator("input[value=claude-standard]")).toBeChecked();
  await body.locator("input[value=claude-standard]").uncheck();
  await body.locator("input[value=claude-power]").check();
  await ui.confirm(page, { title: "グループと所属を変更", ok: "変更" });
  await ui.expectToast(page, "b@example.co.jp のグループと所属を変更しました");
  const r = userRow(page, "b@example.co.jp");
  await expect(r).toContainText("claude-power");
  await expect(r).not.toContainText("claude-standard");
  expect(mockUser("b@example.co.jp").groups).toEqual(["claude-power"]);
});

test("グループの変更: 追加に失敗したら元のグループのまま", async ({ page }) => {
  env.setMockFail("admin-add-user-to-group claude-standard");
  await page.getByRole("button", { name: "b@example.co.jp のグループと所属を変更" }).click();
  const body = page.locator("#dlgBody");
  await body.locator("input[value=claude-power]").uncheck();
  await body.locator("input[value=claude-standard]").check();
  await ui.confirm(page, { ok: "変更" });
  await ui.expectError(page, "グループの変更に失敗しました");
  expect(mockUser("b@example.co.jp").groups).toEqual(["claude-power"]);
});

test("グループの変更: やめれば何も変えない", async ({ page }) => {
  await page.getByRole("button", { name: "c@example.co.jp のグループと所属を変更" }).click();
  await page.locator("#dlgBody input[value=claude-power]").check();
  await ui.cancel(page);
  expect(mockUser("c@example.co.jp").groups).toEqual([]);
});

test("無効化と有効化", async ({ page }) => {
  await page.getByRole("button", { name: "c@example.co.jp を無効化" }).click();
  await ui.confirm(page, { title: "ユーザーを無効化", contains: "セッションも取り消します", ok: "無効化" });
  await ui.expectToast(page, "c@example.co.jp を無効化しました");
  const r = userRow(page, "c@example.co.jp");
  await expect(r).toContainText("無効");
  await expect(r).toHaveClass(/off/);
  expect(mockUser("c@example.co.jp").Enabled).toBe(false);
  await page.getByRole("button", { name: "c@example.co.jp を有効化" }).click();
  await ui.expectToast(page, "c@example.co.jp を有効化しました");
  await expect(userRow(page, "c@example.co.jp")).not.toHaveClass(/off/);
  expect(mockUser("c@example.co.jp").Enabled).toBe(true);
});

test("削除: メールアドレスを入力するまで削除できない", async ({ page }) => {
  await page.getByRole("button", { name: "new1@example.co.jp を削除" }).click();
  await expect(page.locator("#dlgTitle")).toHaveText("ユーザーを削除");
  const input = page.locator("#dlgBody label.confirm input");
  await input.fill("new1@example");
  await expect(page.locator("#dlgOk")).toBeDisabled();
  await input.fill("NEW1@example.co.jp");  // 大文字小文字は問わない
  await expect(page.locator("#dlgOk")).toBeEnabled();
  await page.locator("#dlgOk").click();
  await ui.expectToast(page, "new1@example.co.jp を削除しました");
  await expect(userRow(page, "new1@example.co.jp")).toHaveCount(0);
  expect(mockUser("new1@example.co.jp")).toBeUndefined();
});

test("上限ボタン: 利用上限の画面で、その人を選んだ状態にする", async ({ page }) => {
  await page.getByRole("button", { name: "b@example.co.jp の上限を設定" }).click();
  await ui.ready(page, "limits");
  const f = page.locator("#limitForm");
  await expect(f.locator("select[name=type]")).toHaveValue("user");
  await expect(f.locator("select[name=target] option:checked")).toHaveText("b@example.co.jp");
  await expect(f.locator("input[name=dollars]")).toBeFocused();
});

test("操作は監査ログに残り、キーは書かれない", async () => {
  const kinds = env.audit().map((x) => x.action || x.op || x.kind);
  expect(kinds.join(" ")).toMatch(/user/);
  const raw = require("fs").readFileSync(env.file("data", "audit.jsonl"), "utf8");
  expect(raw).not.toMatch(/wkey[A-Za-z0-9]{20,}/);
});
