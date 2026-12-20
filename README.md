# 六等星予報

麺屋六等星（調布）の非公式・少人数向け予報。店舗の [営業案内](https://x.com/menya6tousei) と [呼び出し](https://x.com/oyobidashi6star) を参照する。コードは公開、運用サイトは Cloudflare Access の許可メンバー限定。ChatGPT への依存なし。標準ではルールと統計のみを使い、Workers AI による投稿解析を任意で追加できる。

- 本日と先6日の営業傾向、開店、記帳、メニュー候補。JST 06:00 に営業日が切り替わり、翌午前1時は25時と表示。週間の各行で根拠を確認できる。
- 終電の発車時刻とホームまでの分数、余裕を端末ごとに保存。初期値の 00:15、10分、15分は入力例。ダイヤは検索しない。呼出済みの次の枠から、着丼・食事・移動を含めて試算する。
- 着丼記録はメンバー間で共有。営業日ごとに1人1件、再入力で更新。終電設定は送信しない。公式投稿 URL の取り込みは参加者が実行できる。
- 投稿がなくても休業と断定しない。未告知のスコアは観測できた日に偏り、同曜日の観測が3日未満のときは全曜日の傾向を使う。予測だけで来店や帰宅を判断せず、リンク先と現地で確認する。

## 準備投稿・過去の取り込みと精度検証

当日の準備や仕込みから営業の見込みを補正し、過去の準備から記帳・開店までの時間差を推定に使う。営業告知を優先し、準備だけでは営業実績に数えない。

1. [履歴を取り込む](docs/history.md) — 投稿 JSON、JSONL、X API v2 応答、公式投稿 URL 一覧を利用できる。D1 にある投稿だけでも `npm run history` で手元に出力できる。
2. [Workers AI を使う場合の設定](docs/analysis.md) — 初期値は無効。準備判定は AI の肯定・否定を優先し、不明時は正規表現に戻る。運用時は解析結果を D1 に保存。手元の過去ログだけで試す場合は [ローカル解析](docs/analysis.md#ローカル履歴を解析して比較する) を参照。
3. [時系列検証](docs/backtest.md) — `node scripts/backtest.js private/history.json --tune-only > private/tune.json` と `node scripts/report.js private/tune.json > private/tune.md` で前半を確認。調整後に --tune-only を外し別ファイルに出力する。後半で比較し、採否と件数を記録する。

旧版から更新する場合も D1 マイグレーション（0005_forecasts.sql まで）と [Cron・取得方式の設定更新](docs/sources.md) が必要。local は npm run dev、本番は下記の migrations apply を先に実行する。

## ローカルで起動

Node.js 24 と npm を使用。リポジトリ直下で実行する。

```sh
npm ci
npm test
npm run build
npm run dev
```

http://127.0.0.1:8787/ で確認。ローカルの DB は初回空。ローカル開発では Cron が自動実行されない。許可のある取得元を [取得手順](docs/sources.md) から選び、別ターミナルで以下を実行すると初期データを入れられる。表示中の画面は30秒ごとに変更を確認する。各回各アカウント10件まで。ページの更新ボタンは DB の再読込のみ。

```sh
SOURCE_MODE=fx FX_FALLBACK=teapawt npm run collect
```

標準は FxTwitter v2、予備は teapawt 経由の個別投稿照合。ミラーの利用条件を満たす場合は `SOURCE_MODE=mirror npm run collect`。プロキシが必要な環境では `NODE_USE_ENV_PROXY=1` を追加。ネットワーク不要の例は `test/forecast.test.js` にある。ローカル限定の認証省略は `npm run dev` だけで有効化する。開発サーバーを外部へ転送しない。

## Cloudflare Free で限定運用

1. Cloudflare で管理しているドメイン配下に専用ホスト名を選ぶ。先に Zero Trust → Access → Applications で Self-hosted アプリを作り、ホスト全体を対象にする。Allow はメンバーのメールアドレスに限定。メール OTP 等を有効化し、Bypass や全員許可を設定しない。[Access の JWT 検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) で使う Team domain の先頭部分と Application Audience (AUD) を控える。
2. 以下でログインし D1 を作る。既存 DB を使うなら作成を省く。設定ファイルのコピーは Git 管理外。
   ```sh
   npx wrangler login
   npx wrangler d1 create rokutosei
   cp wrangler.jsonc wrangler.local.jsonc
   ```
3. コピー側の database_id に返された UUID、vars.ACCESS_TEAM にチーム名のみ、vars.ACCESS_AUD に AUD を指定。トップレベルに `"routes": [{"pattern":"ramen.example.org","custom_domain":true}]` を実ドメインに替えて追加。workers_dev と preview_urls は false を維持。旧設定からは assets の run_worker_first と binding を削除する。LOCAL は設定しない。静的ファイルは Worker を通らず配信されるため、必ずサイト全体を Access で保護する。Access の設定が漏れると画面の HTML・JS などが直接読める。既定では API で Worker がさらに署名・発行者・対象・期限・利用者を検証する。public/ に機密情報や API と同じパスのファイルを置かない。
4. [取得元の設定](docs/sources.md) に従ってコピー側の SOURCE_MODE と必要な変数を指定。秘密値は `npx wrangler secret put FEED_TOKEN --config wrangler.local.jsonc` のように登録。外部収集のみの場合は disabled を維持する。
5. ローカル確認後に本番 DB と Worker を反映する。
   ```sh
   npx wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc
   npx wrangler deploy --config wrangler.local.jsonc
   ```
6. 未ログインでトップ、/app.js、/api/dashboard が認証要求か拒否になること、許可したアカウントで閲覧と記録ができることを確認。1分間隔の Cron が動いた後、両アカウントの最終成功と最新投稿を照合する。外部取得が止まっても過去データは即座には消えない。ミラーの更新遅延は取得成功でも発生する。

投稿本文は90日、日付と Access の sub から作るハッシュ付きの着丼記録は約30日で削除する。ダッシュボードは直近の店260件・呼出90件・記録80件を上限とし、D1 の変更番号で別インスタンスからの更新も検知する。表示中の1端末につき最大約2,880回/日の定期確認が発生する。Cloudflare の CPU 超過や D1 使用量を確認し、必要なら取得を外部へ移す。既存ドメインの費用や外部の取得サービスは無料枠に含まれない。

## 設計と保守

[取得遅延・予測誤差の集計](docs/audit.md) は `node scripts/audit.js --days 7` で実行できる。

[調査・設計](docs/design.md) / [取得の差し替えとVM運用](docs/sources.md) / [営業予測と月次評価](docs/tuning.md) / [終電計算と係数の調整](docs/train.md)

実データ、Access 設定、D1 エクスポートや秘密値は公開リポジトリや Issue に添付しない。

### Access で認証を完結させる場合

[Worker 全体を Access で保護](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker)し、専用ホストの全パスで Access の認証を必須にする。Bypass、保護外の経路、信頼できない Service Binding 呼び出しを許可しない。実際に適用される Access アプリの AUD を使う。未ログインで偽の Cf-Access-Jwt-Assertion を付けても API に到達できないことを確認してから、コピー側の vars に `"ACCESS_TRUSTED_HOST":"ramen.example.org"` を実ホスト名で指定して再デプロイする。

この設定では指定した HTTPS ホストだけで JWT をパースし、発行者・AUD・期限・利用者 ID を確認する。鍵取得と署名検証は省く。**Access を迂回できるとヘッダーの偽造でなりすませる**。経路が保証できない場合は空文字のままにする。Static Assets 併用時は [ctx.access が渡らない](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#ctxaccess-limitations) ため、着丼報告の識別には JWT の sub を使う。
