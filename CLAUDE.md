# CLAUDE.md

このリポジトリで作業する Claude Code 向けのメモです。別の PC で作業を再開するときも、まずここを読んでください。

## 返答の言語

返答・進捗の一言・作業の報告・コミットメッセージは、すべて日本語で書いてください。

## このリポジトリにあるもの

claude-apps-gateway（anthropic-on-aws の Claude 用ゲートウェイ）を AWS に構築し、運用するための資料と道具です。

| パス | 内容 |
| --- | --- |
| `claude-apps-gateway-構築手順書.html` | 構築手順書（Cognito 認証・50ユーザー想定）。元の原稿は claude.ai のドキュメントにあり、この HTML はそこから書き出したもの |
| `admin-console/` | 作業用 PC（WSL）で動かす、ローカル専用の管理画面。使い方は `admin-console/README.md` |
| `.impeccable/config.json` | impeccable スキルのデザイン検査の設定 |

次のファイル・フォルダはコミットしません: `aws-icons/`、`test2.sh`、`admin-console/data/`（利用者のメールアドレスが入る）、`.impeccable/critique/`、`admin-console/tests/.bin/`（ゲートウェイの実行ファイル）、`admin-console/tests/e2e/node_modules/`・`test-results/`・`playwright-report/`。

## 管理画面（admin-console）

### 構成

- `console.py`: サーバー。Python 標準ライブラリと PyYAML だけを使い、AWS には `aws` CLI を subprocess で呼び出します。既定のポートは 18765 で、起動時に表示されるトークン付きの URL で開きます。
- `static/index.html`・`app.js`・`style.css`: 画面。ビルドの手順はありません。
- 画面のタブ: ホーム / ユーザー / グループとモデル / 部署 / 利用料 / 利用上限 / 反映（デプロイ）。

### 起動（WSL）

```bash
export AWS_PROFILE=claude-gw
export AWS_REGION=ap-northeast-1
cd ~/admin-console          # このリポジトリの admin-console を置いた場所
python3 console.py
```

読み取る環境変数:

| 変数 | 既定値・意味 |
| --- | --- |
| `GATEWAY_DIR` | `~/anthropic-on-aws/claude-apps-gateway/cdk`。ここの `gateway.yaml.template` と `.env` を読み、反映では `scripts/deploy.sh` を実行する |
| `GW` | ゲートウェイの URL。なければ `.env` の `GATEWAY_HOSTNAME` から作る |
| `POOL_ID` | Cognito のユーザープール ID。なければ `.env` の `OIDC_ISSUER` から取る |
| `AWS_REGION` | なければ `AWS_DEFAULT_REGION` |
| `ADMIN_KEY_SECRET` | 管理 API の書き込み用キーを入れた Secrets Manager の名前。既定は `<GATEWAY_NAME>-admin-write-key` |
| `CONSOLE_PORT` | 18765 |
| `CONSOLE_DATA_DIR` | `admin-console/data` |

Windows には `python3` がありません（Microsoft Store の案内が出るだけ）。Windows 側で構文の確認などをするときは `python` を使ってください。

### 守ること

- CSP が厳しいので、HTML にインラインの `style` 属性や `<script>` を書かないでください。見た目は `style.css` に書き、動的に変える値は JavaScript の `el.style` で設定します。
- `admin-console/` のファイルの改行は LF です。手順書の HTML は CRLF です。
- 秘密の値（管理 API のキー、トークン、`.env` の中身）を画面やログに出さないでください。
- 「使えるモデル」の一覧は `gateway.yaml.template` の `models:` から作ります（`console.py` の `catalog()`）。モデルを増やすときは、画面ではなく `models:` に追加します。
- モデルの設定（`managed.policies`）は上から順に判定し、最初に当てはまった行を使います。最後の `match: {}` の行は、画面では「既定のモデル」と呼んでいます。
- ゲートウェイが記録するのは、ユーザーごと・日ごとの利用額だけです。トークン数やリクエスト数は取れません。

### テスト

テストは `admin-console/tests/` にあり、WSL で `bash runall.sh` を実行して流します。実物のゲートウェイ（`get-claude.sh` で取ってくる）と PostgreSQL を使うので、新しい PC では最初に `admin-console/tests/README.md` の「準備」を済ませてください。

管理画面を変えたら、次を確かめてください。

1. `node --check admin-console/static/app.js` と `python -m py_compile admin-console/console.py` が通る。
2. `bash runall.sh` で全テストが通る。`console.py` が返すメッセージを変えたときも流す（`t7.sh` などがメッセージの文言を見ている）。
3. Windows の PowerShell で、`admin-console/tests/e2e` の E2E テスト（`npx playwright test`）が通る。画面の文言・動きを変えたときは必ず流し、新しい画面や操作を足したら `specs/` にテストも足す。E2E はブラウザ（Edge）で画面を操作し、通知や確認ダイアログの文言も見ている。
4. `bash dev-up.sh` でテスト環境を起動し、変えた画面をブラウザで開いて確かめる。

E2E を書くときの注意:
- 保存などの操作のあとは、完了の通知（`ui.expectToast`）を待ってから次の画面へ移る。待たないと、保存が終わる前に次の画面が読み込まれる。
- サーバーが `warn` を返すと、成功の通知はその注意で上書きされる。通知を確かめるときは、最後に出る文言を見る。

## 構築手順書

- 原稿は claude.ai のドキュメント（docs コネクタ）にあります。プロジェクト ID `cc0f66a2-93cd-4c72-86e4-ec75b4ecdf2f`、ドキュメントのノード ID `955cd887-6750`、タブ ID `2ad92d7d-9717`。
- 手順書を直すときは、先にドキュメントの原稿を直し、そこから HTML を書き出してこのリポジトリの HTML を置き換えます。前の PC では、書き出した HTML に画像を埋め込み、目次と CSS を付ける Python スクリプトを一時フォルダで使っていました。このスクリプトもリポジトリには入っていないので、別の PC では作り直しが必要です。
- 管理画面の画面や動きを変えたら、手順書の「運用」章にある「管理画面（admin-console）で操作する」と `admin-console/README.md` も合わせて直してください。

## コミット

- 頼まれたときだけコミットします。
- メッセージは日本語で、内容が分かる1行目を書き、最後に次の行を付けます。

```
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
```

## そのほか

- 前の PC では、ポート 8765 で利用者の別のアプリ（autopilot）が動いていました。このリポジトリとは関係ないので、同じものが動いていても止めたり触ったりしないでください。
