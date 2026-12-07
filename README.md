# claude-apps-gateway-startup

[claude-apps-gateway](https://github.com/aws-samples/anthropic-on-aws/tree/main/claude-apps-gateway) を自社の AWS アカウントに構築し、運用するための資料と道具です。claude-apps-gateway は、Amazon Bedrock の Claude を社内で使うときのゲートウェイで、AWS 公式のサンプル（anthropic-on-aws）に含まれています。このゲートウェイを置くと、Claude Code と Claude Desktop の利用を、ユーザーごとに認証・集計・制限できます。

このリポジトリには、次の2つがあります。

- 構築手順書: Amazon Cognito を認証に使い、約50人で使う環境を作る手順
- 管理画面（admin-console）: AWS 上で動かし、VPN の内側から管理者だけがログインして使う運用画面

## 中身

| パス | 内容 |
| --- | --- |
| `claude-apps-gateway-構築手順書.html` | 構築手順書。画像も埋め込んだ1つの HTML ファイル |
| `admin-console/` | 管理画面（`console.py` がサーバー、`static/` が画面、`aws/` が AWS に置くための道具、`tests/` がテスト） |
| `CLAUDE.md` | Claude Code でこのリポジトリを扱うときのメモ |
| `.impeccable/config.json` | 画面のデザイン検査（impeccable）の設定 |

## 構築手順書

`claude-apps-gateway-構築手順書.html` をダウンロードし、ブラウザで開いてください。GitHub の画面では、HTML のソースが表示されるだけです。

対象読者は、AWS マネジメントコンソールの基本操作はできるが、ECS・CDK・VPN を構築した経験は少ない社内の IT 担当者です。次の内容を、順を追って説明しています。

- 事前準備、Cognito のユーザープールの作成
- リポジトリの取得と設定、ゲートウェイのデプロイ（CDK と `deploy.sh`）
- 利用者の登録と利用上限の設定
- 利用者の PC での Claude Code と Claude Desktop の設定
- 動作確認、運用、50人で使うときの費用の目安、トラブルシューティング、環境の削除

手順書は、anthropic-on-aws のコミット `5db2267`（ゲートウェイ v2.1.326）で確かめています。リージョンは東京（ap-northeast-1）を例にしています。

## 管理画面（admin-console）

ゲートウェイを構築したあとの日々の運用を、ブラウザで行うための画面です。ゲートウェイと同じ VPC の ECS Fargate Spot で動かし、ゲートウェイのロードバランサーに相乗りして（`https://claude-admin.<ゾーン>/`）、VPN の内側だけに開きます。増える費用は月 $5 ほどです。ログインはゲートウェイと同じ Cognito のユーザープールで行い、管理者グループ（`admin.admin_groups`）の人だけが入れます。

| タブ | できること |
| --- | --- |
| ホーム | 今月・今週・今日の利用額、月末の見込み、日ごとの利用額のグラフ、よく使った人、確認が必要なこと |
| ユーザー | ユーザーの追加・グループの変更・無効化・削除（Cognito）。何人かまとめての追加と、選んだ人へのまとめた操作もできる |
| グループとモデル | グループの追加・削除と、グループごとに使えるモデルの設定 |
| 部署 | 部・課・係などの入れ子の部署と所属、部署ごとの利用額と今月の目安額 |
| 利用料 | ユーザー・グループ・部署ごとの利用額（31日以内の期間、CSV） |
| 利用上限 | 全社・グループ・ユーザーごとの日・週・月の上限（3つを一度に設定できる） |
| 反映 | モデル設定を利用者に届ける（CodeBuild での `deploy.sh` の実行と、その経過の表示） |

ゲートウェイが記録するのは、ユーザーごと・日ごとの利用額（定価をもとにした概算）だけです。トークン数やリクエスト数は記録されないので、画面にも出ません。

### AWS に置く

ゲートウェイを作ったあと、作業用 PC（WSL）で次を実行します。必要なもの: AWS CLI v2、Python 3、構築手順書のとおりに取得・設定した anthropic-on-aws のリポジトリ（`.env` と `gateway.yaml.template` を読む）。

```bash
export AWS_PROFILE=claude-gw
export AWS_REGION=ap-northeast-1
bash admin-console/aws/deploy-console.sh
```

終わると管理画面の URL が表示されます。VPN に接続した PC のブラウザで開きます。置いたあとは、`gateway.yaml.template` の正本が S3 になります。作るもの、費用の目安、置いたあとの決まり、環境変数、安全のための動きは [admin-console/README.md](admin-console/README.md) にあります。

### テスト

`admin-console/tests/` に、管理画面のテストがあります。実物のゲートウェイと PostgreSQL、模擬の `aws` コマンドと Cognito を使い、AWS には接続しません。

- WSL で `bash runall.sh` を実行すると、管理画面の API・反映・部署などのテストが流れます。
- Windows の PowerShell で `admin-console/tests/e2e` に移り、`npx playwright test` を実行すると、Edge で画面を操作する E2E テストが流れます。

準備の手順は [admin-console/tests/README.md](admin-console/tests/README.md) にあります。

## 注意

- claude-apps-gateway は AWS 公式のサンプルで、サポート対象の製品ではありません。本番で使う前に、手順書にある DB の保護と、移行が終わったあとの作業を済ませてください。
- `admin-console/tests/gwdir/` の `gateway.yaml.template` と `scripts/stamp-config.sh` は、[anthropic-on-aws](https://github.com/aws-samples/anthropic-on-aws)（MIT-0 ライセンス）の claude-apps-gateway から持ってきたものです。
- 以前の版の管理画面（作業用 PC で動かしていたもの）が作った `admin-console/data/` には利用者のメールアドレスが入るため、Git にコミットしません（`.gitignore` で除外しています）。
