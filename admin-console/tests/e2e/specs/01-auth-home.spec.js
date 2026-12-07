// ログイン（Cognito。テストでは模擬の Cognito）と、ホーム（ダッシュボード）の表示
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.afterEach(() => env.setIdpUser(null));

test.describe("ログイン", () => {
  test("開くと Cognito でログインして、ホームが出る", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/127\.0\.0\.1:18765\/#home$/);
    await expect(page.locator("#tab-home")).toBeVisible();
    await expect(page.locator("#whoami")).toHaveText("admin@example.co.jp");
    await expect(page.locator("#envGw")).toHaveText("127.0.0.1:18080");
    await expect(page.locator("#envPool")).toHaveText("ap-northeast-1_TestPool1");
    await expect(page.locator("#envRegion")).toHaveText("ap-northeast-1");
  });

  test("管理者グループに入っていない人は入れない", async ({ page }) => {
    env.setIdpUser({ email: "a@example.co.jp", username: "sub-a", groups: ["claude-power"] });
    const r = await page.goto("/");
    expect(r.status()).toBe(403);
    await expect(page.locator("h1")).toHaveText("権限がありません");
    await expect(page.locator("body")).toContainText("a@example.co.jp は管理者グループ（claude-admins）に入っていないため");
    await expect(page.getByRole("link", { name: "別のアカウントでログインする" })).toBeVisible();
    expect((await page.request.get("/api/status")).status()).toBe(401);
  });

  test("画面以外からの書き込みは受け付けない", async ({ page }) => {
    await env.login(page.context());
    const r = await page.request.post("/api/groups", { data: { name: "x-evil" } });
    expect(r.status()).toBe(403);
  });

  test("ログアウトすると、ログアウトの画面になり、API を使えなくなる", async ({ page }) => {
    await ui.open(page, url, "home");
    await page.locator("#logoutBtn").click();
    await expect(page).toHaveURL(/\/logged-out$/);
    await expect(page.locator("h1")).toHaveText("ログアウトしました");
    expect((await page.request.get("/api/status")).status()).toBe(401);
    await page.getByRole("link", { name: "もう一度ログインする" }).click();
    await expect(page.locator("#whoami")).toHaveText("admin@example.co.jp");
  });

  test("ログインが切れたら、ログインし直して画面に戻る", async ({ page }) => {
    await ui.open(page, url, "users");
    env.bash("restart-console.sh");  // 管理画面を起動し直すと、セッションは消える
    await page.locator('#tab-users [data-reload="users"]').click();
    await expect(page.locator("#whoami")).toHaveText("admin@example.co.jp");
    await expect(page).toHaveURL(/\/#users$/);
    await expect(page.locator("#tab-users")).toBeVisible();
  });
});

test.describe("ホーム", () => {
  test.beforeEach(async ({ page }) => { await ui.open(page, url, "home"); });

  test("今月・今日の利用額と人数", async ({ page }) => {
    await expect(page.locator("#heroAmount")).toHaveText(/^\$2\.1[34]$/);
    const stats = page.locator("#heroStats");
    await expect(stats.locator("div").filter({ hasText: "今日" })).toContainText(/\$1\.6[34]/);
    await expect(stats.locator("div").filter({ hasText: "今月使った人" })).toContainText("2 人");
    await expect(stats.locator("div").filter({ hasText: "今月使った人" })).toContainText("登録 3 人（招待中 1・無効 0）");
  });

  test("よく使った人は金額の多い順", async ({ page }) => {
    const items = page.locator("#topUsers li");
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText("a@example.co.jp");
    await expect(items.nth(0)).toContainText("$1.7");
    await expect(items.nth(1)).toContainText("b@example.co.jp");
    await expect(page.locator("#topMore")).toHaveText("");
  });

  test("グループ別の利用額", async ({ page }) => {
    const power = ui.row(page, "#homeGroups", "claude-power");
    await expect(power).toContainText("$1.7");
    await expect(ui.row(page, "#homeGroups", "claude-admins")).toContainText("管理者権限");
  });

  test("確認が必要なこと（招待中・グループなし・既定の上限なし・反映の記録なし）", async ({ page }) => {
    const attn = page.locator("#attnList");
    await expect(attn).toContainText("1 人が、まだ初回のサインインをしていません");
    await expect(attn).toContainText("1 人がどのグループにも入っていません");
    await expect(attn).toContainText("全社の既定の上限が未設定です");
    await expect(attn).toContainText("この管理画面から反映した記録がありません");
    // 「確認が必要なこと」を今月の利用額より先に置き、急ぐもの（未反映）を先、参考の項目は後ろに小さく出す
    await expect(page.locator("#tab-home .home-top > .card").first().locator("h2")).toHaveText("確認が必要なこと");
    await expect(attn.locator("li").first()).toContainText("未反映");
    await expect(attn.locator("li.info")).toHaveCount(3);
  });

  test("確認が必要なことのボタンで、その画面へ移る", async ({ page }) => {
    await page.locator("#attnList li").filter({ hasText: "既定の上限なし" }).getByRole("button").click();
    await expect(page.locator("#tab-limits")).toBeVisible();
    await expect(page).toHaveURL(/#limits$/);
  });

  test("日ごとの利用額のグラフと表", async ({ page }) => {
    const cols = page.locator("#dailyChart .col");
    expect(await cols.count()).toBeGreaterThanOrEqual(28);
    await expect(page.locator("#dailyChart")).toHaveAttribute("aria-label", /合計 \$2\.1[34]/);
    // キーボードで今日の金額を出す
    await page.locator("#dailyChart").focus();
    await expect(page.locator("#dailyChart .ctip")).toContainText("今日・途中");
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator("#dailyChart .ctip")).toContainText("$0.50");
    // 表で見る
    await page.locator("details.tableview summary").click();
    await expect(page.locator("#dailyRows tr").first()).toContainText("（今日・途中）");
  });

  test("部署がないときの案内", async ({ page }) => {
    await expect(page.locator("#homeTags")).toContainText("部署はまだありません");
  });

  test("状態の表示（反映の記録がない）からの移動", async ({ page }) => {
    await expect(page.locator("#statusChip")).toHaveText("反映の記録がありません");
    await expect(page.locator("#applyMark")).toHaveText("未反映");
    await page.locator("#statusChip").click();
    await expect(page.locator("#tab-apply")).toBeVisible();
  });

  test("タブは矢印キーで移れる", async ({ page }) => {
    await page.locator("#t-home").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#t-users")).toBeFocused();
    await expect(page.locator("#tab-users")).toBeVisible();
    await page.keyboard.press("End");
    await expect(page.locator("#tab-apply")).toBeVisible();
    await page.keyboard.press("Home");
    await expect(page.locator("#tab-home")).toBeVisible();
  });
});
