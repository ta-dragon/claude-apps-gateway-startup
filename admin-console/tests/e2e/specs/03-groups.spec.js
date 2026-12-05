// グループとモデル: チェックの下書き・未保存の印・保存・取り消し・既定に戻す・グループの追加と削除・判定の順番
const fs = require("fs");
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.beforeEach(async ({ page }) => { await ui.open(page, url, "groups"); });

const OPUS = "claude-opus-5-5", SONNET = "claude-sonnet-5-5", HAIKU = "claude-haiku-5-5";
const groupRow = (page, name) => page.locator("#groupRows tr").filter({ has: page.locator("div.strong", { hasText: new RegExp(`^${name}`) }) });
const box = (page, group, model) => page.locator(`[id="gm-${group}-${model}"]`);
const baseBox = (page, model) => page.locator(`#gm-default-${model}`);
// テンプレートの policies を読み取る（行ごとのグループとモデル）
function savedPolicies() {
  const t = env.template();
  const block = t.slice(t.indexOf("managed:"), t.indexOf("\nadmin:"));
  return [...block.matchAll(/- match: \{(.*?)\}[\s\S]*?availableModels: \[(.*?)\]/g)].map((m) => ({
    groups: (m[1].match(/groups: \[(.*?)\]/) || [, ""])[1].split(",").map((s) => s.trim()).filter(Boolean),
    models: m[2].split(",").map((s) => s.trim()),
  }));
}

test("一覧: グループごとの使えるモデルと、削除できない理由", async ({ page }) => {
  for (const m of [OPUS, SONNET, HAIKU]) await expect(box(page, "claude-power", m)).toBeChecked();
  await expect(box(page, "claude-standard", OPUS)).not.toBeChecked();
  await expect(box(page, "claude-standard", SONNET)).toBeChecked();
  await expect(baseBox(page, HAIKU)).toBeChecked();
  await expect(baseBox(page, OPUS)).not.toBeChecked();
  await expect(groupRow(page, "claude-admins")).toContainText("管理者権限");
  await expect(groupRow(page, "claude-admins")).toContainText("claude-power と共通の設定");
  await expect(groupRow(page, "claude-power")).toContainText("削除不可：所属 1 人");
  await expect(groupRow(page, "claude-admins")).toContainText("削除不可：モデルの設定で使用中");
  await expect(page.locator("#draftState")).toHaveText("保存済みです（利用者に届けるには反映が必要です）");
  await expect(page.locator("#savePolicies")).toBeDisabled();
});

test("チェックを変えると未保存の印が付き、戻すと消える", async ({ page }) => {
  await box(page, "claude-standard", OPUS).check();
  await expect(page.locator("#dirtyMark")).toBeVisible();
  await expect(groupRow(page, "claude-standard")).toContainText("未保存");
  await expect(page.locator("#statusChip")).toHaveText("モデルに未保存の変更があります");
  await expect(page.locator("#draftState")).toContainText("未保存の変更があります（1 グループのモデル）");
  await expect(page.locator("#savePolicies")).toBeEnabled();
  await box(page, "claude-standard", OPUS).uncheck();
  await expect(page.locator("#dirtyMark")).toBeHidden();
  await expect(groupRow(page, "claude-standard")).not.toContainText("未保存");
  await expect(page.locator("#savePolicies")).toBeDisabled();
});

test("共通の行のグループだけを変え、戻すと行も元の形に戻る", async ({ page }) => {
  await box(page, "claude-admins", OPUS).uncheck();
  await expect(groupRow(page, "claude-admins")).toContainText("未保存");
  await expect(groupRow(page, "claude-power")).not.toContainText("未保存");
  await page.locator("#orderBox summary").click();
  await expect(page.locator("#policyRows tr")).toHaveCount(4);
  await box(page, "claude-admins", OPUS).check();
  await expect(page.locator("#policyRows tr")).toHaveCount(3);
  await expect(page.locator("#dirtyMark")).toBeHidden();
});

test("モデルを全部外すと赤字になり、保存できない", async ({ page }) => {
  await box(page, "claude-standard", SONNET).uncheck();
  await box(page, "claude-standard", HAIKU).uncheck();
  await expect(groupRow(page, "claude-standard")).toContainText("モデルを1つ以上選んでください");
  await expect(page.locator("#draftState")).toHaveText("直す必要があるところがあります（赤字）");
  await expect(page.locator("#savePolicies")).toBeDisabled();
});

