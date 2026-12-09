# 管理画面のテスト

管理画面（`console.py`）を、実物のゲートウェイ・PostgreSQL・模擬の `aws` コマンド・模擬の Cognito と組み合わせて試すテストです。WSL（Ubuntu）で動かします。AWS には接続しません。

AWS では S3・CodeBuild・CloudWatch Logs・Cognito のログインを使いますが、テストではどれも模擬に置き換えます。S3 は `s3/` のファイル（版つき）、CodeBuild の反映は、S3 に `apply-request.json` が置かれたら（EventBridge の代わりに）`aws/apply.sh` を `gw/`（模擬の deploy.sh が入ったゲートウェイのフォルダ）で裏で動かし、Cognito のログイン画面は `fake_idp.py`（127.0.0.1:18090）が自動で通します。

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

## E2E テスト（ブラウザで画面を操作する）

`e2e/` には、ブラウザで管理画面を実際に操作して確かめるテストがあります（Playwright）。上のテストと同じテスト環境を使い、画面ごとにテスト環境を作り直しながら流します。

Windows の PowerShell で流します。ブラウザは Windows の Edge を使い、テスト環境は WSL の bash で起動します。

準備（PC ごとに1回。上の「準備」も済ませておく）:

```powershell
cd admin-console\tests\e2e
npm ci
```

Node.js 20 以上が必要です。

実行:

```powershell
npx playwright test
```

1つの画面だけ流すときは `npx playwright test specs/03-groups.spec.js`、画面の動きを見ながら流すときは `npx playwright test --headed` とします。失敗すると、そのときの画面写真と操作の記録（trace）が `test-results/` に残ります。`npx playwright show-report` で結果を一覧できます。

| ファイル | 確かめること |
| --- | --- |
| `specs/01-auth-home.spec.js` | Cognito でのログイン、管理者グループ以外は入れない、画面以外からの書き込みを断る、ログアウト、ログインが切れたときのログインし直し、ホームの金額・よく使った人・確認が必要なこと・グラフ（キーボード操作を含む）、タブの矢印キー操作 |
| `specs/02-users.spec.js` | ユーザーの一覧・絞り込み・並べ替え・追加（入力の確かめ、重複、管理者グループの確認）・グループの変更（失敗したら元のまま）・無効化と有効化・削除（メールアドレスの入力）・上限ボタン・何人かまとめての追加・選んだ人へのまとめた操作 |
| `specs/03-groups.spec.js` | モデルのチェックと未保存の印・共通の行の分け方と戻し方・全部外したときの赤字・保存（テンプレートに書くこと）・取り消し・既定に戻す・既定のモデル・グループの追加と削除・判定の順番の表・編集中にテンプレートが変わったとき |
| `specs/04-tags.spec.js` | 部署の入れ子の追加・入力の確かめ・所属の設定（上の部署にも入る）・目安額の使用率の色とホームの印・編集・削除・削除した ID の再利用の禁止 |
| `specs/05-report.spec.js` | ユーザー・グループ・部署ごとの集計、期間の選び方と入力の確かめ、CSV の名前と中身 |
| `specs/06-limits.spec.js` | 全社・グループ・ユーザーの上限、日・週・月をまとめて設定、上書き、上限なし、上限到達のホームの印、削除後に次の順位の上限が効くこと、ユーザー削除で上限も消えること |
| `specs/07-apply.spec.js` | 反映の記録がないとき、反映の流れ（CodeBuild の実行中の表示・ログ・完了）、実行中の保存の禁止、読み込み直しても続きを追えること、未反映の差分、判定の順番だけの変更、失敗とやり直し、反映済みのグループの削除、反映先の食い違い |
| `specs/08-failures.spec.js` | Cognito の操作が失敗したとき、ゲートウェイが止まっているとき |
| `lib/env.js` | テスト環境の操作（作り直し・ログイン・模擬 aws の失敗・模擬 deploy.sh の結果・S3 のテンプレート・監査ログ・ゲートウェイの記録への SQL） |
| `lib/ui.js` | 画面の操作（タブ・確認ダイアログ・通知） |
| `fresh.sh`・`sql.sh`・`stop-gateway.sh` | WSL で動かす補助（環境の作り直し、SQL、ゲートウェイの停止） |

