import { ArrowUpRight } from "lucide-react";

export function time(minutes) {
  if (minutes == null) return "—";
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return hours + ":" + String(minutes % 60).padStart(2, "0");
}

export function dateLabel(date) {
  const day = "日月火水木金土"[new Date(date).getUTCDay()];
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8))}（${day}）`;
}

export function stamp(value) {
  return value
    ? new Date(value).toLocaleString("ja-JP", {
        timeZone: "Asia/Tokyo",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "なし";
}

export function TimeValue({ minutes, estimated }) {
  return (
    <>
      {time(minutes)}
      {minutes != null && estimated && <small>頃</small>}
    </>
  );
}

export function ExternalLink({ href, children }) {
  return (
    <a
      className="external-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children} <ArrowUpRight size={15} aria-hidden="true" />
    </a>
  );
}

export function staleSources(sources, now) {
  return sources.filter(
    (source) =>
      source.error ||
      source.failures ||
      !source.success ||
      now - Date.parse(source.success) >
        (source.provider === "fx" ? 180_000 : 900_000),
  );
}
