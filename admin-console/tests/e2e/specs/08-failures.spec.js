// 失敗したときの画面: Cognito の操作の失敗、ゲートウェイが止まっているとき
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.afterEach(() => env.setMockFail(null));

test("Cognito の一覧が取れないときは、エラーを出す", async ({ page }) => {
  env.setMockFail("list-users");
  await env.login(page.context(), url);
  await page.goto("/#users");
  await ui.expectError(page, "InternalErrorException");
  // 直れば再読み込みで出る
  env.setMockFail(null);
  await page.locator('#tab-users [data-reload="users"]').click();
  await expect(page.locator("#userRows")).toContainText("a@example.co.jp");
  await ui.tab(page, "home");
  await ui.expectNoError(page);  // タブを移るとエラーは消える
});

test("グループの削除に失敗したら、グループは残る", async ({ page }) => {
  await ui.open(page, url, "groups");
  await page.locator("#tab-groups details.adder summary").click();
  await page.locator("#addGroup input[name=name]").fill("claude-tmp");
  await page.locator("#addGroup").getByRole("button", { name: "追加" }).click();
  const row = page.locator("#groupRows tr").filter({ hasText: "claude-tmp" });
  await expect(row).toBeVisible();
  env.setMockFail("delete-group claude-tmp");
  await row.getByRole("button", { name: "claude-tmp を削除" }).click();
  await ui.confirm(page, { requireText: "claude-tmp", ok: "削除する" });
  await ui.expectError(page, "InternalErrorException");
  await expect(row).toBeVisible();
  expect(env.mockState().groups["claude-tmp"]).toBeDefined();
});

test("ユーザーの追加に失敗したら、エラーを出して入力を残す", async ({ page }) => {
  env.setMockFail("admin-create-user");
  await ui.open(page, url, "users");
  await page.locator("#tab-users details.adder summary").click();
  await page.locator("#addUser input[name=email]").fill("ng@example.co.jp");
  await page.locator("#addUser").getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.expectError(page, "InternalErrorException");
  await expect(page.locator("#addUser input[name=email]")).toHaveValue("ng@example.co.jp");
  await expect(page.locator("#addUser button[type=submit]")).toBeEnabled();
});

test.describe("ゲートウェイが止まっているとき", () => {
  test.beforeAll(() => { env.bash("e2e/stop-gateway.sh"); });

  test("ユーザーの画面: 接続できないと示し、「読み込み中…」のままにしない", async ({ page }) => {
    await env.login(page.context(), url);
    await page.goto("/#users");
    await ui.expectError(page, "ゲートウェイに接続できません");
    await expect(page.locator("#userRows")).toContainText("読み込めませんでした");
  });

  test("ホーム: 接続できないと示す", async ({ page }) => {
    await env.login(page.context(), url);
    await page.goto("/#home");
    await ui.expectError(page, "ゲートウェイに接続できません");
    await expect(page.locator("#homeInfo")).toHaveText("読み込めませんでした");
  });

  test("利用料の集計は失敗を示し、CSV を出せない", async ({ page }) => {
    await env.login(page.context(), url);
    await page.goto("/#report");
    await expect(page.locator("#reportInfo")).toContainText("の集計に失敗しました");
    await expect(page.locator("#alert")).toBeVisible();
    await expect(page.locator("#csv")).toBeDisabled();
  });

  test("上限の画面: 接続できないと示す", async ({ page }) => {
    await env.login(page.context(), url);
    await page.goto("/#limits");
    await ui.expectError(page, "ゲートウェイに接続できません");
    await expect(page.locator("#limitRows")).toContainText("読み込めませんでした");
  });
});
