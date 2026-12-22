# Workers AI による任意の投稿解析

AI バインディングは wrangler.jsonc で宣言し、AI_ENABLED で解析を切り替える。npm run dev は --local と AI_ENABLED=false でリモート推論を無効にする。

- 1分ごとの Cron で新しい未処理の店舗投稿を1件ずつ確認。SOURCE_MODE が disabled でも Node や手動で入れた投稿を解析する。呼出・着丼報告・終電設定・ユーザー情報は送らない。対象は店舗の本文と投稿時刻で、返信など一部の投稿、空欄、768バイト超はスキップする。
- 解析 v3 では対象と同じ営業日（朝6時区切り）かつ直前4時間の店舗投稿を最大3件、古い順に日本時間とともに渡す。準備の有効期間内に記帳・元の告知・補足を参照できるようにした。件数は policy.contextCount、期間は tuning.prepWindowMinutes で調整する。直近3件の中で対象外の投稿は送らない。日時は投稿時刻基準で、ローカル再生も同じ。取得遅延により参照できる投稿が本番と異なる場合がある。
- corrects は元の告知の参照番号。対象本文で訂正後の開店時刻が検証でき、かつ番号が実在する場合だけ元投稿IDに変換する。開店時刻や料理名を過去の投稿から転記しない。旧版 v2 の解析結果も利用し、新しい文脈で再解析するための一括リセットは行わない。
- Cron では予測対象の56日と日付境界分の1日だけを新しい順に処理する。24時間より古い投稿の解析は当日の合計使用数が40回に達したら停止し、新着用に残り20回を確保する。これは初期の取り込みが1日60回の枠を使い切らないための暫定配分。apps/worker/src/analysis.js の liveReserve で調整する。管理者 CLI は予約枠も使用するため注意。
- [Llama 4 Scout](https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/) に準備、開店時刻、記帳開始、品名の JSON を要求。型やキーを検証し、時刻と品名は原文と突き合わせる。AI は既存の告知と訂正の対応付けを補助する。AI 単独で営業を確定せず、評価の正解データには使わない。誤読はあり得るため元の案内も確認する。
- 解析結果を posts.analysis に保存する。失敗は failed と記録し通常予測を続ける。再試行は原因を解消した上で対象 ID の analysis を NULL に戻す。解析を中止するには AI_ENABLED を false に戻す。既存の結果は履歴出力には残る。
- [料金表](https://developers.cloudflare.com/workers-ai/platform/pricing/) の無料枠はアカウント全体で 10,000 Neurons/日。モデル単価は入力100万トークンあたり24,545、出力100万あたり77,273。仮に1件が入力4,000・出力128トークンなら60件で約6,484 Neurons。本文長・出力長・UTC日ごと60回を制限し、失敗も加算する。実際の消費はトークン数で変動する。Free で運用しダッシュボードで他アプリの合算使用量も確認する。Paid の課金防止を保証する機能ではない。
- まとめて処理する場合はリモート D1 の接続設定に加え Workers AI 実行権限の AI_TOKEN を環境に設定し、`npm run analyze -- 10` を実行する。**本番D1の未処理投稿を最大10件、Cloudflareへ送信する**。Cron と同じカウンタを使用。重複実行を避けるため Cron での AI 処理を止めた状態で実施する。最初は1件で動作を確認。以降は `npm run history -- --remote` で解析済み履歴を取得し、比較に使える。
- ルールやモデルを変える場合は apps/worker/src/analysis.js の policy.version を更新し、同じ入力で比較できるよう旧履歴を退避する。既存の解析は自動で再実行されない。AI結果の効果は、同じ投稿のルール版との差分で評価する。

## ローカル履歴を解析して比較する

過去投稿を一度だけ取り込むなら、Node 24 で以下を実行する。D1 の用意や Worker のデプロイは不要。手元で取得したファイルがすでに履歴形式なら private/history.json に直接置いてもよい。

```sh
npm run history -- --archive-only private/posts.json
npm run analyze -- --local 10
node scripts/backtest.js private/analyzed.json --tune-only > private/tune.json
node scripts/report.js private/tune.json > private/tune.md
```

2行目は、環境変数 CLOUDFLARE_ACCOUNT_ID と AI_TOKEN を設定した端末から **対象の店舗投稿本文を Workers AI へ送る**。ここでの local は保存先を示す。送信しない場合は2行目を省き、3行目の入力を private/history.json に変える。トークンをファイル共有や Git に含めない。

- 指定数は1〜60。最初は少数で確認し、pending が残れば再実行する。古い順に処理し、成功分を private/ai-cache.sqlite に保存。失敗で停止しても入力の private/history.json は変更しない。private/analyzed.json には未解析分も含める。ローカル履歴と D1 の投稿には保存期限を設けない。
- ローカル上限はキャッシュごとに UTC 1日60回。D1 とは別集計のため、複数端末や本番を同時利用する場合はアカウント全体の無料枠を確認する。
- 準備判定はバージョン2から true と false を区別する。対象外の返信、別日、明示的な中止・休業などは除外し、当日分の準備判定には AI を優先する。未解析、判定省略、解析失敗では正規表現を使う。公式の時刻変更や記帳開始、休業などは引き続き優先する。旧版で解析済みの D1 投稿は必要に応じて再解析する。
- 改善作業には private/analyzed.json（AI 不使用なら private/history.json）と、あれば [手動ラベル](backtest.md) だけを使う。後半の結果を見ずに前半で調整し、設定を固定してから未使用期間で比較する。
