# admin-console（claude-apps-gateway 管理画面）

claude-apps-gateway の管理画面です。ゲートウェイと同じ VPC の AWS 上（ECS Fargate Spot）で動かし、ゲートウェイのロードバランサーに相乗りして、VPN の内側のブラウザから開きます。ログインはゲートウェイと同じ Cognito のユーザープールで行い、管理者グループの人だけが入れます。詳しい使い方と注意点は、構築手順書の「運用」章にある「管理画面（admin-console）で操作する」を参照してください。

- ホーム（最初の画面）: 今月・今週・今日の利用額、月末の見込み、直近30日の日ごとの利用額、よく使った人、グループ別・部署別の利用額、確認が必要なこと（未保存・未反映のモデル設定、上限の80%以上を使った人、目安を超えそうな部署、招待中の人など）
- ユーザーの追加・グループ変更・無効化・削除（Cognito）。メールアドレスを何人分か貼り付けてまとめて追加でき、一覧で選んだ人のグループと所属の変更・無効化・有効化もまとめて行える
- グループの追加・削除（Cognito）と、グループごとに使えるモデルの設定（同じ「グループとモデル」の画面で行う）
- 部署（部・課・係など、何段でも入れ子にできる）の追加・削除と、ユーザーの所属の設定（Cognito の `tag-` で始まるグループとして作る。表示名・上の部署・今月の目安額はグループの説明に保存。下の部署に入れると上の部署すべてにも入る）
- 部署ごとの利用額（今日・今週・今月）、1人あたりの上限、今月の目安額に対する使用率
- ユーザーごと・グループごとの利用額（今日・今週・今月、31日以内の任意期間、CSV）
- ユーザーごと・グループごと・全社の日／週／月の利用上限（日・週・月を一度に設定でき、空欄の期間は変えない）

ゲートウェイが記録するのは「誰が・どの日に・いくら使ったか」（定価ベースの概算）だけです。トークン数やリクエスト数は記録されないため、画面にも出ません。

## 反映が必要なもの

モデルの設定だけは、保存しても利用者に届きません。「グループとモデル」でチェックを変えて「保存」し（S3 に置いた gateway.yaml.template の managed.policies を書き換える）、「反映（デプロイ）」で CodeBuild に deploy.sh を実行させて初めて届きます。反映の画面には、届いていない変更があるか、グループごとに「今、利用者が使えるモデル」と「反映後」を並べて出します。

それ以外の操作は反映がいりません。利用上限、グループ・部署の追加や削除はすぐ効きます。ユーザーの追加・無効化・削除と、グループや所属の変更は、本人の次のトークン更新（最大1時間）で効きます。

## AWS に置く

ゲートウェイを作ったあと、作業用 PC（WSL）で次を実行します。何度実行しても構いません。2回目からは、画面のコードを作り直してサービスを入れ替えます。

```bash
export AWS_PROFILE=claude-gw
export AWS_REGION=ap-northeast-1
bash admin-console/aws/deploy-console.sh
```

ゲートウェイの `.env`（`GATEWAY_DIR`、既定は `~/anthropic-on-aws/claude-apps-gateway/cdk`）と、ゲートウェイのスタック（ClaudeGatewayStack）から VPC・サブネット・セキュリティグループを読み、スタック `<GATEWAY_NAME>-admin-console`（`aws/console-stack.yaml`）を作ります。終わると `https://claude-admin.<HOSTED_ZONE_NAME>/` を表示します。ホスト名を変えるときは `CONSOLE_HOSTNAME`、Spot ではなく通常の Fargate で動かすときは `CONSOLE_SPOT=false`、管理画面のサブネットの範囲を決めるときは `CONSOLE_CIDR`（例 `10.0.255.224/27`）を指定して実行します。

**最初に置いたときは、そのあと管理画面から一度反映します。** 管理画面のタスクは専用のサブネットで動かし、その範囲をゲートウェイの `access_control.allow_cidrs` に入れる必要があります。`deploy-console.sh` は、S3 の `gateway.yaml.template` の `allow_cidrs` にこの範囲がなければ足し、最後に「反映してください」と表示します。反映するまでは、ホーム・利用料・利用上限の画面がゲートウェイの 403 で使えません（ログインと「反映」の画面は使えます）。

作るもの:

