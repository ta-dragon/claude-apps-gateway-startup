// 反映（デプロイ）: 反映の記録がないとき・反映の流れ（CodeBuild）・実行中の保存の禁止・未反映の差分・失敗・反映先の食い違い
const fs = require("fs");
const { test, expect } = require("@playwright/test");
const env = require("../lib/env");
const ui = require("../lib/ui");

test.describe.configure({ mode: "serial" });
let url;
test.beforeAll(async () => { url = await env.fresh(); });
test.beforeEach(async ({ page }) => { env.setDeploy({ rc: 0 }); await ui.open(page, url, "apply"); });

const OPUS = "claude-opus-5-5", SONNET = "claude-sonnet-5-5";
const step = (page, name) => page.locator(`#applySteps li[data-step=${name}]`);
const box = (page, group, model) => page.locator(`[id="gm-${group}-${model}"]`);
const groupRow = (page, name) => page.locator("#groupRows tr").filter({ has: page.locator("div.strong", { hasText: new RegExp(`^${name}`) }) });

// 「反映する」を押し、確認画面で反映先を確かめて始める
async function startApply(page) {
  await page.locator("#applyBtn").click();
  await ui.confirm(page, { title: "反映する", contains: ["123456789012", "127.0.0.1:18080", "ap-northeast-1_TestPool1", "ap-northeast-1", "claude-gateway-console-apply"], ok: "反映する" });
}
async function waitDone(page) {
  await expect(page.locator("#applyMark")).toBeHidden({ timeout: 45_000 });
  await expect(page.locator("#applyBtn")).toBeEnabled();
}
async function saveModels(page) {
  await page.locator("#savePolicies").click();
  await ui.confirm(page, { title: "モデルを保存", ok: "保存" });
  await ui.expectToast(page, "保存しました");
}

test("反映の記録がないとき: 全グループの反映後のモデルを出す", async ({ page }) => {
  await expect(page.locator("#applyHead")).toHaveText("反映の記録がありません");
  await expect(page.locator("#applyHead")).toHaveClass(/warn/);
  await expect(step(page, "apply")).toHaveClass("now");
  await expect(step(page, "apply")).toHaveAttribute("aria-current", "step");
  await expect(step(page, "edit")).toHaveClass("done");
  const table = page.locator("#applyDiff table");
  await expect(table.locator("tbody tr").filter({ hasText: "claude-standard" })).toContainText("記録なし");
  await expect(table.locator("tbody tr").filter({ hasText: "claude-standard" })).toContainText("Claude Sonnet 5.5, Claude Haiku 5.5");
  await expect(table.locator("tbody tr").last()).toContainText("既定のモデル");
  await expect(page.locator("#applyBtn")).toHaveText("反映する");
  await expect(page.locator("#logBox")).toBeHidden();
});

test("確認画面でやめれば反映しない", async ({ page }) => {
  await page.locator("#applyBtn").click();
  await ui.cancel(page);
  await expect(page.locator("#applyMark")).toHaveText("未反映");
  await expect(page.locator("#logBox")).toBeHidden();
});

test("反映: 実行中の表示から、すべて届いた状態になる", async ({ page }) => {
  env.setDeploy({ rc: 0, sleep: 1 });
  await startApply(page);
  await expect(page.locator("#applyMark")).toHaveText("実行中");
  await expect(page.locator("#statusChip")).toHaveText("反映を実行中…");
  await expect(page.locator("#applyBtn")).toBeDisabled();
  await expect(page.locator("#logBox")).toHaveAttribute("open", "");
  await waitDone(page);
  await expect(page.locator("#applyHead")).toHaveText("保存済みの変更は、すべて利用者に届いています");
  await expect(page.locator("#applyHead")).toHaveClass(/ok/);
  await expect(page.locator("#applyResult")).toContainText("反映が終わりました");
  await expect(page.locator("#applyLog")).toContainText("=== Deploy Complete ===");
  await expect(page.locator("#applyBtn")).toHaveText("もう一度反映する");
  await expect(page.locator("#statusChip")).toBeHidden();
  for (const s of ["edit", "save", "apply"]) await expect(step(page, s)).toHaveClass("done");
  await expect(page.locator("#logPath")).toContainText("CodeBuild claude-gateway-console-apply:");
  await expect(page.locator("#logPath")).toContainText("admin@example.co.jp が開始");
  await expect(page.locator("#applyLog")).toContainText("管理画面で確認した版の gateway.yaml.template を取りました");
});

