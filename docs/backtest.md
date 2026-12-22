# 当日予測の時系列バックテスト

モデル追加を検討するときは、現行方式、機械学習、生存時間分析、アンサンブルをまとめた [予測モデルの比較](model-bench.md) を参照する。

当日専用の開店・次枠モデルと再検証コマンドは [当日の予測 v3](today-forecast.md) に記録する。

最初の呼出を観測する前の比較と、夕方の準備投稿後に表示する開店幅は [A枠呼出前の当日予測](pre-a-forecast.md) を参照する。

Node.js で保存済みの投稿と解析結果を読み込む。通信や AI 呼び出しは行わない。入力と出力は Git 管理外の `private/` に置く。

```sh
# チューニング中は前半の結果だけ表示
node scripts/backtest.js private/history.json --tune-only > private/tune.json
# 係数を固定した後、後半を含む最終比較
node scripts/backtest.js private/history.json > private/report.json
# 例として後半の21時の開店予測を一覧表示
node -e "console.table(require('./private/report.json').summary.holdout[21].start)"
```

## 評価の対象

- 履歴は `[{id, account, createdAt, text, hints?}]` 形式。投稿時刻は UTC の ISO 文字列、ID は文字列。AI の解析結果は各投稿だけから得た `hints` を使う。バックテストでは解析時刻や取得時刻を参照しないので、投稿と同時に利用できた仮定になる。
- [予測器](../apps/worker/src/forecast.js) が告知から抽出した日ごとの最終営業回を照合先にする。開店予定や記帳の投稿時刻は実際とずれる場合がある。休業を含む実績を確認できた日は下記の任意ファイルで日単位に上書きする。正解データは予測入力に加えない。
- 営業日が終わった観測日を昇順に並べ、古い半分（端数切り捨て）を調整用の `tune`、残りを評価用の `holdout` にする。各日 JST 12、18、21 時と、正午以降に正規表現または AI が最初に準備と判定した投稿の直後（`afterPrep`）で、その時点までの投稿だけを渡す。後半でも前日までの履歴が順次増える。準備投稿のない日は `afterPrep` の対象外。
- `baseline` は現行コードで準備・AI 補正を両方オフ、`prep` は準備のみオン、`ai` はAI 優先、判定不能時は正規表現。AI だけが検出した候補も全方式で同じ時点を比較する。解析結果がなければ後二者は同じ値になる。

## 任意の正解ファイル

`node scripts/backtest.js private/history.json private/labels.json` で指定する。以下は架空の例。営業日ごとに1件、時刻は営業日の午前0時からの分数（24:15 は 1455）。時刻不明は null、メニュー不明は空文字。営業の有無が不明な日は書かない。

```json
[
  {"date":"2026-01-10","open":true,"start":1455,"signup":1410,"menu":"醤油らーめん・中華そば"},
  {"date":"2026-01-11","open":false,"start":null,"signup":null,"menu":""}
]
```

## 指標の読み方

`summary` の各時点で、対象数が `eligible`、回答数が `n`、棄権数が `abstained`。同じ条件での比較には全方式が答えた `common` を使い、棄権数の変化も確認する。回答がなければ指標は null。

| 項目 | 測定方法 |
| --- | --- |
| 営業 `open` | [表示しきい値](../apps/worker/src/tuning.js) による営業・休業の正答率 `hitPct`。中間とスコアなしは棄権 |
| 開店 `start`・記帳 `signup` | 平均絶対誤差 `maeMinutes`（分） |
| メニュー `menu` | 実績を「・」で分け、文字幅と空白を揃えて候補がいずれかと一致した割合 `hitPct` |

`details` で日付ごとの照合先 `actual`、各予測 `predictions`、評価から外した項目と理由 `skip` を確認できる。告知済み・到来済みの項目、休業日の時刻や品名、欠測を除外する。朝の営業だけで終了した日を夜の予測と照合しない。営業回が曖昧な日は元投稿を確認する。

欠測日は休業に数えないので、休業告知が少なければ営業寄りに偏る。少数例で調整せず、評価期間、対象件数、誤差、欠測状況を [調整記録](tuning.md) に追記する。結果を見てさらに変更したら、次は未使用の期間で評価する。

## 比較表の作成

`node scripts/report.js private/report.json > private/report.md` で日本語の比較表を生成する。調整時は入力と出力を tune.json、tune.md に変更する。入力履歴、正解ファイル、使用したコミット、集計結果を検証ごとに手元で保管する。予測側の入力は投稿時刻基準で、その時点で運用 DB に取り込まれていたかまでは再現しない。大量履歴ではダッシュボードの読込件数上限との差も生じ得る。

## v2 の再検証

添付履歴や本番 D1 のエクスポートを `private/` に保存する。次の営業確率スクリプトは日別明細や投稿を出力しない。比較期間は両アカウントが収録されていることを確認する。取得漏れが確認された日は `--exclude YYYY-MM-DD` を繰り返し指定する。日単位の実績を別に収集した場合は `--labels private/labels.json` を渡せる。

```sh
# 観測元・ラベルの確認
node scripts/forecast-data.js private/history.json
# 係数の候補比較。最終評価期間の指標は出ない
node scripts/backtest-open.js private/history.json \
  --from 2026-06-06 --validation 2026-08-15 --holdout 2026-10-01 --to 2026-12-20
# 候補を固定して最終評価
node scripts/backtest-open.js private/history.json \
  --from 2026-06-06 --validation 2026-08-15 --holdout 2026-10-01 --to 2026-12-20 \
  --model events-1-shrink
```

営業確率は店舗260件・呼出90件の本番と同じ上限を再現する。今日の評価は6、12、18、21、24、27時、1〜6日先は発行日の正午。取得・解析時刻が記録されていればそれを使う。営業日が終わり、根拠となる投稿が利用可能になった後にだけ、実績を学習へ加える。指定した境界より前に発行された予測は後半の採点からも外す。最終集計の `model.evidence` が日内更新の係数で、本番は `apps/worker/src/tuning.js` の `todayOpenModel` に保持する。最終評価で見た期間を次回の調整に使う場合は、さらに後ろに未使用の期間を取る。

開店・記帳・メニューの手順は [時刻・メニューの評価](timing.md)、呼出・終電は [ブロック・着丼・終電の試算](train.md)。
