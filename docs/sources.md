# 投稿の取り込み

`wrangler.jsonc` の `vars.SOURCE_MODE` を選ぶ。初期値 `disabled` では自動取得できない。投稿URLの手動追加には常に FxTwitter を使う。いずれも外部サービスの利用条件、取得・保存の許諾、運用頻度を確認して利用する。画像の内容は判定しない。

## JSON を取り込む場合

`SOURCE_MODE` を `json`、`FEED_URL` を `https://example.org/feeds/{account}.json` のように設定する。プレースホルダーは `menya6tousei` と `oyobidashi6star` に置換される。認証が必要な場合のみ `npx wrangler secret put FEED_TOKEN --config wrangler.local.jsonc` でトークンを登録する。JSON取得先だけに Bearer 認証で送信し、リダイレクトは拒否する。自前の収集処理をVMで動かす場合、VMからオブジェクトストレージに書き出せば、VMの受信ポートは不要。

各URLはそのアカウントの最新80件以内を JSON 配列として返す。以下は形式確認用の架空の例。IDは丸め誤差を避けるため数字の文字列、時刻はタイムゾーン付きのISO形式とする。

```json
[{"account":"menya6tousei","id":"1234567890123456789","createdAt":"2025-01-02T00:15:00+09:00","text":"記帳開始"}]
```

配信元は投稿者を検証し、上流障害時はHTTPエラーを返す。空配列は「取得成功、投稿なし」と解釈する。既存の投稿IDは変更されないため、変更告知は別の投稿IDで取り込む。

## ミラーとFxTwitterを使う場合

`SOURCE_MODE` を `mirror` にする。[TwStalkerの利用条件](https://twstalker.com/pages/terms)には個人・非商用・一時閲覧の制限がある。利用可否が不明なら自動取得は有効にせず、許諾のある JSON フィードを使う。

1. [店舗](https://twstalker.com/menya6tousei) と [呼び出し](https://twstalker.com/oyobidashi6star) のプロフィールHTMLから各アカウントの投稿IDを抽出する。HTMLを保存せず、本文は利用しない。
2. 未取得のIDだけ [FxTwitter](https://github.com/FxEmbed/FxEmbed) の `https://api.fxtwitter.com/{account}/status/{id}` で確認する。ハンドル、数値の投稿者ID、投稿IDを照合する。ハンドル変更時は `src/sources.js` の `authors` と `src/store.js` の対象設定も確認する。
3. 2026-12-20 JST 開発環境で実装を通して各10件の取得を確認した。同日の FxTwitter v2 タイムラインはハンドルで404、数値IDで500だった。ミラーは各20件の表示で、停止中に流れた過去投稿は失われうる。ミラーの更新遅延やCloudflareからの接続可否は保証されない。最終成功と最新投稿の時刻を併せて確認する。

## 差し替えとテスト

`src/sources.js` の `fetchPosts(account, env, knownIds)` に取得方式を追加する。両方式とも、新規投稿は1回1アカウント最大10件。直近80件のIDを既知とし、個別取得の失敗は次回以降も候補に残る。部分成功なら返却配列の `failedCount` を設定し、全件失敗は例外を投げる。新着なしのときは空配列を返す。ミラー方式は2アカウント合計で最大22 HTTPリクエスト、個別投稿の同時取得は最大4本。外部サービスで制限される場合はCron頻度を下げるか停止する。

`node --test test/sources.test.js` で外部通信なしに検証できる。許可を得た環境での疎通確認は次で行える。D1には書き込まない。

```sh
node --input-type=module <<'JS'
import {fetchPosts} from './src/sources.js'
for (const account of ['menya6tousei', 'oyobidashi6star']) {
  const posts = await fetchPosts(account, {SOURCE_MODE: 'mirror'})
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
