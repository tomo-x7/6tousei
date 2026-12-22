import { Radio } from "lucide-react";
import { ExternalLink, stamp, staleSources } from "./presentation.jsx";
import { SubmissionForm } from "./SubmissionForm.jsx";

const providers = {
  rss: "予備RSS（更新目安40分以上）",
  teapawt: "予備経路 teapawt",
  fx: "FxTwitter v2",
};

export function SourcesView({ sources, now, onStatus }) {
  const delayed = new Set(
    staleSources(sources, now).map(({ account }) => account),
  );

  return (
    <div className="secondary-view">
      <h2 className="view-title">公式投稿</h2>
      <div className="feed-list">
        {sources.map(
          ({ account, latest, success, provider, retryAt, error }) => {
            const url = "https://x.com/" + account;
            return (
              <article className="card feed" key={account}>
                <div className="feed-heading">
                  <div className="feed-account">
                    <Radio size={19} aria-hidden="true" />
                    <ExternalLink href={url}>@{account}</ExternalLink>
                  </div>
                  <span
                    className="feed-health"
                    data-delayed={delayed.has(account)}
                  >
                    {delayed.has(account) ? "取得遅延" : "取得済み"}
                  </span>
                </div>
                <p className="feed-copy">
                  {latest?.text?.slice(0, 190) ||
                    "表示できる投稿はありません。"}
                </p>
                {latest && (
                  <ExternalLink href={url + "/status/" + latest.id}>
                    {stamp(latest.createdAt)}の投稿
                  </ExternalLink>
                )}
                <p className="hint">
                  最終取得 {stamp(success)}
                  {providers[provider] && " · " + providers[provider]}
                </p>
                {(error || retryAt > now) && (
                  <p className="feed-warning">
                    {error}
                    {retryAt > now && " 再試行 " + stamp(retryAt)}
                  </p>
                )}
              </article>
            );
          },
        )}
      </div>
      <section className="card">
        <h3>公式投稿を取り込む</h3>
        <SubmissionForm button="取り込む" onSubmit={onStatus}>
          <label className="field">
            投稿URL
            <input
              name="url"
              type="url"
              placeholder="https://x.com/…/status/…"
              required
            />
          </label>
        </SubmissionForm>
      </section>
    </div>
  );
}
