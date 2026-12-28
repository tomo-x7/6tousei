import { normalizePhotoUrl } from "./sources.js";

const maxImageBytes = 256 * 1024;
function base64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  const chunkSize = 6144;
  let encoded = "";
  for (let i = 0; i < bytes.length; i += chunkSize)
    encoded += btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  return encoded;
}

export async function photoDataUrl(post, fetchImage = fetch) {
  const url = normalizePhotoUrl(post.photoUrl);
  if (!url || url !== post.photoUrl) throw Error("invalid photo URL");
  const response = await fetchImage(url, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  const type = response.headers.get("content-type")?.split(";")[0];
  const length = Number(response.headers.get("content-length"));
  if (
    !response.ok ||
    !["image/jpeg", "image/png", "image/webp"].includes(type) ||
    length > maxImageBytes ||
    !response.body
  ) {
    await response.body?.cancel();
    throw Error("invalid photo response");
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxImageBytes);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) throw Error("photo too large");
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (!offset) throw Error("empty photo");
  return `data:${type};base64,${base64(bytes.subarray(0, offset))}`;
}
