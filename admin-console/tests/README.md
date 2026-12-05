# 管理画面のテスト

管理画面（`console.py`）を、実物のゲートウェイ・PostgreSQL・模擬の `aws` コマンドと組み合わせて試すテストです。WSL（Ubuntu）で動かします。AWS には接続しません。

## 準備（PC ごとに1回）

1. 必要なものを入れます。

   ```bash
   sudo apt install -y python3-yaml postgresql curl
   ```

2. テスト用の PostgreSQL の利用者とデータベースを作ります。名前とパスワードは `gateway-test.yaml` に合わせてあります（テスト専用で、外には出ません）。

   ```bash
   sudo service postgresql start
   sudo -u postgres psql -c "CREATE ROLE u LOGIN PASSWORD 'p'"
   sudo -u postgres createdb -O u claude_gateway
   ```

   テーブルは、ゲートウェイが初めて起動したときに作ります。

3. 実物のゲートウェイ（Claude Code の `claude gateway`、構築手順書と同じ固定版 v2.1.326）を取ってきます。`.bin/claude` に保存し、公開されているチェックサムと照合します。約 350MB あり、Git には入れません。

   ```bash
   bash get-claude.sh
   ```

   別の場所にある実行ファイルを使うときは、`CLAUDE_BIN` にそのパスを入れてください。

`up.sh` は毎回 `sudo -n service postgresql start` を試します。sudo にパスワードが要る環境では、先に手で PostgreSQL を起動しておいてください。

## 実行

```bash
cd admin-console/tests
bash runall.sh
```

テストごとにテスト環境を作り直し、各テストの `== 結果: PASS n / FAIL n` の行と、失敗した行だけを出します。`t5.sh` は合計の行を出さず、`PASS 重複行を追加しない` の1行だけを出します。

1つだけ流すときは `bash run1.sh t3.sh` のようにします（`.py` のテストは `python3 t9.py` で直接流せます）。

## 画面を触って確かめる

```bash
bash dev-up.sh
```

テスト環境を作り直し、デモ用の部署と利用額を入れてから、管理画面の URL（`http://127.0.0.1:18765/?t=...`）を表示します。Windows のブラウザで開けます。状態を残したまま管理画面だけを起動し直すときは `bash restart-console.sh` を使います。

## 中身

| ファイル | 内容 |
| --- | --- |
| `up.sh` | テスト環境を起動する。PostgreSQL に試験用の利用額を入れ、実物のゲートウェイ（18080）と管理画面（18765）を動かす |
| `runall.sh`・`run1.sh` | 全テスト・1つのテストを、環境を作り直してから流す |
| `dev-up.sh`・`demo-tags.sh`・`restart-console.sh` | 画面を手で確かめるための補助 |
| `t1.sh` | 管理画面 API（ユーザー・グループ・上限・利用料、キーが漏れないこと） |
| `t2.py` | `gateway.yaml.template` の書き換えと、書き換えた設定で実物のゲートウェイが起動するか |
| `t3.sh` | 反映（deploy.sh）の流れ |
| `t4.sh` | 反映中に管理画面を止めても deploy.sh が最後まで動くか（手で流す。`runall.sh` には入れていない） |
| `t5.sh` | 既にある行と同じグループを追加しても、モデル設定の行が重複しないか |
| `t6.sh` | 部署（入れ子の部・課・係） |
| `t7.sh` | 反映の etag・反映先・二重起動、所属変更の失敗時の戻し、グループ削除、部署 ID の再利用 |
| `t8.py` | 管理 API キーの送信先の制限と、`/effective` のページのたどり方 |
| `t9.py` | ホーム（`/api/dashboard`）の集計 |
| `bin/aws` | `aws` CLI の模擬（cognito-idp・secretsmanager・sts の一部）。状態は `mock-state.json` に持つ |
| `gwdir/` | 試験用のゲートウェイのフォルダ。`gateway.yaml.template` と `scripts/stamp-config.sh` は anthropic-on-aws の claude-apps-gateway から持ってきたもの、`scripts/deploy.sh` は模擬 |
| `gateway-test.yaml` | 実物のゲートウェイを試験用に動かす設定 |
| `get-claude.sh` | 実物のゲートウェイを `.bin/claude` に取ってくる |

テストを流すと、`gw/`・`data/`・`console.out`・`mock-state.json`・`mock.log` ができます。どれも `.gitignore` で除外しています。テストが終わっても、最後に起動したゲートウェイと管理画面は動いたままです。
