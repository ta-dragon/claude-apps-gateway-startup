// 部署: 入れ子の追加・入力の確かめ・所属の設定・目安額と使用率・編集・削除・ID の再利用の禁止
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.beforeEach(async ({ page }) => { await ui.open(page, url, "tags"); });

const tagRow = (page, label) => page.locator("#tagRows tr").filter({ has: page.locator("td").first().filter({ hasText: label }) });
const mockGroups = (email) => Object.values(env.mockState().users).find((u) => u.email === email).groups;

async function addTag(page, { parent = "", label, id, budget = "" }) {
  const adder = page.locator("#tab-tags details.adder");
  if (!(await adder.evaluate((d) => d.open))) await adder.locator("summary").click();
  const f = page.locator("#addTag");
  if (parent) await f.locator("select[name=parent]").selectOption({ label: parent });
  await f.locator("input[name=label]").fill(label);
  await f.locator("input[name=id]").fill(id);
  await f.locator("input[name=budget]").fill(budget);
  await f.getByRole("button", { name: "追加" }).click();
}

// ユーザーの画面で所属を変える
async function setUserTag(page, email, tagLabel) {
  await ui.tab(page, "users");
  await page.getByRole("button", { name: `${email} のグループと所属を変更` }).click();
  await page.locator("#dlgBody select[name=tag]").selectOption({ label: tagLabel });
  await ui.confirm(page, { ok: "変更" });
  await ui.expectToast(page, `${email} のグループと所属を変更しました`);
}

test("部署がないときの案内", async ({ page }) => {
  await expect(page.locator("#tagRows")).toContainText("まずいちばん上の部署（例: 営業部）を作ってください");
  await expect(page.locator("#tagInfo")).toHaveText("所属のない人 3 人 ／ 全 3 人");
});

test("追加: 表示名・ID・目安額を確かめる", async ({ page }) => {
  await addTag(page, { label: "", id: "sales" });
  await expect(page.locator("#addTag .ferr")).toContainText("表示名を入れてください（例: 営業部）");
  await addTag(page, { label: "営業部", id: "Sales!" });
  await expect(page.locator("#addTag .ferr")).toContainText("英小文字・数字・- を使い");
  await addTag(page, { label: "営業部", id: "sales", budget: "12.345" });
  await expect(page.locator("#addTag .ferr")).toContainText("ドルの金額で、小数2桁まで入れてください");
  expect(env.mockState().groups["tag-sales"]).toBeUndefined();
});

test("追加: いちばん上の部署と、その下の部署", async ({ page }) => {
  await addTag(page, { label: "営業部", id: "sales", budget: "500" });
  await ui.expectToast(page, "営業部 を追加しました");
  const top = tagRow(page, "営業部");
  await expect(top).toContainText("sales");
  await expect(top.locator("td.budget")).toContainText("$0.00 / $500.00");
  await addTag(page, { parent: "営業部", label: "第一課", id: "sales-1" });
  await ui.expectToast(page, "第一課 を追加しました");
  const child = tagRow(page, "第一課");
  await expect(child).toHaveClass(/child/);
  await expect(child).toHaveAttribute("data-depth", "1");
  // 段の深さに応じた字下げ（CSP のため JS で付ける）
  await expect(child.locator("td").first()).toHaveCSS("padding-left", "34px");
  await expect(tagRow(page, "営業部")).toContainText("削除不可：下に部署が 1 つ");
  expect(JSON.parse(env.mockState().groups["tag-sales-1"])).toMatchObject({ label: "第一課", parent: "tag-sales" });
});

test("追加: 同じ表示名・同じ ID は使えない", async ({ page }) => {
  await addTag(page, { label: "営業部", id: "sales-x" });
  await ui.expectError(page, "表示名「営業部」はすでにあります");
  await addTag(page, { label: "営業二部", id: "sales" });
  await ui.expectError(page, "ID sales はすでに使われています");
});

test("所属: 下の部署に入れると、上の部署にも入る", async ({ page }) => {
  await setUserTag(page, "a@example.co.jp", "営業部 / 第一課");
  await expect(ui.row(page, "#userRows", "a@example.co.jp")).toContainText("営業部 / 第一課");
  expect(mockGroups("a@example.co.jp").sort()).toEqual(["claude-power", "tag-sales", "tag-sales-1"]);
  await ui.tab(page, "tags");
  await expect(tagRow(page, "第一課").locator("td.num").first()).toHaveText("1");
  await expect(tagRow(page, "営業部").locator("td.num").first()).toHaveText("1（直属 0）");
  await expect(tagRow(page, "第一課")).toContainText("削除不可：所属 1 人");
  await expect(page.locator("#tagInfo")).toHaveText("所属のない人 2 人 ／ 全 3 人");
});

test("所属: ユーザーの絞り込みに部署の名前が使える", async ({ page }) => {
  await ui.tab(page, "users");
  await page.locator("#userFilter").fill("第一課");
  await expect(page.locator("#userRows tr")).toHaveCount(1);
  await expect(page.locator("#userRows")).toContainText("a@example.co.jp");
});

