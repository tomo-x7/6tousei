# 履歴の一括取り込み

管理者の端末で Node 24 を使う。公開サイトから任意の人が履歴を改変できないよう、CLI だけに限定している。利用許可のあるデータを用意し、原文・認証情報は Git 管理外の private/ に置く。

## 受け付けるファイル

- 通常の JSON 配列、または1行1投稿の JSONL。本文中の改行は JSON の改行エスケープで表す。
- X API v2 の応答 JSON。data に id・text・author_id・created_at、includes.users に id と username が必要。複数ページはファイルを分けて渡す。
- 1行1件の公式 X 投稿 URL。初めて見る ID は FxTwitter で発信者を検証して本文を取得する。非公開・削除済み・取得失敗の URL は除いて再実行する。

```json
[{"id":"1234567890123456789","account":"menya6tousei","createdAt":"2026-01-10T19:00:00+09:00","text":"準備中"}]
```

ID は必ず文字列で、時刻はタイムゾーン付き。対象は menya6tousei と oyobidashi6star のみ。ファイル入力の著者は提供元を信頼するため、出所を確認する。書式不正・同一 ID の内容衝突は書き込み前に停止する。JSONの解析ヒントを外部入力から DB にコピーすることはない。

## 実行例

```sh
mkdir -p private
npx wrangler d1 migrations apply DB --local
npm run history -- private/posts.json private/links.txt --dry-run
npm run history -- private/posts.json private/links.txt
npm run history
npm run backtest -- private/history.json --tune-only
```

- ファイルは任意の数を指定できる。dry-run は保存しないが URL 確認の外部通信は行う。実行ごとに D1 と手元の履歴を ID で統合し private/history.json を更新する。既存の履歴は別途バックアップする。実データの同時更新を避ける。
- ファイルで指定した投稿のうち直近90日だけを D1 に追加する。再実行時は既存 ID をスキップ。通信エラーで一部だけ入った場合も再実行できる。ファイルを省略すれば D1 からの出力だけになる。長期の検証用履歴は手元に残す。過去の取得漏れは自動で埋まらないので、少なくとも90日以内に一度は出力する。
- `--archive-only` なら DB 接続なしでローカルの検証用履歴だけに統合する。`--remote` は [収集用の D1 環境変数](sources.md) が必要。本番のマイグレーションを適用してから実行する。初回は dry-run を推奨。D1 の読み出し量は毎回全投稿分、書込は追加分とインデックス。AI は [別途設定](analysis.md) するまで実行されない。
- 店舗移転や整理券方式の変更をまたぐデータは期間別にファイルを分けて評価する。既定のミラーは直近分しか見えない。X 全履歴の自動取得や有料 API の契約は行わない。