test("未保存のまま他の画面へ移っても下書きは残り、ホームにも出る", async ({ page }) => {
  await box(page, "claude-standard", OPUS).check();
  await ui.tab(page, "home");
  await expect(page.locator("#attnList")).toContainText("まだ保存していない変更があります");
  await expect(page.locator("#dirtyMark")).toBeVisible();
  await ui.tab(page, "groups");
  await expect(box(page, "claude-standard", OPUS)).toBeChecked();
});

test("変更を取り消すと保存済みの内容に戻る", async ({ page }) => {
  await box(page, "claude-standard", OPUS).check();
  await page.locator("#resetPolicies").click();
  await ui.confirm(page, { title: "変更を取り消す", ok: "取り消す" });
  await expect(box(page, "claude-standard", OPUS)).not.toBeChecked();
  await expect(page.locator("#dirtyMark")).toBeHidden();
});

test("保存: 確認画面にグループごとの変化を出し、テンプレートに書く", async ({ page }) => {
  await box(page, "claude-standard", OPUS).check();
  await page.locator("#savePolicies").click();
  await ui.confirm(page, {
    title: "モデルを保存",
    contains: ["保存しただけでは利用者に届きません", "claude-standard", "Claude Sonnet 5.5, Claude Haiku 5.5 → Claude Opus 5.5, Claude Sonnet 5.5, Claude Haiku 5.5"],
    ok: "保存",
  });
  await ui.expectToast(page, "保存しました");
  await expect(page.locator("#dirtyMark")).toBeHidden();
  await expect(page.locator("#draftState")).toHaveText("保存済みです（利用者に届けるには反映が必要です）");
  const std = savedPolicies().find((p) => p.groups.includes("claude-standard"));
  expect(std.models).toEqual([OPUS, SONNET, HAIKU]);
  expect(fs.readdirSync(env.file("data", "backups")).length).toBeGreaterThan(0);
});

test("既定に戻す: そのグループの設定を外し、既定のモデルにする", async ({ page }) => {
  await groupRow(page, "claude-standard").getByRole("button", { name: "claude-standard のモデルを既定と同じにする" }).click();
  await expect(box(page, "claude-standard", HAIKU)).toBeChecked();
  await expect(box(page, "claude-standard", SONNET)).not.toBeChecked();
  await expect(groupRow(page, "claude-standard")).toContainText("既定と同じ");
  await page.locator("#savePolicies").click();
  await ui.confirm(page, { ok: "保存" });
  await ui.expectToast(page, "保存しました");
  expect(savedPolicies().some((p) => p.groups.includes("claude-standard"))).toBe(false);
});

test("既定のモデルを変える", async ({ page }) => {
  await baseBox(page, SONNET).check();
  await expect(page.locator("#groupRows tr.baserow")).toContainText("未保存");
  // 既定と同じグループも、既定に合わせて変わる
  await expect(box(page, "claude-standard", SONNET)).toBeChecked();
  await page.locator("#savePolicies").click();
  await ui.confirm(page, { contains: "既定のモデル", ok: "保存" });
  await ui.expectToast(page, "保存しました");
  const pols = savedPolicies();
  expect(pols[pols.length - 1]).toEqual({ groups: [], models: [SONNET, HAIKU] });
});

test("グループの追加: 名前の形を確かめる", async ({ page }) => {
  await page.getByText("グループを追加").click();
  const f = page.locator("#addGroup");
  await f.locator("input[name=name]").fill("営業");
  await f.getByRole("button", { name: "追加" }).click();
  await expect(f.locator(".ferr")).toContainText("英数字で始め");
});

test("グループの追加: モデルを選ばなければ既定と同じ", async ({ page }) => {
  await page.getByText("グループを追加").click();
  const f = page.locator("#addGroup");
  await f.locator("input[name=name]").fill("claude-sales");
  await f.locator("input[name=description]").fill("営業部");
  await f.getByRole("button", { name: "追加" }).click();
  await ui.expectToast(page, "このグループ用のモデル設定がないため、既定のモデルを使います");
  const r = groupRow(page, "claude-sales");
  await expect(r).toContainText("営業部");
  await expect(r).toContainText("既定と同じ");
  await expect(r.getByRole("button", { name: "claude-sales を削除" })).toBeVisible();
  expect(env.mockState().groups["claude-sales"]).toBe("営業部");
});

test("グループの追加: モデルを選ぶと、そのモデルを保存する", async ({ page }) => {
  await page.getByText("グループを追加").click();
  const f = page.locator("#addGroup");
  await f.locator("input[name=name]").fill("claude-dev");
  await f.locator(`.modelChecks input[value=${OPUS}]`).check();
  await f.getByRole("button", { name: "追加" }).click();
  await ui.expectToast(page, "モデル設定をテンプレートに追加しました");
  await expect(box(page, "claude-dev", OPUS)).toBeChecked();
  await expect(box(page, "claude-dev", HAIKU)).not.toBeChecked();
  expect(savedPolicies().find((p) => p.groups.includes("claude-dev")).models).toEqual([OPUS]);
});