- ゲートウェイのロードバランサーへの相乗り: 443 番のリスナーに、管理画面のホスト名宛てを管理画面へ送る振り分けと、管理画面の証明書（2枚目）を足す。DNS のレコードも作る。ロードバランサーは新しく作らない。開ける接続元はゲートウェイと同じ（`.env` の `INGRESS_CIDR`）
- 管理画面専用のサブネット2つ（ロードバランサーと同じ AZ。VPC の中の空いている /27 を2つに分ける）と、その経路表（外へは、ゲートウェイの VPC の NAT ゲートウェイから出る。NAT は新しく作らない）
- ECS のサービス（1台、0.25 vCPU / 0.5 GB、Fargate Spot）
- S3 バケット（バージョン管理つき）: `gateway.yaml.template`、反映の記録（`state.json`・`apply.json`）、反映で使うもの（`kit/`）
- Cognito のアプリケーションクライアント（管理画面用。ゲートウェイのものとは別）
- CodeBuild のプロジェクト2つ: 画面の画像を作るもの、反映（deploy.sh）を実行するもの
- EventBridge のルール: S3 に反映の依頼（`apply-request.json`）が置かれたら、反映の CodeBuild を始める
- ゲートウェイのロードバランサーと VPC エンドポイントのセキュリティグループに、管理画面との行き来の許可

費用の目安（東京）は、Fargate Spot が約 $4/月、Secrets Manager などが $1 未満/月で、ほかは使った分です（反映1回で CodeBuild が数分）。ロードバランサーはゲートウェイのものを使うので、増えません。Fargate Spot はまれに止められますが、ECS が自動で起動し直します。そのときはログインし直せば使え、CodeBuild の反映は止まりません。

### 置いたあとの決まり

- **gateway.yaml.template の正本は S3 です。** 最初の1回だけ、作業用 PC の `gateway.yaml.template` を S3 に置きます。以後、モデルを `models:` に足すなど手で直すときは、S3 から取って直し、S3 に戻します（`aws s3 cp s3://<バケット>/gateway.yaml.template .`）。作業用 PC の `deploy.sh` を直接実行すると、S3 の設定と食い違うので、反映は管理画面から行います。
- **反映は、作業用 PC の cdk フォルダと同じコードで行います。** `deploy-console.sh` は、cdk フォルダ（手順2-8 で直したコードを含む。`.env`・`node_modules` などは除く）を S3 に置き、CodeBuild はそれを使います。CDK のコードを直したら、`deploy-console.sh` をもう一度実行します。
- **.env を変えたら**（Cognito のクライアントシークレットなど）、`deploy-console.sh` をもう一度実行します。反映は Secrets Manager の `<GATEWAY_NAME>-console-deploy-env` に置いた `.env` を使います。
- **管理画面のサブネットの範囲は、ゲートウェイの `allow_cidrs` から消さないでください。** 消すと、管理画面からの管理 API が 403 になります。この範囲は、ゲートウェイの `trusted_proxies`（ロードバランサーとタスクの private サブネット）とは重なりません。同じ範囲だと、ゲートウェイが管理画面を中継とみなして飛ばし、`allow_cidrs` に当たらないためです。
- **ゲートウェイのロードバランサーが作り直されたら**（CDK の更新で置き換わったときなど）、管理画面の振り分けも消えるので、`deploy-console.sh` をもう一度実行します。ゲートウェイの反映（deploy.sh）だけでは、ロードバランサーは作り直されません。

## ログインできる人

`gateway.yaml.template` の `admin.admin_groups` のグループ（ゲートウェイの管理者と同じ）に入っている人だけです。ほかの人がログインすると「権限がありません」と出ます。ログインは8時間で切れ、15分ごとに Cognito で「まだ有効で、まだ管理者グループにいるか」を確かめ直します。無効にした人やグループから外した人は、その時点で締め出されます。Cognito に問い合わせられない状態が30分続いたときも、ログインし直してもらいます。

## 安全のための動き

- 接続先（`GW`）は `https://ホスト名` だけを受け付けます（`http` は `127.0.0.1`・`localhost` の試験用だけ）。管理 API はリダイレクトを追わず、書き込み用キーを別のホストに送りません。
- 画面からの書き込みは、管理画面のホスト名からの要求だけを受け付けます（`Host`・`Origin` を確かめる）。
- ログインしたあとに戻る先は、管理画面の中のパス（と `#タブ名`）だけです。ほかのサイトへ移すリンクや、応答にヘッダーを差し込む値は受け付けません。
- 管理画面は、反映の CodeBuild を自分で始めません（`StartBuild` の権限を持たない）。StartBuild では実行する中身を差し替えられ、それを IAM では止められないためです。管理画面は S3 に反映の依頼を置くだけで、EventBridge がその版の番号だけを渡してビルドを始めます。CodeBuild の側（`aws/apply.sh`）は、依頼の値の形を確かめてから使い、依頼から5分を過ぎて始まったビルドでは deploy.sh を実行しません。
- 「反映」の確認画面には、反映先（AWS アカウント、ホスト名・ユーザープール・リージョン）と、実行する CodeBuild のプロジェクトを出します。CodeBuild は、`.env` の値がこれと食い違うときは deploy.sh を実行しません。
- 反映するのは、確認画面で見たモデル設定そのものです。確認した版の gateway.yaml.template を依頼に書いて反映を始め、policies が確認画面と同じかを確かめてから deploy.sh を実行します。確認した後で保存済みの設定が変わっていれば始めず、反映中はモデル設定を保存できません。
- 反映の実行記録は S3 の `apply.json` に置きます。管理画面が入れ替わっても、続いている CodeBuild を二重に起動せず、終わったら結果を記録します。管理画面が止まっても、CodeBuild の反映は止まりません。
- ユーザーのグループや所属を変えるときは、先に新しいグループへの追加をすべて済ませてから、古いグループを外します。追加に失敗したら追加した分を戻し、元の所属のまま止めます。
- モデル設定で使っているグループは、保存済みの設定だけでなく、反映済みの設定から外れるまで削除できません。
- 削除した部署の表示名と上の部署は S3 の `state.json` に残し、過去の利用額を部署ごとに集計するときに使います。削除した部署の ID は使い回せません。

