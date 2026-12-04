# admin-console（claude-apps-gateway 管理画面）

作業用 PC（WSL）で動かす、claude-apps-gateway のローカル専用の管理画面です。詳しい使い方と注意点は、構築手順書の「運用」章にある「管理画面（admin-console）で操作する」を参照してください。

- ユーザーの追加・グループ変更・無効化・削除（Cognito）
- グループの追加・削除（Cognito）
- 部署（部・課・係など、何段でも入れ子にできる）の追加・削除と、ユーザーの所属の設定（Cognito の `tag-` で始まるグループとして作る。表示名・上の部署・今月の目安額はグループの説明に保存。下の部署に入れると上の部署すべてにも入る）
- 部署ごとの利用額（今日・今週・今月）、1人あたりの上限、今月の目安額に対する使用率
- グループごとの利用可能モデルの切り替え（gateway.yaml.template の managed.policies を書き換え、deploy.sh で反映）
- ユーザーごと・グループごとの利用額（今日・今週・今月、31日以内の任意期間、CSV）
- ユーザーごと・グループごと・全社の日／週／月の利用上限

## 起動

```bash
export AWS_PROFILE=claude-gw
export AWS_REGION=ap-northeast-1
cd ~/admin-console
python3 console.py
```

表示された `http://127.0.0.1:18765/?t=...` を Windows のブラウザで開きます。VPN 接続が必要です。

必要なもの: Python 3.10 以上、PyYAML（`python3-yaml`）、AWS CLI v2。どれも手順0-6で入れたものです。

## ファイル

| パス | 内容 |
| --- | --- |
| `console.py` | サーバー（Python 標準ライブラリと PyYAML だけを使う） |
| `static/` | 画面（HTML・JavaScript・CSS） |
| `data/audit.jsonl` | 操作の記録 |
| `data/backups/` | 書き換える前の gateway.yaml.template |
| `data/logs/` | 反映（deploy.sh）のログ |
| `data/state.json` | 最後に反映した policies |

`data/` には利用者のメールアドレスが入るため、Git にコミットしません（`.gitignore` で除外しています）。
