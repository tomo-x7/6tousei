import { useState } from "react";

export function SubmissionForm({ onSubmit, button, children }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState(null);

  async function submit(event) {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(event.currentTarget));
    setPending(true);
    setMessage(null);
    try {
      await onSubmit(payload);
      setMessage({ text: "保存しました。" });
    } catch (error) {
      setMessage({ text: error.message, error: true });
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="submission-form" onSubmit={submit} aria-busy={pending}>
      {children}
      <div className="form-actions">
        <button className="button primary" disabled={pending}>
          {pending ? "送信中…" : button}
        </button>
        <p
          className={message?.error ? "form-error" : "form-feedback"}
          role="status"
        >
          {message?.text}
        </p>
      </div>
    </form>
  );
}
