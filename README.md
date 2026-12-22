# 六等星予報

麺屋六等星（調布）の非公式・少人数向け予報。店舗の [営業案内](https://x.com/menya6tousei) と [呼び出し](https://x.com/oyobidashi6star) を参照する。コードは公開、運用サイトは Cloudflare Access の許可メンバー限定。ChatGPT への依存なし。本番ではルールと統計に Workers AI の投稿解析を併用する。

- 本日と先6日の営業傾向、開店、記帳、メニュー候補。JST 06:00 に営業日が切り替わり、翌午前1時は25時と表示。週間の各行で根拠を確認できる。
- 終電の発車時刻とホームまでの分数、余裕を端末ごとに保存。初期値の 00:15、10分、15分は入力例。ダイヤは検索しない。呼出済みの次の枠から、着丼・食事・移動を含めて試算する。
- 着丼記録はメンバー間で共有。営業日ごとに1人1件、再入力で更新。終電設定は送信しない。公式投稿 URL の取り込みは参加者が実行できる。
- 当日の未告知時は、直近の営業傾向・準備投稿・経過時刻から営業確率を推定する。投稿の取得が遅れている場合や翌日以降は従来の参考点数を表示する。開店・記帳は類似日の分布を参照し、終電の試算には呼出が遅い場合の目安も使う。

## 準備投稿・過去の取り込みと精度検証

当日の準備や仕込みから営業の見込みを補正し、過去の準備から記帳・開店までの時間差を推定に使う。営業告知を優先し、準備だけでは営業実績に数えない。

1. [履歴を取り込む](docs/history.md) — 投稿 JSON、JSONL、X API v2 応答、公式投稿 URL 一覧を利用できる。D1 にある投稿だけでも `npm run history` で手元に出力できる。
2. [Workers AI を使う場合の設定](docs/analysis.md) — 本番で有効、ローカル開発では無効。準備判定は AI の肯定・否定を優先し、不明時は正規表現に戻る。運用時は解析結果を D1 に保存。手元の過去ログだけで試す場合は [ローカル解析](docs/analysis.md#ローカル履歴を解析して比較する) を参照。
3. [時系列検証](docs/backtest.md)で営業確率、時刻・メニュー、呼出を個別に再評価する。前半でモデルを比較し、固定した候補だけを後半の未使用期間で採点する。

旧版から更新する場合も D1 マイグレーション（0006_report_retention.sql まで）と [Cron・取得方式の設定更新](docs/sources.md) が必要。local は npm run dev、本番は下記の migrations apply を先に実行する。

## 構成

npm workspaces で以下の3つを管理する。依存関係とコマンドはルートから扱う。

- `apps/web` は Vite でビルドする React のダッシュボード。`public/` のアイコンと Cloudflare 用の `_headers` はそのまま配信する。
- `apps/worker` は API・Cron・予測処理。Wrangler 設定、D1 マイグレーション、運用スクリプトはルートに置く。
- `packages/train` は Web と Worker が共用する終電計算。

`npm run build:web` でフロントだけを `apps/web/dist` に出力する。`npm run build` はその後に Worker のドライランも行う。本番は同じ Worker の Static Assets で配信する。

## ローカルで起動

Node.js 24 と npm を使用。リポジトリ直下で実行する。

```sh
npm ci
npm run fmt:check
npm run lint
npm test
npm run build
npm run dev
```

開発画面は http://127.0.0.1:5173/ で確認。Vite が `/api/` をローカル Worker（ポート 8787）に転送する。`npm run fmt` で oxfmt による整形、`npm run lint` で oxlint による静的解析を行う。

ローカルの DB は初回空。ローカル開発では Cron が自動実行されない。許可のある取得元を [取得手順](docs/sources.md) から選び、別ターミナルで以下を実行すると初期データを入れられる。表示中の画面は30秒ごとに変更を確認する。各回各アカウント10件まで。ページの更新ボタンは DB の再読込のみ。

```sh
SOURCE_MODE=fx FX_FALLBACK=teapawt npm run collect
```

標準は FxTwitter v2、予備は teapawt 経由の個別投稿照合。ミラーの利用条件を満たす場合は `SOURCE_MODE=mirror npm run collect`。プロキシが必要な環境では `NODE_USE_ENV_PROXY=1` を追加。ネットワーク不要の例は `test/forecast.test.js` にある。ローカル限定の認証省略は `npm run dev` だけで有効化する。開発サーバーを外部へ転送しない。

## Storybook

`npm run storybook` を実行し、http://127.0.0.1:6006/ でダッシュボードの表示と操作を確認できる。サンプルデータを使うため D1 や API の起動は不要。静的ビルドは `npm run build:storybook` で `dist/storybook/` に出力する。

## Cloudflare Free で限定運用

1. 専用ドメインは `6tousei.tomo-x.win`。Workers & Pages → rokutosei → Access → [Protect this Worker behind Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker) で **All traffic** を選ぶ。カスタムドメインも保護対象になる。Worker が未作成なら、先に公開経路のない状態で作成して保護を設定する。Allow はメンバーのメールアドレスに限定。メール OTP 等を有効化し、Bypass や全員許可を設定しない。
2. Workers Builds の Git 連携を使っている場合は自動デプロイを停止する。GitHub Actions はリポジトリの `wrangler.jsonc` を使う。D1 の `rokutosei`、専用ドメイン、[取得元](docs/sources.md)は設定済み。workers_dev と preview_urls は false を維持し、LOCAL は設定しない。`apps/web/public/` に秘密値を置かない。
3. [GitHub Actions の Secrets](https://github.com/tomo-x7/6tousei/settings/secrets/actions) に次の2つを登録する。Access を有効にしてからトークンを登録する。
   - `CLOUDFLARE_ACCOUNT_ID` は D1 を所有する Cloudflare のアカウント ID。Actions の Variables でも可。
   - `CLOUDFLARE_API_TOKEN` は [Cloudflare API トークン](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)。Edit Cloudflare Workers テンプレートに D1 Edit を追加し、Workers Scripts Edit、Workers Routes Edit、Zone Read を確認する。対象は該当アカウントと tomo-x.win ゾーンに限定する。
4. `main` への push で [Deploy rokutosei](https://github.com/tomo-x7/6tousei/actions/workflows/deploy.yml) が動く。初回設定後や復旧時は Run workflow で main を選んでもよい。依存関係のインストール、テスト、ビルドが成功し、main の先頭と一致する場合に本番 D1 の未適用マイグレーションを実行し、Worker と静的ファイルを反映する。デプロイは直列で実行する。DB 変更はデプロイ失敗時も残るため、直前の Worker と互換性を保つ。
   本番変更前に scripts/deploy-config.js が専用ドメインを照合する。対象 Worker に設定済みならドメインを再登録しない。未確認の場合は同じアカウントの親ゾーンを検索して ID を使う。どちらも確認できない場合は停止する。
5. 未ログインでトップ、HTML が参照する /assets/ 配下の JavaScript、/api/dashboard が認証要求か拒否になること、許可したアカウントで閲覧と記録ができることを確認。1分間隔の Cron が動いた後、両アカウントの最終成功と最新投稿を照合する。外部取得が止まっても過去データは即座には消えない。ミラーの更新遅延は取得成功でも発生する。

X の投稿本文・解析結果と、着丼報告の営業日・ブロック・着丼時刻は無期限で保存する。着丼時刻から30日経過後、毎時の定期処理で利用者ハッシュだけを削除する。予測履歴は90日、取得ログは30日で削除する。長期運用時は D1 の使用容量を確認する。ダッシュボードは直近の店260件・呼出90件・記録80件を上限とし、D1 の変更番号で別インスタンスからの更新も検知する。表示中の1端末につき最大約2,880回/日の定期確認が発生する。Cloudflare の CPU 超過や D1 使用量を確認し、必要なら取得を外部へ移す。既存ドメインの費用や外部の取得サービスは無料枠に含まれない。

## 設計と保守

[取得遅延・予測誤差の集計](docs/audit.md) は `node scripts/audit.js --days 7` で実行できる。

[調査・設計](docs/design.md) / [取得の差し替えとVM運用](docs/sources.md) / [営業予測と月次評価](docs/tuning.md) / [終電計算と係数の調整](docs/train.md)

実データ、Access 設定、D1 エクスポートや秘密値は公開リポジトリや Issue に添付しない。

### Access による認証

署名検証は Cloudflare Access が担当する。Worker は ACCESS_TRUSTED_HOST に指定した HTTPS ホストで JWT をパースし、利用者 ID (`sub`) だけを取得する。ホスト未設定時は本番 API へのアクセスを拒否する。Static Assets 併用時は [ctx.access が渡らない](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#ctxaccess-limitations) ため、着丼報告の識別には JWT の sub を使う。

**Access を迂回できるとヘッダーの偽造でなりすませる。** デプロイ前に全パスの保護を設定し、保護外の経路や信頼できない Service Binding 呼び出しを許可しない。Wrangler のドメイン指定だけでは Access ポリシーは作成されない。反映後は未ログインで偽の Cf-Access-Jwt-Assertion を付けても Access がリクエストを遮断することを確認する。
