# Workers AI による任意の投稿解析

## v4のイベント抽出

未解析の店舗投稿を1件につき最大1回、Workers AIで解析する。本文と直前4時間の同営業日の店舗投稿を最大3件送り、対象に写真があれば同じ推論に添える。本文から開店告知、時刻訂正、記帳開始・締切・不要、仕込み・取消、休業、営業終了、メニューをイベント一覧として返す。日付は同営業日、明日、明示日付を区別する。英字枠の呼出にも同じ型を定義し、本番の呼出取得は既存ルールで処理する。

モデルは対象投稿の引用を根拠に返す。コードで引用、日付と時刻の表記、訂正対象、投稿者を照合し、午前6時区切りの営業日に換算する。写真からは仕込みの可能性だけを採り、文字の読み取りは行わない。上限に達した写真や取得できない写真は本文のみで解析する。解析に失敗した投稿はルールで処理し、実行中の同じ投稿を再送しない。実行が強制終了して `processing` のまま残った場合は、実行状態を確認してから個別に再解析できる。

`AI_POST_EVENTS=false` では保存したイベントの日付を営業確定に直接使わない。同じ営業日で根拠が確認できた準備や時刻などを、既存のAI補助欄に変換する。`true` にすると、検証済みイベントを告知解析の補助に使う。本文で明示された根拠を優先し、イベントは解析完了時刻以前の予測に使わない。

既存の60回/日の合計枠と画像8件/日を維持する。v4の最大出力は400トークン。実際の無料枠消費はトークン数と画像に依存する。旧v2・v3の結果は引き続き読み込む。

### 実投稿での比較

曖昧な日付、時刻訂正、通常の案内、仕込み、休業、雑談などを含む実投稿を抽出し、モデルの回答を確認する前に種別・営業日・時刻を記録する。判断が分かれる投稿を主要指標の対象外にし、未回答件数を記録する。採否は同じ投稿を両方式で評価した結果と、誤った営業確定の件数で判断する。

最初の評価セットは確認した90投稿のうち、正解を定められた80投稿。現行ルールの基準値は種別・日付・時刻が一致したイベント49/57件（出力53件、F1 89.1%）、明示時刻16/18件。これは曖昧な投稿を多めに選んだ抽出評価で、通常運用全体の的中率とは異なる。

ローカル評価は `scripts/score-post-events.js` を使う。ラベルと推論結果を `private/` に保管し、標準出力は集計だけにする。`scripts/evaluate-post-events.js prepare` で非公開のラベルから1回20件までの評価リクエストを作れる。Actionsには投稿IDのハッシュと一時公開鍵を渡す。暗号化された結果を `decrypt` でローカルに復号し、採点器に渡す。直接のAI APIを使う環境ではD1とWorkers AIの両方への権限が必要になる。

```sh
node scripts/evaluate-post-events.js prepare private/event-extractor-labels.json private/event-evaluation-key.pem private/event-evaluation-requests.json
jq '.[0]' private/event-evaluation-requests.json | gh workflow run post-event-evaluation.yml --ref main --json
node scripts/evaluate-post-events.js decrypt private/event-evaluation-key.pem private/event-extractor-results.json private/event-evaluation.json
node scripts/score-post-events.js private/event-extractor-history.json private/event-extractor-labels.json private/event-extractor-results.json
```

## 共通の運用と旧版の記録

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

## 店舗写真による仕込み判定

店舗が投稿した写真のうち先頭1枚を、当日の新着に限り Scout に送る。調理用の大鍋で出汁や食材を煮出すなど、調理途中と分かる場合を対象にする。器に盛った料理、告知画像、過去・別日の写真、判別できないものは補正の対象外。画像内の文字から時刻・品名は取り出さない。画像URLの許可先は `pbs.twimg.com` の `/media/` に限定し、取得した画像は256 KiBまで。画像本体は保存せず、D1には取得先と機械判定を保存する。

写真が仕込みと判定されたときは、準備・営業の告知に先立つ場合に限り、同じ営業日の投稿後4時間を上限に営業見込みを5ポイントだけ補正する（上限99%）。調整値は `photoPrepBoost`。写真から仕込み開始時刻を特定できないため、開店・記帳の点予測や時刻分布には本文の準備投稿を観測したときのモデルを適用しない。添付履歴には画像URLがなく、5ポイントは未校正の暫定値。今後は画像の判定と後続の公式告知を日単位で照合し、Brier Scoreを同じ予測時刻で比較して再調整する。

v3では本文解析とは別に写真を判定していた。v4は同じ推論にまとめ、画像を含む投稿はUTC日ごと最大8件、全投稿で60回まで。Health workflowでは判定結果の件数だけを出す。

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
