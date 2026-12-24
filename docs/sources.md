# 投稿の取り込み

`wrangler.jsonc` の `vars.SOURCE_MODE` を選ぶ。新規設定の初期値は `fx`。自動取得を停止する場合は `disabled` にする。投稿URLの手動追加には常に FxTwitter を使う。いずれも外部サービスの利用条件、取得・保存の許諾、運用頻度を確認して利用する。店舗の写真が取得できた場合の仕込み判定は [Workers AI の運用](analysis.md) を参照。

## FxTwitter v2（推奨）

- [FxTwitter の API](https://github.com/FixTweet/FxTwitter/blob/ceb34aaba325c29b710eca8f7daa99dc5dbe45ea/src/realms/api/router.ts#L51-L62) は User-Agent が空だと 401 を返す。Workers からのタイムライン・個別取得でアプリ名と公開リポジトリを明示する。修正のデプロイ後に限り、Check polling health の手動実行で retry_fx_401 を選ぶと、401 のローカル待機を解除して次の Cron で再試行できる。
- `SOURCE_MODE=fx` で両アカウントの [タイムライン](https://api.fxtwitter.com/2/profile/id:1179402664754368512/statuses?count=10&with_replies=1) を取得する。ユーザー名の解決で発生する404を減らすため登録済みの数値IDを指定する。API キーは不要。with_replies=1 は取得を安定させるために指定する。返信、リポスト、返信先の他人の投稿を除外し、数値の著者 ID とハンドルを確認する。投稿 ID は文字列のまま重複排除。user timeline には count より多くの項目が含まれる場合もあるため新着順に最大10件を保存する。
- 初回は `SOURCE_MODE=fx FX_FALLBACK=teapawt npm run collect` でローカル D1 に単発同期できる。既存の wrangler.jsonc は vars に `"SOURCE_MODE":"fx", "FX_INTERVAL_SECONDS":"30", "FX_FALLBACK":""` を指定し、triggers.crons を `["* * * * *"]` に更新する。0006_report_retention.sql まで適用してからデプロイする。
- Workers では1分ごとの Cron 開始時と開始約30秒後に取得する。最初の処理が30秒以上かかれば2回目を省略。通常時は合計4リクエスト/分。Free の CPU 上限に達する場合は FX_INTERVAL_SECONDS を文字列の 60 にすると毎分1回になる。mirror と json は5分ごと。AI は有効時に毎分最大1件、日次上限は変わらない。
- アカウント別に失敗回数と次回試行時刻を D1 に保存する。失敗後は1、2、4、8、15分の順に待ち、成功で解除。Retry-After が長ければそちらを優先。429 や Retry-After 指定時は予備経路でも同じサービスに問い合わせない。
- `FX_FALLBACK=teapawt` は主経路の失敗時に [公開プロフィール](https://teapawt.net/menya6tousei) から直近10件の投稿 ID を探し、新しい候補を最大3件 FxTwitter の個別 API で照合する。予備経路の問い合わせは各アカウントにつき最短5分間隔。FxTwitter 全体が停止した場合は取得できない。無効にするには値を空にする。[自動アクセスに関する記載](https://teapawt.net/robots.txt) を確認し、検索ページは使用しない。
- 画面を表示中のみ30秒ごとに更新を確認。通常は同期状況と変更番号だけを読み、投稿・解析・着丼記録の追加や5分区切りで再計算する。平常時は上流反映後に取得待ち0〜30秒、通信・保存、画面の確認待ち0〜30秒が目安。上流の更新遅延や Cron の遅れ、障害時の待機は別に加わる。
- 2026-12-20 JST に両アカウントの取得を開発環境で検証。両方とも404を返すことがあり、店舗側で500も観測した。後の試行で両方200になり、実装を通して各10件を抽出。teapawt 経由でも両方3件ずつ確認できた。応答時間と新規投稿の検知遅延は異なる。本番の長期稼働率、遅延分布、キャッシュ期間は未計測。
- 任意で vars に `"POLL_METRICS":"true"` を設定する。poll ログには取得・保存の所要時間 elapsedMs、経路、失敗回数、投稿時刻から保存完了までの差 lagMs（ミリ秒）を記録し、本文は含めない。既知 ID がない初回は lagMs を空にする。遅延を評価する際はバックフィルや過去の固定投稿を区別し、経路ごとに件数・中央値・P95・P99を集計する。

## JSON を取り込む場合

`SOURCE_MODE` を `json`、`FEED_URL` を `https://example.org/feeds/{account}.json` のように設定する。プレースホルダーは `menya6tousei` と `oyobidashi6star` に置換される。認証が必要な場合のみ `npx wrangler secret put FEED_TOKEN --config wrangler.jsonc` でトークンを登録する。JSON取得先だけに Bearer 認証で送信し、リダイレクトは拒否する。自前の収集処理をVMで動かす場合、VMからオブジェクトストレージに書き出せば、VMの受信ポートは不要。

各URLはそのアカウントの最新80件以内を JSON 配列として返す。以下は形式確認用の架空の例。IDは丸め誤差を避けるため数字の文字列、時刻はタイムゾーン付きのISO形式とする。

```json
[{"account":"menya6tousei","id":"1234567890123456789","createdAt":"2025-01-02T00:15:00+09:00","text":"記帳開始"}]
```

配信元は投稿者を検証し、上流障害時はHTTPエラーを返す。空配列は「取得成功、投稿なし」と解釈する。既存の投稿IDは変更されないため、変更告知は別の投稿IDで取り込む。

## ミラーとFxTwitterを使う場合

`SOURCE_MODE` を `mirror` にする。[TwStalkerの利用条件](https://twstalker.com/pages/terms)には個人・非商用・一時閲覧の制限がある。利用可否が不明なら自動取得は有効にせず、許諾のある JSON フィードを使う。

1. [店舗](https://twstalker.com/menya6tousei) と [呼び出し](https://twstalker.com/oyobidashi6star) のプロフィールHTMLから各アカウントの投稿IDを抽出する。HTMLを保存せず、本文は利用しない。
2. 未取得のIDだけ [FxTwitter](https://github.com/FxEmbed/FxEmbed) の `https://api.fxtwitter.com/{account}/status/{id}` で確認する。ハンドル、数値の投稿者ID、投稿IDを照合する。ハンドル変更時は `apps/worker/src/sources.js` の `authors` と `apps/worker/src/store.js` の対象設定も確認する。
3. 2026-12-20 JST 開発環境で実装を通して各10件の取得を確認した。同日の FxTwitter v2 タイムラインはハンドルで404、数値IDで500だった。ミラーは各20件の表示で、停止中に流れた過去投稿は失われうる。ミラーの更新遅延やCloudflareからの接続可否は保証されない。最終成功と最新投稿の時刻を併せて確認する。

## 差し替えとテスト

`apps/worker/src/sources.js` の `fetchPosts(account, env, knownIds)` に取得方式を追加する。新規投稿は1回1アカウント最大10件。直近100件（fx は30件）のIDを既知とし、個別取得の失敗は次回以降も候補に残る。部分成功なら返却配列の `failedCount` を設定し、全件失敗は例外を投げる。新着なしのときは空配列を返す。ミラー方式は2アカウント合計で最大22 HTTPリクエスト、個別投稿の同時取得は最大4本。外部サービスで制限される場合はCron頻度を下げるか停止する。

`node --test test/sources.test.js` で外部通信なしに検証できる。許可を得た環境での疎通確認は次で行える。D1には書き込まない。

```sh
node --input-type=module <<'JS'
import {fetchPosts} from './apps/worker/src/sources.js'
for (const account of ['menya6tousei', 'oyobidashi6star']) {
  const posts = await fetchPosts(account, {SOURCE_MODE: 'fx'})
  console.log(account, posts.length, posts.failedCount, posts[0]?.createdAt)
}
JS
```

## 手元・VMからの代替同期

ローカル workerd からの通信が切断され、同環境の Node から取得できたため追加した。Worker から正常に取得できるなら不要。Node 24 の単発コマンドで同じ取得・検証・重複排除処理を使う。VM で外部からの着信を受ける必要はない。

- ローカルは `SOURCE_MODE=mirror npm run collect` など。初回に `npm run dev` でローカル D1 のマイグレーションを済ませる。Node がプロキシを必要とする場合は `NODE_USE_ENV_PROXY=1` を指定する。
- 本番は Worker の SOURCE_MODE を disabled にし、VM の秘密変数として CLOUDFLARE_ACCOUNT_ID、D1_ID、CLOUDFLARE_API_TOKEN と取得用の SOURCE_MODE、必要に応じ FEED_URL と FEED_TOKEN を設定。Cloudflare のトークンは対象アカウントの D1 編集権限に限定し、VM を信頼できる場合にだけ使う。ログや Git に残さない。
- リポジトリ直下で `npm run collect -- --remote` を実行すると D1 の HTTPS API に書き込む。5分ごとに systemd timer などで単発実行すればよい。重複実行を避け、終了コードが非ゼロならログとアプリの最終同期を確認する。途中で失敗した場合も同じコマンドで再試行可能。
- リモート接続なしでの確認はローカル D1 で行った。2026-12-20 にミラー方式で10件ずつ2回、計40件を取り込み、3回目の新規候補は両方0件だった。

## 取得時にしか分からない情報

0004_observations.sql 以降、POLL_METRICS の設定にかかわらず、各アカウントの取得開始・終了、Cron の予定時刻、経路、結果、候補件数、再試行予定を D1 の poll_log に30日間保持する。主経路の障害と予備経路の結果は別行。バックオフ中の見送りは試行に数えない。1件は取得アダプタ1回分。複数 HTTP リクエストを行う方式の status は経路単位の成功（200）または捕捉した HTTP エラーで、個々の通信の記録ではない。取得エラーは種別だけを記録し、URL・本文・例外メッセージはログに含めない。

posts の firstSeenAt は取得処理が投稿を返した時刻、analyzedAt は解析結果の保存時刻。すべて UTC の Unix ミリ秒。投稿 ID が再出現しても初回は変更しない。過去の一括投入と移行前の初回時刻は推定せず空欄。手動追加と初回の履歴同期を遅延集計から除外する。再開後の過去投稿や取得元のキャッシュによる遅れは実際の検知遅延に含まれる。D1 が利用できず記録自体に失敗した場合は Workers の実行ログも確認する。

### 本番の予備取得

Worker から FxTwitter が 401、予備のプロフィール取得が 429 を返し、個別照合も FxTwitter に依存していたため、Worker の FX_FALLBACK は空にした。主経路の30秒間隔と失敗時のバックオフは維持する。

GitHub Actions の Check polling health が毎時 7・27・47 分に D1 の状態を確認し、最終成功から10分以上経過したアカウントだけ teapawt の公開 RSS を取得する。各フィードの TTL に合わせ最短40分間隔とし、Retry-After が長ければそちらを優先する。Actions の遅延・スキップや配信側のキャッシュでさらに遅れる場合がある。手動実行でも間隔を守る。予備取得を止めるにはこのワークフローを無効にする。

scripts/rss.js で投稿者名・リンク・ID・日時が一致した直近の本文を最大20件保存する。返信、固定投稿、画像のみの投稿は対象外。ID と時刻の整合性は投稿内容の真正性までは保証しない。主経路の失敗数と再試行時刻は維持する。公開ログには経路別の成否などの集計だけを出し、投稿本文や着丼報告は出さない。

手動実行時の Check polling health では、直近7日間の RSS 取得成功数と新規保存数を分けて確認できる。rssInitial は対象アカウントの初回一括保存、rssLater はその後に RSS が先に保存した投稿、rssWithinHour は後者のうち投稿後1時間以内のもの。FxTwitter 単独で最終的に回収できたかは判定できない。旧版は D1 の変更通知トリガーの更新も newCount に数えていたため、RSS の集計には posts の取得元と初回検知時刻を使う。新規保存の計測は INSERT RETURNING に変更した。

同じ実行で直近56日分を現在の読み込み上限で絞った場合（dashboard）、全件の場合（fullWindow）、履歴取込を除いた場合（withoutArchive）をルールのみで比較する。表の index 0 が当日。observed は営業・休業の判明した日数、starts は対象時間帯の開店時刻の件数、leads は記帳から開店までの差が取れた件数。menuMatches は最多の先頭品名の回数、menuTotal は品名が判明した回数。
