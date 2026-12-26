const MAX_REMOTE_IMAGE_URL_LENGTH = 2_000;
export const MAX_AVATAR_DATA_URL_LENGTH = 64 * 1024;

/** Check raster signatures, not just the filename, URL media type or picker hint. */
export function avatarRasterMime(base64: string): string | null {
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("UklGR") && base64.slice(11, 16) === "XRUJQ") return "image/webp";
  if (base64.startsWith("R0lGODdh") || base64.startsWith("R0lGODlh")) return "image/gif";
  return null;
}

export function remoteAvatarImageUrl(text: string): string | null {
  const value = text.trim();
  if (value.length > MAX_REMOTE_IMAGE_URL_LENGTH || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  const parts = /^https?:\/\/([^/?#]+)([^?#]*)/i.exec(value);
  if (!parts || parts[1]!.includes("@")) return null;
  try {
    if (/\.svgz?(?:[;/]|$)/i.test(decodeURIComponent(parts[2]!))) return null;
    new URL(value);
    return value;
  } catch {
    return null;
  }
}

/** Existing invalid pictures fall back to the generated avatar without losing the surrounding settings. */
export function avatarImageUrl(value: string | null): string | null {
  if (!value) return null;
  if (!value.startsWith("data:")) return remoteAvatarImageUrl(value);
  if (value.length > MAX_AVATAR_DATA_URL_LENGTH) return null;
  const header = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(value);
  if (!header) return null;
  const base64 = value.slice(header[0].length);
  return base64.length % 4 === 0 && avatarRasterMime(base64) === header[1] && /^[a-z\d+/]+={0,2}$/i.test(base64)
    ? value
    : null;
}