WSL の中で流すこともできます。その場合は WSL に Node.js を入れ、`npx playwright install --with-deps chromium` で Playwright の Chromium を入れてから、同じく `npx playwright test` を実行します。

## 画面を触って確かめる

```bash
bash dev-up.sh
```

テスト環境を作り直し、デモ用の部署と利用額を入れてから、管理画面の URL（`http://127.0.0.1:18765/`）を表示します。Windows のブラウザで開くと、模擬の Cognito で `admin@example.co.jp`（管理者グループ）としてログインします。状態を残したまま管理画面だけを起動し直すときは `bash restart-console.sh` を使います。

## 中身

| ファイル | 内容 |
| --- | --- |
| `up.sh` | テスト環境を起動する。PostgreSQL に試験用の利用額を入れ、実物のゲートウェイ（18080）、模擬の Cognito（18090）、管理画面（18765）を動かす |
| `env.sh` | 管理画面と模擬の aws・Cognito に渡す環境変数（AWS では ECS のタスク定義で渡すもの） |
| `fake_idp.py` | 模擬の Cognito（発行者の情報・ログイン画面・トークン・ログアウト）。ログインする人とグループは `idp-user.json` で変えられる |
| `login.sh` | curl でログインし、セッションのクッキーを保存する（`bash login.sh <クッキーのファイル> [人の JSON]`） |
| `runall.sh`・`run1.sh` | 全テスト・1つのテストを、環境を作り直してから流す |
| `dev-up.sh`・`demo-tags.sh`・`restart-console.sh` | 画面を手で確かめるための補助 |
| `t1.sh` | 管理画面 API（ユーザー・グループ・上限・利用料、キーが漏れないこと） |
| `t2.py` | `gateway.yaml.template` の書き換えと、書き換えた設定で実物のゲートウェイが起動するか |
| `t3.sh` | 反映（CodeBuild で deploy.sh を実行する）の流れ。依頼から始まること、形の違う依頼・始まらないビルド・遅れて始まったビルドでは deploy.sh を実行しないこと |
| `t5.sh` | 既にある行と同じグループを追加しても、モデル設定の行が重複しないか |
| `t6.sh` | 部署（入れ子の部・課・係） |
| `t7.sh` | 反映の etag・反映先（CodeBuild の .env との食い違い）・二重起動・管理画面の再起動後の続き、所属変更の失敗時の戻し、グループ削除、部署 ID の再利用 |
| `t8.py` | 管理 API キーの送信先の制限と、`/effective` のページのたどり方 |
| `t9.py` | ホーム（`/api/dashboard`）の集計 |
| `t10.sh` | ログイン（管理者グループだけ、ID トークンの確かめ、state・nonce・PKCE、戻り先（ほかのサイトへ移さない・ヘッダーを差し込ませない）、ログアウト、権限の確かめ直し（Cognito に問い合わせられない状態が続いたら締め出す）、Host・Origin） |
| `bin/aws` | `aws` CLI の模擬（cognito-idp・secretsmanager・sts・s3api・codebuild・logs の一部）。状態は `mock-state.json`、S3 は `s3/`、CodeBuild は `cb/` に持つ。`apply-request.json` を置くと反映のビルドを始める（`mock-fail` に `eventbridge` の行があれば始めない）。`codebuild start-build` は権限がないものとして断る。失敗の行は、コンテナー画像の AWS CLI v2 と同じく `aws: [ERROR]: ` を前に付けて出す |
| `gwdir/` | 試験用のゲートウェイのフォルダ。`gateway.yaml.template` と `scripts/stamp-config.sh` は anthropic-on-aws の claude-apps-gateway から持ってきたもの、`scripts/deploy.sh` は模擬 |
| `gateway-test.yaml` | 実物のゲートウェイを試験用に動かす設定 |
| `get-claude.sh` | 実物のゲートウェイを `.bin/claude` に取ってくる |

テストを流すと、`gw/`・`s3/`・`cb/`・`console.out`（監査ログも入る）・`mock-state.json`・`mock.log`・`idp-user.json`・`idp.out` ができます。どれも `.gitignore` で除外しています。テストが終わっても、最後に起動したゲートウェイと管理画面は動いたままです。