## ファイル

| パス | 内容 |
| --- | --- |
| `console.py` | サーバー（Python 標準ライブラリと PyYAML だけを使い、AWS には aws CLI で接続する） |
| `static/` | 画面（HTML・JavaScript・CSS） |
| `aws/deploy-console.sh` | AWS に置く・更新する（作業用 PC で実行） |
| `aws/console-stack.yaml` | AWS に作るもの（CloudFormation） |
| `aws/Dockerfile` | 画面の画像 |
| `aws/apply.sh` | 反映。CodeBuild の中で、依頼と反映先を確かめてから deploy.sh を実行する |
| `tests/` | テスト（WSL で動かす。準備と実行の方法は `tests/README.md`） |

S3 バケットに置くもの:

| キー | 内容 |
| --- | --- |
| `gateway.yaml.template` | ゲートウェイの設定の正本。書き換えるたびに前の版が残る（バージョン管理） |
| `state.json` | 最後に反映した policies、削除した部署の表示名と上の部署 |
| `apply.json` | 実行中・直近の反映の記録（依頼の版、CodeBuild のビルド ID など） |
| `apply-request.json` | 反映の依頼（確認した gateway.yaml.template の版、反映先、締め切り）。置くと EventBridge が反映の CodeBuild を始める |
| `kit/` | 反映で使うもの（`apply.sh`、ゲートウェイの cdk フォルダ） |
| `build/` | 画面の画像を作るときの入力 |

操作の記録（監査ログ）は、CloudWatch Logs の `/<GATEWAY_NAME>/admin-console` に、`"type": "audit"` の1行の JSON として残ります（400日）。操作した人のメールアドレス（`by`）も入ります。

## 環境変数

ECS のタスク定義で渡します（`console-stack.yaml` が設定する）。

| 変数 | 意味 |
| --- | --- |
| `AWS_REGION` | リージョン |
| `POOL_ID` | Cognito のユーザープール ID |
| `OIDC_ISSUER` | 発行者 URL（省略時は `POOL_ID` から作る） |
| `GW` | ゲートウェイの URL（`https://ホスト名`） |
| `GATEWAY_NAME` | ゲートウェイの名前。管理 API キーのシークレット名（`<GATEWAY_NAME>-admin-write-key`）に使う |
| `ALLOWED_EMAIL_DOMAINS` | 追加できるメールアドレスのドメイン |
| `CONSOLE_URL` | 管理画面の URL（`https://ホスト名`）。ログインの戻り先と、`Host`・`Origin` の確認に使う |
| `CONSOLE_CLIENT_ID` | 管理画面用の Cognito アプリケーションクライアント。シークレットは起動時に Cognito から読み、メモリにだけ置く |
| `CONSOLE_BUCKET` | S3 バケット |
| `APPLY_PROJECT` | 反映を実行する CodeBuild のプロジェクト（状態を読むだけ。始めるのは EventBridge） |
| `APPLY_START_WAIT` | 依頼してから CodeBuild が始まるまで待つ秒数（既定 300）。過ぎて始まったビルドは deploy.sh を実行しない |
| `CONSOLE_CIDR` | 管理画面のサブネットの範囲。ゲートウェイが 403 を返したときの説明に使う |
| `SESSION_HOURS` | ログインが切れるまでの時間（既定 8） |
| `SESSION_RECHECK_MINUTES` | Cognito で権限を確かめ直す間隔（既定 15） |
| `SESSION_UNVERIFIED_MINUTES` | Cognito で確かめられない状態がこれより続いたら、ログインし直してもらう（既定 30） |
| `ADMIN_KEY_SECRET` | 管理 API キーのシークレット名（既定 `<GATEWAY_NAME>-admin-write-key`） |
| `CONSOLE_PORT`・`CONSOLE_LISTEN` | 待ち受け（既定 `0.0.0.0:18765`） |
