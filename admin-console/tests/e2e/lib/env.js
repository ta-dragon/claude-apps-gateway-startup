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

// テスト環境を作り直して、管理画面の URL を返す
// 起動の表示が出てから接続できるまで少し間があるため、このマシンから開けるまで待つ
async function fresh() {
  const out = bash("e2e/fresh.sh").trim().split("\n");
  const url = out[out.length - 1];
  if (!/^http:\/\/127\.0\.0\.1:18765\/$/.test(url)) throw new Error("管理画面の URL を取れませんでした: " + out.join("\n"));
  await waitConsole();
  return url;
}

// 管理画面にこのマシンから接続できるまで待つ（Windows では、WSL で管理画面を起動し直してから転送が戻るまで間がある）
async function waitConsole() {
  for (let i = 0; i < 60; i++) {
    try { await fetch("http://127.0.0.1:18765/healthz"); return; } catch { /* まだ */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("管理画面に接続できません: http://127.0.0.1:18765/");
}

// 状態を消さずに管理画面だけを起動し直し、接続できるまで待つ（セッションは消える）
async function restartConsole() {
  bash("restart-console.sh");
  await waitConsole();
}

// 模擬の Cognito でログインする人。null で既定（管理者の admin@example.co.jp）に戻す
function setIdpUser(user) {
  if (!user) fs.rmSync(file("idp-user.json"), { force: true });
  else fs.writeFileSync(file("idp-user.json"), JSON.stringify(user));
}

// 模擬の Cognito でログインし、このブラウザ（context）にセッションのクッキーを入れる
async function login(context) {
  setIdpUser(null);
  const r = await context.request.get("http://127.0.0.1:18765/login");
  if (!r.ok()) throw new Error(`ログインできません: HTTP ${r.status()} ${await r.text()}`);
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
// 模擬の S3 のファイル（管理画面のテンプレートと記録の置き場所）
const BUCKET = "claude-gateway-console-test";
const s3File = (key) => file("s3", BUCKET, key);
// 管理画面が書き換える gateway.yaml.template（S3 の今の版）と、その版の数
const template = () => fs.readFileSync(s3File("gateway.yaml.template"), "utf8");
const templateVersions = () => fs.readdirSync(file("s3", ".v", BUCKET, "gateway.yaml.template")).length;
// 管理画面の出力（監査ログもここに1行の JSON で出る）
const consoleOut = () => fs.readFileSync(file("console.out"), "utf8");
function audit() {
  return consoleOut().split("\n").filter((l) => l.startsWith('{"type": "audit"')).map((l) => JSON.parse(l));
}

module.exports = { TESTS, bash, fresh, restartConsole, login, setIdpUser, mockState, setDeploy, setMockFail, sql, todayUtc, template, templateVersions, s3File, audit, consoleOut, file };
