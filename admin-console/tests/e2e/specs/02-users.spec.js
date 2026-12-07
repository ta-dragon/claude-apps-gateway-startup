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

test("並べ替え: 金額の列は 多い順 → 少ない順 → 元の順", async ({ page }) => {
  const daily = page.locator("#userTable button.sort[data-sort=daily]");
  const th = page.locator("#userTable th:has(button[data-sort=daily])");
  const emails = page.locator("#userRows tr td.strong");
  await daily.click();
  await expect(th).toHaveAttribute("aria-sort", "descending");
  await expect(emails.nth(0)).toHaveText("a@example.co.jp");
  await expect(emails.nth(1)).toHaveText("b@example.co.jp");
  await expect(page.locator("#srStatus")).toHaveText("今日を多い順に並べました");
  await daily.click();
  await expect(th).toHaveAttribute("aria-sort", "ascending");
  await expect(emails.nth(0)).toHaveText("c@example.co.jp");
  await expect(emails.nth(2)).toHaveText("a@example.co.jp");
  await daily.click();
  await expect(th).toHaveAttribute("aria-sort", "none");
});

test("並べ替え: メールアドレスは A→Z → Z→A", async ({ page }) => {
  const btn = page.locator("#userTable button.sort[data-sort=email]");
  const emails = page.locator("#userRows tr td.strong");
  await btn.click();
  await expect(page.locator("#userTable th:has(button[data-sort=email])")).toHaveAttribute("aria-sort", "ascending");
  await expect(emails.nth(0)).toHaveText("a@example.co.jp");
  await btn.click();
  await expect(page.locator("#userTable th:has(button[data-sort=email])")).toHaveAttribute("aria-sort", "descending");
  await expect(emails.nth(0)).toHaveText("c@example.co.jp");
  // ほかの列を押すと、メールアドレスの並べ替えは外れる
  await page.locator("#userTable button.sort[data-sort=monthly]").click();
  await expect(page.locator("#userTable th:has(button[data-sort=email])")).toHaveAttribute("aria-sort", "none");
});

test("追加: メールアドレスの形を確かめる", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  await form.locator("[name=email]").fill("not-an-email");
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await expect(form.locator(".ferr")).toContainText("メールアドレスの形で入力してください");
  await expect(form.locator("[name=email]")).toHaveAttribute("aria-invalid", "true");
  expect(mockUser("not-an-email")).toBeUndefined();
});

test("追加: 既定のグループ（claude-standard）で招待する", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  await expect(form.locator(".groupChecks input[value=claude-standard]")).toBeChecked();
  await form.locator("[name=email]").fill("new1@example.co.jp");
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.expectToast(page, "new1@example.co.jp を追加しました");
  const r = userRow(page, "new1@example.co.jp");
  await expect(r).toContainText("招待中");
  await expect(r).toContainText("claude-standard");
  await expect(form.locator("[name=email]")).toHaveValue("");
  expect(mockUser("new1@example.co.jp").groups).toEqual(["claude-standard"]);
});

test("追加: 登録済みのメールアドレスは、送る前に止める", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  await page.locator("#addUser [name=email]").fill("A@example.co.jp");
  await page.locator("#addUser").getByRole("button", { name: "追加して招待メールを送る" }).click();
  await expect(page.locator("#addUser .ferr")).toContainText("すでに登録されています: a@example.co.jp");
  await ui.expectNoError(page);
});

test("追加: 管理者グループに入れるときは確かめ、やめれば追加しない", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  await form.locator("[name=email]").fill("boss@example.co.jp");
  await form.locator(".groupChecks input[value=claude-admins]").check();
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await expect(page.locator("#dlgTitle")).toHaveText("管理者権限を付けます");
  await ui.cancel(page);
  expect(mockUser("boss@example.co.jp")).toBeUndefined();
  await form.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.confirm(page, { title: "管理者権限を付けます", contains: "claude-admins", ok: "管理者権限を付ける" });
  await ui.expectToast(page, "boss@example.co.jp を追加しました");
  await expect(userRow(page, "boss@example.co.jp")).toContainText("管理者権限");
  // 続けて追加できるよう、グループの選択は残す
  await expect(form.locator(".groupChecks input[value=claude-admins]")).toBeChecked();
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
  // 描き直したあとも、その人の行の操作にフォーカスを戻す
  await expect(page.getByRole("button", { name: "c@example.co.jp を有効化" })).toBeFocused();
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
  await expect(page.locator("#userRows button:focus")).toHaveCount(1);
  expect(mockUser("new1@example.co.jp")).toBeUndefined();
});

test("上限ボタン: 利用上限の画面で、その人を選んだ状態にする", async ({ page }) => {
  await page.getByRole("button", { name: "b@example.co.jp の上限を設定" }).click();
  await ui.ready(page, "limits");
  const f = page.locator("#limitForm");
  await expect(f.locator("select[name=type]")).toHaveValue("user");
  await expect(f.locator("select[name=target] option:checked")).toHaveText("b@example.co.jp");
  await expect(f.locator("input[name=dollars_daily]")).toBeFocused();
});

