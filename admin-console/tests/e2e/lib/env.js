// テスト環境（../up.sh で動かすゲートウェイ・管理画面・模擬の aws）を操作する
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const TESTS = path.resolve(__dirname, "../..");
const onWin = process.platform === "win32";

let wslTests = null;
// Windows では WSL の bash でスクリプトを動かす
function bash(rel, args = []) {
  const opt = { encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"] };
  if (!onWin) return execFileSync("bash", [path.join(TESTS, rel), ...args], opt);
  if (!wslTests) wslTests = execFileSync("wsl.exe", ["-e", "wslpath", "-a", TESTS.replace(/\\/g, "/")], opt).trim();
  return execFileSync("wsl.exe", ["-e", "bash", `${wslTests}/${rel}`, ...args], opt);
}

// テスト環境を作り直して、管理画面の URL（?t= 付き）を返す
// URL が出てから接続できるまで少し間があるため、このマシンから開けるまで待つ
async function fresh() {
  const out = bash("e2e/fresh.sh").trim().split("\n");
  const url = out[out.length - 1];
  if (!/\?t=/.test(url)) throw new Error("管理画面の URL を取れませんでした: " + out.join("\n"));
  for (let i = 0; i < 60; i++) {
    try { await fetch("http://127.0.0.1:18765/", { redirect: "manual" }); return url; } catch { /* まだ */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("管理画面に接続できません: " + url);
}

// URL のトークンを cookie に入れて、画面を開ける状態にする
async function login(context, url) {
  const token = new URL(url).searchParams.get("t");
  await context.addCookies([{ name: "acs", value: token, url: "http://127.0.0.1:18765", httpOnly: true, sameSite: "Strict" }]);
}

const file = (...p) => path.join(TESTS, ...p);
const readJson = (rel) => JSON.parse(fs.readFileSync(file(rel), "utf8"));
// 模擬の aws が持っている Cognito の状態（ユーザーとグループ）
const mockState = () => readJson("mock-state.json");
// 模擬の deploy.sh の終了コードと、1段あたりの待ち秒数
function setDeploy({ rc = 0, sleep = null } = {}) {
  fs.writeFileSync(file("gw", "fake-rc"), `${rc}\n`);
  if (sleep === null) fs.rmSync(file("gw", "fake-sleep"), { force: true });
  else fs.writeFileSync(file("gw", "fake-sleep"), `${sleep}\n`);
}
// 模擬の aws を失敗させる。1行に「操作名 グループ名」（グループ名は省略可）。null で元に戻す
function setMockFail(lines) {
  if (!lines) fs.rmSync(file("mock-fail"), { force: true });
  else fs.writeFileSync(file("mock-fail"), [].concat(lines).join("\n") + "\n");
}
// ゲートウェイの記録（PostgreSQL）に SQL を流す。利用額や、その日の所属グループを足すときに使う
// （wsl.exe の引数では引用符が崩れるため、ファイルに書いて渡す）
function sql(statement) {
  fs.writeFileSync(file("e2e", ".tmp.sql"), statement + "\n");
  bash("e2e/sql.sh");
}
// 今日の日付（UTC。ゲートウェイの日の区切り）
const todayUtc = () => new Date().toISOString().slice(0, 10);
// 管理画面が書き換える gateway.yaml.template
const template = () => fs.readFileSync(file("gw", "gateway.yaml.template"), "utf8");
// 操作の記録（監査ログ）
function audit() {
  const p = file("data", "audit.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

module.exports = { TESTS, bash, fresh, login, mockState, setDeploy, setMockFail, sql, todayUtc, template, audit, file };
