import { PROTOCOL_VERSION, type FromInjectedToService, type InjectedMediaPayload } from "./types.js";

const SECRET_HEADER_NAMES = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token"
]);

export function isHttpOrHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function sanitizeString(raw: unknown, maxLen = 512): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(/[\x00-\x1F\x7F]/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function sanitizePositiveNumber(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
}

export function validateInjectedMessage(msg: unknown): FromInjectedToService | null {
  if (!msg || typeof msg !== "object") return null;
  const obj = msg as Record<string, unknown>;
  if (obj.v !== PROTOCOL_VERSION || obj.channel !== "injected_to_service") return null;
  if (!obj.payload || typeof obj.payload !== "object") return null;

  const p = obj.payload as Record<string, unknown>;
  const kind = p.kind;
  if (kind !== "media_url" && kind !== "mse_event" && kind !== "drm_detected" && kind !== "page_metadata" && kind !== "mse_capture") {
    return null;
  }

  const sanitized: InjectedMediaPayload = { kind };

  if (p.url !== undefined) {
    if (!isHttpOrHttpsUrl(p.url)) return null;
    sanitized.url = p.url;
  }
  if (p.thumbnailUrl !== undefined && isHttpOrHttpsUrl(p.thumbnailUrl)) {
    sanitized.thumbnailUrl = p.thumbnailUrl;
  }
  if (p.contentType !== undefined) {
    sanitized.contentType = sanitizeString(p.contentType, 128);
  }
  if (p.title !== undefined) {
    sanitized.title = sanitizeString(p.title, 300);
  }
  if (p.duration !== undefined) {
    sanitized.duration = sanitizePositiveNumber(p.duration);
  }
  if (p.width !== undefined) {
    sanitized.width = sanitizePositiveNumber(p.width);
  }
  if (p.height !== undefined) {
    sanitized.height = sanitizePositiveNumber(p.height);
  }
  if (typeof p.isPlaying === "boolean") {
    sanitized.isPlaying = p.isPlaying;
  }
  if (kind === "mse_capture") {
    if (typeof p.captureId !== "string" || !/^[0-9a-f]{16}$/.test(p.captureId)) return null;
    sanitized.captureId = p.captureId;
    sanitized.size = sanitizePositiveNumber(p.size) ?? 0;
    if (p.tracks !== undefined) sanitized.tracks = sanitizeString(p.tracks, 512);
    if (typeof p.truncated === "boolean") sanitized.truncated = p.truncated;
  }
  if (typeof p.opaqueMseOnly === "boolean") {
    sanitized.opaqueMseOnly = p.opaqueMseOnly;
  }

  return {
    v: PROTOCOL_VERSION,
    channel: "injected_to_service",
    payload: sanitized
  };
}

export function redactHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SECRET_HEADER_NAMES.has(k.toLowerCase()) ? "[REDACTED]" : v;
  }
  return out;
}

export function stripUrlQuery(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return rawUrl.split("?")[0] ?? rawUrl;
  }
}