test("まとめて追加: 何人も貼り付け、形の誤りと登録済みは送る前に止める", async ({ page }) => {
  await page.getByText("ユーザーを追加").click();
  const form = page.locator("#addUser");
  const email = form.locator("[name=email]");
  const send = form.getByRole("button", { name: "追加して招待メールを送る" });
  await email.fill("bulk1@example.co.jp\nnot-an-email");
  await send.click();
  await expect(form.locator(".ferr")).toContainText("メールアドレスの形で入力してください（例: yamada@example.co.jp）: not-an-email");
  await email.fill("bulk1@example.co.jp, a@example.co.jp");
  await send.click();
  await expect(form.locator(".ferr")).toContainText("すでに登録されています: a@example.co.jp");
  expect(mockUser("bulk1@example.co.jp")).toBeUndefined();
  await form.locator(".groupChecks input[value=claude-standard]").uncheck();
  await form.locator(".groupChecks input[value=claude-power]").check();
  await email.fill("bulk1@example.co.jp\nbulk2@example.co.jp\nBULK2@example.co.jp");  // 重なりは1人にまとめる
  await send.click();
  await ui.confirm(page, { title: "ユーザーをまとめて追加", contains: ["次の 2 人を追加", "bulk1@example.co.jp", "bulk2@example.co.jp", "グループ: claude-power"], ok: "2 人を追加して招待メールを送る" });
  await ui.expectToast(page, "2 人を追加しました。招待メールが届きます");
  await expect(email).toHaveValue("");
  await expect(userRow(page, "bulk2@example.co.jp")).toContainText("claude-power");
  expect(mockUser("bulk1@example.co.jp").groups).toEqual(["claude-power"]);
  expect(mockUser("bulk2@example.co.jp").groups).toEqual(["claude-power"]);
});

test("まとめて追加: 追加できなかった人は入力欄に残す", async ({ page }) => {
  env.setMockFail("admin-create-user");
  await page.getByText("ユーザーを追加").click();
  const email = page.locator("#addUser [name=email]");
  await email.fill("ng1@example.co.jp\nng2@example.co.jp");
  await page.locator("#addUser").getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.confirm(page, { title: "ユーザーをまとめて追加", ok: "2 人を追加して招待メールを送る" });
  await ui.expectError(page, "2 人は追加できませんでした（入力欄に残しています）");
  await expect(email).toHaveValue("ng1@example.co.jp\nng2@example.co.jp");
  await expect(page.locator("#addUser button[type=submit]")).toHaveText("追加して招待メールを送る");
});

test("選んでまとめて: グループと所属の変更・無効化・有効化", async ({ page }) => {
  const pick = (email) => userRow(page, email).getByRole("checkbox", { name: `${email} を選ぶ` });
  await expect(page.locator("#bulkBar")).toBeHidden();
  // 絞り込んだ行だけを、すべて選ぶ
  await page.locator("#userFilter").fill("bulk");
  await page.locator("#selAll").check();
  await expect(page.locator("#bulkCount")).toHaveText("2 人を選んでいます");
  await expect(page.locator("#bulkEnable")).toBeDisabled();
  await page.locator("#userFilter").fill("");
  await expect(pick("bulk1@example.co.jp")).toBeChecked();
  await expect(pick("a@example.co.jp")).not.toBeChecked();
  await expect(page.locator("#selAll")).not.toBeChecked();
  // 全員が入っているグループには、最初からチェックが付いている
  await page.locator("#bulkGroups").click();
  await expect(page.locator("#dlgBody input[value=claude-power]")).toBeChecked();
  await page.locator("#dlgBody input[value=claude-power]").uncheck();
  await page.locator("#dlgBody input[value=claude-standard]").check();
  await expect(page.locator("#dlgBody select[name=tag]")).toHaveValue("__keep");
  await ui.confirm(page, { title: "選んだ人のグループと所属を変更", contains: ["2 人:", "bulk1@example.co.jp", "bulk2@example.co.jp"], ok: "2 人を変更" });
  await ui.expectToast(page, "2 人を変更しました");
  expect(mockUser("bulk1@example.co.jp").groups).toEqual(["claude-standard"]);
  expect(mockUser("bulk2@example.co.jp").groups).toEqual(["claude-standard"]);
  await expect(page.locator("#bulkBar")).toBeHidden();
  // 無効化と有効化
  await pick("bulk1@example.co.jp").check();
  await pick("bulk2@example.co.jp").check();
  await page.locator("#bulkDisable").click();
  await ui.confirm(page, { title: "選んだ人を無効化", contains: "セッションも取り消します", ok: "2 人を無効化" });
  await ui.expectToast(page, "2 人を無効化しました");
  await expect(userRow(page, "bulk1@example.co.jp")).toHaveClass(/off/);
  expect(mockUser("bulk2@example.co.jp").Enabled).toBe(false);
  await pick("bulk1@example.co.jp").check();
  await pick("bulk2@example.co.jp").check();
  await expect(page.locator("#bulkDisable")).toBeDisabled();
  await page.locator("#bulkEnable").click();
  await ui.expectToast(page, "2 人を有効化しました");
  expect(mockUser("bulk1@example.co.jp").Enabled).toBe(true);
  await pick("a@example.co.jp").check();
  await page.locator("#bulkClear").click();
  await expect(page.locator("#bulkBar")).toBeHidden();
  await expect(pick("a@example.co.jp")).not.toBeChecked();
});

test("操作は監査ログに、操作した人と一緒に残り、キーは書かれない", async () => {
  const recs = env.audit();
  expect(recs.map((x) => x.action).join(" ")).toMatch(/user/);
  expect(recs.filter((x) => x.action === "user.create").every((x) => x.by === "admin@example.co.jp")).toBe(true);
  expect(env.consoleOut()).not.toMatch(/wkey[A-Za-z0-9]{20,}/);
});