test("未保存の変更があれば、保存しに行くよう案内する", async ({ page }) => {
  await ui.tab(page, "groups");
  await box(page, "claude-standard", OPUS).check();
  await ui.tab(page, "apply");
  await expect(step(page, "save")).toHaveClass("now");
  const msg = page.locator("#applyDiff .msg").filter({ hasText: "まだ保存していない変更があります" });
  await msg.getByRole("button", { name: "保存しに行く" }).click();
  await ui.ready(page, "groups");
  await expect(box(page, "claude-standard", OPUS)).toBeChecked();
});

test("保存して未反映: 変わるグループを今と反映後で並べ、ほかの画面にも印を出す", async ({ page }) => {
  await ui.tab(page, "groups");
  await box(page, "claude-standard", OPUS).check();
  await saveModels(page);
  await expect(groupRow(page, "claude-standard")).toContainText("反映待ち");
  await expect(page.locator("#policyMsgs")).toContainText("まだ利用者に届いていないものがあります");
  await ui.tab(page, "home");
  await expect(page.locator("#attnList")).toContainText("保存したモデル設定のうち 1 件が、まだ利用者に届いていません");
  await expect(page.locator("#statusChip")).toHaveText("保存済みで未反映の変更があります");
  await ui.tab(page, "apply");
  await expect(page.locator("#applyHead")).toHaveText("利用者にまだ届いていない変更が 1 件あります");
  await expect(page.locator("#applyResult")).toBeEmpty();  // 前回の「終わりました」は出さない
  const r = page.locator("#applyDiff table.difftable").first().locator("tbody tr");
  await expect(r).toHaveCount(1);
  await expect(r.locator("td").nth(1)).toHaveText("Claude Sonnet 5.5, Claude Haiku 5.5");
  await expect(r.locator("td").nth(2)).toContainText("Claude Opus 5.5, Claude Sonnet 5.5, Claude Haiku 5.5");
  await expect(r).toContainText("変わる");
  await expect(page.locator("#applyDiff summary").filter({ hasText: "変わらないグループ" })).toBeVisible();
});

test("反映の実行中は、モデルを保存できない", async ({ page }) => {
  env.setDeploy({ rc: 0, sleep: 4 });
  await page.locator("#applyBtn").click();
  await ui.confirm(page, { ok: "反映する" });
  await expect(page.locator("#applyMark")).toHaveText("実行中");
  await ui.tab(page, "groups");
  await box(page, "claude-standard", SONNET).uncheck();
  await page.locator("#savePolicies").click();
  await ui.confirm(page, { ok: "保存" });
  await ui.expectError(page, "反映の実行中は、モデル設定を保存できません");
  await ui.tab(page, "home");
  await expect(page.locator("#attnList")).toContainText("モデル設定を利用者に反映しています");
  await ui.tab(page, "apply");
  await waitDone(page);
  // 反映が終わると「反映待ち」は消える
  await ui.tab(page, "groups");
  await expect(groupRow(page, "claude-standard")).not.toContainText("反映待ち");
  await page.locator("#resetPolicies").click();
  await ui.confirm(page, { ok: "取り消す" });
});

test("実行中に画面を読み込み直しても、続きを追える", async ({ page }) => {
  env.setDeploy({ rc: 0, sleep: 2 });
  await page.locator("#applyBtn").click();
  await ui.confirm(page, { ok: "反映する" });
  await expect(page.locator("#applyMark")).toHaveText("実行中");
  await page.reload();
  await expect(page.locator("#applyState")).toHaveText("実行中です。10〜15分かかります…");
  await expect(page.locator("#applyLog")).toContainText("Claude Gateway Deploy");
  await waitDone(page);
  await expect(page.locator("#applyLog")).toContainText("=== Deploy Complete ===");
});

