# Workers AI による任意の投稿解析

通常はオフ。使う場合は本番用の wrangler.local.jsonc にトップレベルで `"ai": {"binding":"AI"}` を追加し、vars に `"AI_ENABLED":"true"` を指定する。再デプロイ前に D1 の 0002_analysis.sql まで適用する。ローカル開発で AI binding を有効にするとリモートの利用枠を消費するので注意。

- 5分ごとの Cron で新しい未処理の店舗投稿を1件ずつ確認。SOURCE_MODE が disabled でも Node や手動で入れた投稿を解析する。呼出・着丼報告・終電設定・ユーザー情報は送らない。対象は店舗の本文だけで、返信など一部の投稿、空欄、768バイト超はスキップする。
- [Llama 4 Scout](https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/) に準備、開店時刻、記帳開始、品名の JSON を要求。型やキーを検証し、時刻と品名は原文と突き合わせる。AI の推定は告知確定や正解データに使わない。誤読はあり得るため元の案内も確認する。
- 解析結果を posts.analysis に保存する。失敗は failed と記録し通常予測を続ける。再試行は原因を解消した上で対象 ID の analysis を NULL に戻す。解析を中止するには AI_ENABLED を false に戻す。既存の結果は履歴出力には残る。
- [料金表](https://developers.cloudflare.com/workers-ai/platform/pricing/) の無料枠はアカウント全体で 10,000 Neurons/日。モデル単価は入力100万トークンあたり24,545、出力100万あたり77,273。仮に1件が入力1,500・出力128トークンなら60件で約2,803 Neurons。本文長・出力長・UTC日ごと60回を制限し、失敗も加算する。実際の消費はトークン数で変動する。Free で運用しダッシュボードで他アプリの合算使用量も確認する。Paid の課金防止を保証する機能ではない。
- まとめて処理する場合はリモート D1 の接続設定に加え Workers AI 実行権限の AI_TOKEN を環境に設定し、`npm run analyze -- 10` を実行する。**本番D1の未処理投稿を最大10件、Cloudflareへ送信する**。Cron と同じカウンタを使用。重複実行を避けるため Cron での AI 処理を止めた状態で実施する。最初は1件で動作を確認。以降は `npm run history -- --remote` で解析済み履歴を取得し、比較に使える。
- ルールやモデルを変える場合は src/analysis.js の policy.version を更新し、同じ入力で比較できるよう旧履歴を退避する。既存の解析は自動で再実行されない。AI結果の効果は、同じ投稿のルール版との差分で評価する。