test("グループの追加: 未保存の変更があるときはモデル付きで追加できない", async ({ page }) => {
  await box(page, "claude-dev", HAIKU).check();
  await page.getByText("グループを追加").click();
  const f = page.locator("#addGroup");
  await f.locator("input[name=name]").fill("claude-x");
  await f.locator(`.modelChecks input[value=${OPUS}]`).check();
  await f.getByRole("button", { name: "追加" }).click();
  await ui.expectError(page, "モデルに未保存の変更があります");
  expect(env.mockState().groups["claude-x"]).toBeUndefined();
});

test("グループの削除: 名前を入力して削除する", async ({ page }) => {
  await groupRow(page, "claude-sales").getByRole("button", { name: "claude-sales を削除" }).click();
  await ui.confirm(page, { title: "グループを削除", requireText: "claude-sales", ok: "削除する" });
  // 反映の記録がないときは、成功の通知のあとに「稼働中の設定は確かめていない」という注意が出る
  await ui.expectToast(page, "反映した記録がないため");
  await expect(groupRow(page, "claude-sales")).toHaveCount(0);
  expect(env.mockState().groups["claude-sales"]).toBeUndefined();
});

test("判定の順番: 行の追加・入力の確かめ・並べ替え・外す", async ({ page }) => {
  // ふだんは閉じている詳しい設定
  await expect(page.locator("#orderBox")).not.toHaveAttribute("open", "");
  await expect(page.locator("#orderBox summary")).toHaveText("詳しい設定: 判定の順番（2つ以上のグループに入っている人がいるときだけ）");
  await page.locator("#orderBox summary").click();
  const rows = page.locator("#policyRows tr");
  const n = await rows.count();
  await page.locator("#addPolicy").click();
  await expect(rows).toHaveCount(n + 1);
  const added = rows.nth(n - 1);
  await expect(added).toContainText("対象グループを入力してください");
  await expect(page.locator("#savePolicies")).toBeDisabled();
  await added.locator("input.groups").fill("claude-future");
  await added.locator("input.groups").press("Tab");
  await expect(rows.nth(n - 1)).toContainText("Cognito にないグループ: claude-future");
  await expect(page.locator("#savePolicies")).toBeEnabled();
  // 保存ボタンは判定の順番の表のあとにあり、ここで編集しても見える
  await page.locator("#addPolicy").scrollIntoViewIfNeeded();
  await expect(page.locator("#savePolicies")).toBeInViewport();
  // 一番上へ動かす
  for (let i = n - 1; i > 0; i--) await rows.nth(i).getByRole("button", { name: `${i + 1}行目を上へ` }).click();
  await expect(rows.nth(0).locator("input.groups")).toHaveValue("claude-future");
  await expect(rows.nth(0).getByRole("button", { name: "1行目を上へ" })).toBeDisabled();
  // 動かした行のボタンにフォーカスが付いていき、移動を読み上げで知らせる
  await expect(rows.nth(0).getByRole("button", { name: "1行目を下へ" })).toBeFocused();
  await expect(page.locator("#srStatus")).toHaveText("2行目を1行目に移しました");
  await expect(rows.nth(0)).toContainText("追加");
  // 最後の行（既定のモデル）は動かせない
  await expect(rows.nth(n)).toContainText("上のどの行にも当てはまらない人");
  await expect(rows.nth(n).getByRole("button")).toHaveCount(0);
  await rows.nth(0).getByRole("button", { name: "1行目を外す" }).click();
  await expect(rows).toHaveCount(n);
  await expect(rows.nth(0).getByRole("button", { name: "1行目を外す" })).toBeFocused();
});

test("編集中にテンプレートがほかで変わったら、保存は失敗する", async ({ page }) => {
  await box(page, "claude-dev", SONNET).check();
  fs.appendFileSync(env.file("gw", "gateway.yaml.template"), "# ほかで変更\n");
  await page.locator("#savePolicies").click();
  await ui.confirm(page, { ok: "保存" });
  await ui.expectError(page, "gateway.yaml.template がほかで変更されています");
  await page.locator('#tab-groups [data-reload="groups"]').click();
  await expect(page.locator("#policyMsgs")).toContainText("編集中に設定ファイルがほかで変更されました");
  await page.locator("#resetPolicies").click();
  await ui.confirm(page, { ok: "取り消す" });
  await expect(page.locator("#policyMsgs")).not.toContainText("編集中に設定ファイルがほかで変更されました");
});
