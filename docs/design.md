# 六等星予報 設計記録

2026-12-20 JST に [店舗](https://x.com/menya6tousei)・[呼出](https://x.com/oyobidashi6star) を twstalker.com の各プロフィール経由で各20件観測。FxTwitter のプロフィールから時系列取得はできず、syndication は429、nitter.net の RSS は410。外部ミラーは無保証で、停止・遅延・HTML変更を想定する。アカウント別に最終成功・投稿日時・失敗を区別し、失敗で履歴を消さない。

12/19 記帳23:36、営業24:15〜28:00、[A](https://x.com/oyobidashi6star/status/2134304611356045450) 00:07〜[M](https://x.com/oyobidashi6star/status/2134367177205842300) 04:16、記帳解除、別に12/20朝営業。JSTで深夜を前日24時以降とし、明記日付を尊重。記帳終了と解除、予定と変更、複数回を区別。無投稿を休業扱いしない。過去の観測日数と根拠を示し、告知を優先。呼出間隔は約5〜46分。直近の呼出を起点に着丼・食事・駅までの移動・安全余裕を加算。ブロックは英字、未確定枠の存在や乗車は保証できない。

## 構成と境界
- Cloudflare Workers Cron 毎分（fx は30秒後にも取得） → 取得アダプタ → D1 (投稿ID重複排除、取得状態)。VM不要。差し替え用JSONフィードにも対応。原文・実測値はGitに置かない。
- Workers の純粋なJS関数で抽出と統計予測。係数と理由を分離。Workers AI は任意で投稿の手掛かりだけを抽出。7営業日分と根拠を返す。端末内の終電設定から再計算。
- Cloudflare Accessで全経路を限定。静的ファイルは Assets から直接配信し、セキュリティヘッダーは public/_headers で設定。API は既定で JWT を検証し、全経路を Access で保護した構成では README の ACCESS_TRUSTED_HOST で署名の再検証を省ける。検証用ローカル設定を分離。任意で身内の着丼実績を共有。
- [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) 10万リクエスト/日、CPU 10ms/回。[D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) 読取500万行・書込10万行/日。Cron 1,440回/日。fx の通常時は2アカウントで合計5,760回/日取得し、同期行を更新。既知ID確認は約17万行/日。履歴取得を制限しキャッシュする。実負荷は運用時に計測。