test("所属: ユーザーを追加するときに部署を選べる", async ({ page }) => {
  await ui.tab(page, "users");
  await page.getByText("ユーザーを追加").click();
  const f = page.locator("#addUser");
  await f.locator("[name=email]").fill("t1@example.co.jp");
  await f.locator("select[name=tag]").selectOption({ label: "営業部" });
  await f.getByRole("button", { name: "追加して招待メールを送る" }).click();
  await ui.expectToast(page, "t1@example.co.jp を追加しました");
  await expect(ui.row(page, "#userRows", "t1@example.co.jp")).toContainText("営業部");
  expect(mockGroups("t1@example.co.jp")).toContain("tag-sales");
});

test("目安額: 使用率の色と、タブ・ホームの印", async ({ page }) => {
  // その日の所属を記録に入れ、a の今日の利用額（$1.24 ほど）を部署に数えさせる
  env.sql(`UPDATE principal_groups SET groups='["claude-power","tag-sales","tag-sales-1"]' WHERE day='${env.todayUtc()}' AND principal='sub-a';`);
  await tagRow(page, "営業部").getByRole("button", { name: "営業部 の目安と表示名を変更" }).click();
  await page.locator("#dlgBody label").filter({ hasText: "今月の目安" }).locator("input").fill("1.5");
  await ui.confirm(page, { ok: "保存" });
  await ui.expectToast(page, "営業部 を保存しました");
  const top = tagRow(page, "営業部");
  await expect(top.locator("td.budget")).toHaveClass(/near/);
  await expect(top.locator("td.budget .pct")).toHaveText(/^8[0-9]%$/);
  await tagRow(page, "営業部").getByRole("button", { name: "営業部 の目安と表示名を変更" }).click();
  await page.locator("#dlgBody label").filter({ hasText: "今月の目安" }).locator("input").fill("1");
  await ui.confirm(page, { ok: "保存" });
  await expect(tagRow(page, "営業部").locator("td.budget")).toHaveClass(/over/);
  await expect(page.locator("#tagMark")).toHaveText("目安超え 1");
  await ui.tab(page, "home");
  await expect(page.locator("#attnList")).toContainText("営業部 が今月の目安の");
  await expect(page.locator("#homeTags li").filter({ hasText: "営業部" })).toHaveClass(/over/);
});

test("編集: 目安額の形を確かめ、表示名を変える", async ({ page }) => {
  await tagRow(page, "営業部").getByRole("button", { name: "営業部 の目安と表示名を変更" }).click();
  const budget = page.locator("#dlgBody label").filter({ hasText: "今月の目安" }).locator("input");
  const label = page.locator("#dlgBody label").filter({ hasText: "表示名" }).locator("input");
  await budget.fill("abc");
  await page.locator("#dlgOk").click();
  // ダイアログは閉じず、入力欄の下にエラーを出す。入力は残る
  await expect(page.locator("#dlg")).toBeVisible();
  await expect(page.locator("#dlgBody .ferr")).toHaveText("目安はドルの金額で、小数2桁まで入れてください（例: 500 や 120.50）");
  await expect(budget).toHaveAttribute("aria-invalid", "true");
  await expect(budget).toHaveValue("abc");
  await label.fill("");
  await budget.fill("");
  await page.locator("#dlgOk").click();
  await expect(page.locator("#dlgBody .ferr")).toHaveText("表示名を入れてください（例: 営業部）");
  await ui.expectNoError(page);
  // そのまま直して保存できる
  await label.fill("営業本部");
  await ui.confirm(page, { ok: "保存" });
  await ui.expectToast(page, "営業本部 を保存しました");
  await expect(tagRow(page, "営業本部").locator("td.muted")).toHaveText("なし");
  await ui.tab(page, "users");
  await expect(ui.row(page, "#userRows", "a@example.co.jp")).toContainText("営業本部 / 第一課");
});

test("削除: 人がいる部署は消せず、外してから表示名を入力して消す", async ({ page }) => {
  await setUserTag(page, "a@example.co.jp", "なし");
  expect(mockGroups("a@example.co.jp")).toEqual(["claude-power"]);
  await ui.tab(page, "tags");
  await tagRow(page, "第一課").getByRole("button", { name: "第一課 を削除" }).click();
  await ui.confirm(page, { title: "部署を削除", requireText: "第一課", ok: "削除する" });
  await ui.expectToast(page, "第一課 を削除しました");
  await expect(tagRow(page, "第一課")).toHaveCount(0);
  // 上の部署には t1 が直属で残っている
  await expect(tagRow(page, "営業本部")).toContainText("削除不可：所属 1 人");
  expect(env.mockState().groups["tag-sales-1"]).toBeUndefined();
});

test("削除した部署の ID は使い回せない", async ({ page }) => {
  await addTag(page, { parent: "営業本部", label: "新一課", id: "sales-1" });
  await ui.expectError(page, "ID sales-1 は削除した部署で使っていたため使えません");
});
