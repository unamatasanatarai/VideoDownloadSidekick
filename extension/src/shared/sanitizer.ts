const WINDOWS_RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
]);

const INVALID_CHARS_RE = /[<>:"/\\|?*\x00-\x1F]/g;
const WHITESPACE_RE = /\s+/g;
const MAX_SEGMENT_BYTES = 200;

const encoder = new TextEncoder();

/**
 * Truncates a UTF-8 string so its byte length never exceeds maxBytes,
 * without splitting multi-byte UTF-8 sequences.
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (encoder.encode(input).length <= maxBytes) {
    return input;
  }
  let result = "";
  let bytes = 0;
  for (const ch of input) {
    const chBytes = encoder.encode(ch).length;
    if (bytes + chBytes > maxBytes) {
      break;
    }
    result += ch;
    bytes += chBytes;
  }
  return result;
}

/**
 * Sanitizes a single path segment (file or folder name) for cross-OS safety.
 */
export function sanitizeSegment(raw: string, fallback = "media"): string {
  let cleaned = raw
    .replace(INVALID_CHARS_RE, "_")
    .replace(WHITESPACE_RE, " ")
    .trim()
    .replace(/[. ]+$/, "");

  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = fallback;
  }

  // Check Windows reserved device names (with or without extension)
  const dotIdx = cleaned.indexOf(".");
  const stem = dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx);
  if (WINDOWS_RESERVED.has(stem.toUpperCase())) {
    cleaned = `_${cleaned}`;
  }

  // Enforce 200-byte filesystem limit while preserving extension if present
  if (encoder.encode(cleaned).length > MAX_SEGMENT_BYTES) {
    const lastDot = cleaned.lastIndexOf(".");
    if (lastDot > 0 && cleaned.length - lastDot <= 16) {
      const ext = cleaned.slice(lastDot);
      const extBytes = encoder.encode(ext).length;
      const base = truncateUtf8Bytes(cleaned.slice(0, lastDot), MAX_SEGMENT_BYTES - extBytes)
        .replace(/[. ]+$/, "");
      cleaned = `${base || fallback}${ext}`;
    } else {
      cleaned = truncateUtf8Bytes(cleaned, MAX_SEGMENT_BYTES).replace(/[. ]+$/, "");
    }
  }

  return cleaned || fallback;
}

/**
 * Sanitizes a relative download path (may contain `/` subfolder separators),
 * rejecting path traversal and sanitizing each segment individually.
 */
export function sanitizeDownloadPath(rawPath: string, fallbackExt = "mp4"): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const rawSegments = normalized
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "." && s !== "..");

  if (rawSegments.length === 0) {
    return `video.${sanitizeSegment(fallbackExt, "mp4")}`;
  }

  const sanitized = rawSegments.map((seg, idx) =>
    sanitizeSegment(seg, idx === rawSegments.length - 1 ? "video" : "folder")
  );
  return sanitized.join("/");
}