test("ほかの画面にいても、反映が終わったことを知らせる", async ({ page }) => {
  env.setDeploy({ rc: 0, sleep: 3 });
  await startApply(page);
  await expect(page.locator("#applyMark")).toHaveText("実行中");
  await ui.tab(page, "home");
  await expect(page.locator("#toast")).toContainText("反映が終わりました", { timeout: 45_000 });
});

test("判定の順番だけを変えたときは、順番で比べる表を開いて出す", async ({ page }) => {
  await ui.tab(page, "groups");
  await page.locator("#orderBox summary").click();
  await page.getByRole("button", { name: "1行目を下へ" }).click();
  await expect(page.locator("#draftState")).toContainText("未保存の変更があります（判定の順番）");
  await page.locator("#savePolicies").click();
  await ui.confirm(page, { contains: "判定の順番だけが変わります", ok: "保存" });
  await ui.expectToast(page, "保存しました");
  await ui.tab(page, "apply");
  await expect(page.locator("#applyHead")).toHaveText("利用者にまだ届いていない変更があります");
  const cmp = page.locator("#applyDiff details").filter({ hasText: "判定の順番で比べる" });
  await expect(cmp).toHaveAttribute("open", "");
  await expect(cmp.locator("li.chg").first()).toBeVisible();
});

test("失敗: 失敗を示し、未反映のまま残す。直してもう一度反映できる", async ({ page }) => {
  env.setDeploy({ rc: 1, sleep: 0 });
  await startApply(page);
  await expect(page.locator("#applyResult")).toContainText("反映に失敗しました。利用者の設定は前のままです", { timeout: 30_000 });
  await expect(page.locator("#applyLog")).toContainText("simulated failure");
  await expect(page.locator("#logBox")).toHaveAttribute("open", "");
  await expect(page.locator("#applyMark")).toHaveText("未反映");
  await ui.tab(page, "home");
  await expect(page.locator("#attnList")).toContainText("前回の反映が失敗しました");
  await ui.tab(page, "apply");
  env.setDeploy({ rc: 0, sleep: 0 });
  await startApply(page);
  await waitDone(page);
  await expect(page.locator("#applyHead")).toHaveText("保存済みの変更は、すべて利用者に届いています");
});

test("反映済みの設定に残るグループは、反映するまで削除できない", async ({ page }) => {
  await ui.tab(page, "groups");
  await page.locator("#tab-groups details.adder summary").click();
  await page.locator("#addGroup input[name=name]").fill("claude-temp");
  await page.locator(`#addGroup .modelChecks input[value=${OPUS}]`).check();
  await page.locator("#addGroup").getByRole("button", { name: "追加" }).click();
  await expect(groupRow(page, "claude-temp")).toBeVisible();
  await ui.tab(page, "apply");
  await startApply(page);
  await waitDone(page);
  await ui.tab(page, "groups");
  await page.getByRole("button", { name: "claude-temp のモデルを既定と同じにする" }).click();
  await saveModels(page);
  await expect(groupRow(page, "claude-temp")).toContainText("削除不可：反映済みの設定に残っています（反映すると消せます）");
  await ui.tab(page, "apply");
  await startApply(page);
  await waitDone(page);
  await ui.tab(page, "groups");
  await groupRow(page, "claude-temp").getByRole("button", { name: "claude-temp を削除" }).click();
  await ui.confirm(page, { requireText: "claude-temp", ok: "削除する" });
  await expect(groupRow(page, "claude-temp")).toHaveCount(0);
});

test("反映先（CodeBuild の .env）が画面の接続先と食い違うときは、deploy.sh を実行しない", async ({ page }) => {
  const p = env.file("gw", ".env");
  const orig = fs.readFileSync(p, "utf8");
  try {
    fs.writeFileSync(p, orig.replace("GATEWAY_HOSTNAME=127.0.0.1:18080", "GATEWAY_HOSTNAME=other.example.co.jp"));
    await startApply(page);
    await waitDone(page);
    await expect(page.locator("#applyResult")).toContainText("反映に失敗しました");
    await expect(page.locator("#applyLog")).toContainText("other.example.co.jp");
    await expect(page.locator("#applyLog")).toContainText("デプロイしていません");
    await expect(page.locator("#applyLog")).not.toContainText("Claude Gateway Deploy");
  } finally {
    fs.writeFileSync(p, orig);
  }
});
