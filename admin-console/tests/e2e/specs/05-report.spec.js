// 利用料: 集計単位・期間・入力の確かめ・CSV
const fs = require("fs");
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.beforeEach(async ({ page }) => { await ui.open(page, url, "report"); });

const addDays = (s, n) => { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const today = env.todayUtc(), yesterday = addDays(today, -1);

// 昨日〜今日（試験用の利用額が入っている日）を集計する
async function run(page, by, start = yesterday, end = today) {
  const f = page.locator("#reportForm");
  await f.locator("select[name=by]").selectOption(by);
  await f.locator("input[name=start]").fill(start);
  await f.locator("input[name=end]").fill(end);
  await f.getByRole("button", { name: "集計" }).click();
}

test("開くと今月をユーザーごとに集計する", async ({ page }) => {
  const f = page.locator("#reportForm");
  await expect(f.locator("select[name=preset]")).toHaveValue("thisMonth");
  await expect(f.locator("input[name=start]")).toHaveValue(today.slice(0, 8) + "01");
  await expect(page.locator("#reportHead")).toContainText("メールアドレス");
  await expect(page.locator("#reportRows")).toContainText("b@example.co.jp");
  await expect(page.locator("#csv")).toBeEnabled();
});

test("ユーザーごと: 名前・金額・合計", async ({ page }) => {
  await run(page, "actor");
  const a = ui.row(page, "#reportRows", "a@example.co.jp");
  await expect(a).toContainText("A");
  await expect(a.locator("td.num")).toHaveText(/^\$1\.7[34]$/);
  await expect(ui.row(page, "#reportRows", "b@example.co.jp").locator("td.num")).toHaveText("$0.40");
  await expect(page.locator("#reportFoot")).toContainText("合計");
  await expect(page.locator("#reportFoot td.total")).toHaveText(/^\$2\.1[34]$/);
  await expect(page.locator("#reportInfo")).toContainText(`${yesterday} 〜 ${today}（UTC の日） ・ 2 行`);
});

test("グループごと: 複数所属は重複して数えると示す", async ({ page }) => {
  await run(page, "rbac_group_id");
  await expect(page.locator("#reportHead")).toContainText("グループ");
  await expect(ui.row(page, "#reportRows", "claude-power").locator("td.num")).toHaveText(/^\$1\.7[34]$/);
  await expect(ui.row(page, "#reportRows", "claude-standard").locator("td.num")).toHaveText("$0.40");
  await expect(page.locator("#reportFoot")).toContainText("複数所属の人は重複して数えます");
});

test("部署ごと: 部署の記録がなければ案内を出す", async ({ page }) => {
  await run(page, "tag");
  await expect(page.locator("#reportHead")).toContainText("部署");
  await expect(page.locator("#reportRows")).toContainText("この期間の利用はありません");
  await expect(page.locator("#reportFoot td.total")).toHaveText("$0.00");
});

test("期間: 終了日が開始日より前・31日を超えるとエラー", async ({ page }) => {
  await run(page, "actor", today, yesterday);
  await expect(page.locator("#reportForm .ferr")).toHaveText("終了日は開始日と同じ日か、それより後にしてください");
  await run(page, "actor", addDays(today, -40), today);
  await expect(page.locator("#reportForm .ferr")).toHaveText("一度に集計できるのは31日までです");
});

test("期間: 選んだ期間で日付が入り、日付を変えると「日付を指定」になる", async ({ page }) => {
  const f = page.locator("#reportForm");
  await f.locator("select[name=preset]").selectOption("last7");
  await expect(f.locator("input[name=start]")).toHaveValue(addDays(today, -6));
  await expect(f.locator("input[name=end]")).toHaveValue(today);
  await f.locator("select[name=preset]").selectOption("lastMonth");
  await expect(f.locator("input[name=end]")).toHaveValue(addDays(today.slice(0, 8) + "01", -1));
  await f.locator("input[name=start]").fill(yesterday);
  await expect(f.locator("select[name=preset]")).toHaveValue("custom");
});

test("CSV: 表示中の集計結果を、期間の入った名前で保存する", async ({ page }) => {
  await run(page, "actor");
  await expect(page.locator("#reportInfo")).toContainText("2 行");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#csv").click()]);
  expect(dl.suggestedFilename()).toBe(`usage-users-${yesterday}_${today}.csv`);
  const text = fs.readFileSync(await dl.path(), "utf8");
  expect(text.charCodeAt(0)).toBe(0xfeff);  // Excel 向けの BOM
  const lines = text.slice(1).split("\r\n");
  expect(lines[0]).toBe("email,name,user_id,usd");
  expect(lines).toContainEqual('"b@example.co.jp","B","sub-b",0.40');
});

test("CSV: グループごとの集計も保存できる", async ({ page }) => {
  await run(page, "rbac_group_id");
  await expect(page.locator("#reportHead")).toContainText("グループ");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#csv").click()]);
  expect(dl.suggestedFilename()).toBe(`usage-groups-${yesterday}_${today}.csv`);
  const lines = fs.readFileSync(await dl.path(), "utf8").slice(1).split("\r\n");
  expect(lines[0]).toBe("group,usd");
  expect(lines).toContainEqual('"claude-standard",0.40');
});
