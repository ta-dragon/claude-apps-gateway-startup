// E2E を始める前の確認。Windows では WSL を起こしたままにする（終わったら止める）
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

module.exports = async () => {
  const bin = process.env.CLAUDE_BIN || path.resolve(__dirname, "../../.bin/claude");
  if (!process.env.CLAUDE_BIN && !fs.existsSync(bin)) {
    throw new Error(`ゲートウェイの実行ファイルがありません（${bin}）。先に WSL で admin-console/tests/get-claude.sh を実行してください。`);
  }
  if (process.platform !== "win32") return;
  // wsl.exe がすべて終わると WSL が止まり、裏で動かしているテスト環境も止まるため
  const keep = spawn("wsl.exe", ["-e", "sleep", "infinity"], { stdio: "ignore", windowsHide: true });
  return async () => { keep.kill(); };
};
