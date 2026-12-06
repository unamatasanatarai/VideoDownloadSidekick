const MAX_HEADER_CACHE = 2000;

/** Smaller progressive files are almost always UI sounds, previews or stream pieces. */
export const DEFAULT_MIN_MEDIA_BYTES = 512 * 1024;

const AD_HOST_PATTERNS = [
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google.",
  "amazon-adsystem.com",
  "taboola.com",
  "outbrain.com",
  "scorecardresearch.com"
];

/**
 * Hosts that only ever serve MSE chunks (not standalone media). Such sites are handled by the
 * Sidekick + yt-dlp path (SPEC 0.1 / 6.4), so their chunks are never listed as media.
 */
const MSE_CHUNK_HOST_PATTERNS = ["googlevideo.com"];

/** Request headers worth replaying for a download. Secrets (Cookie, Authorization) never qualify. */
const REPLAY_HEADER_NAMES = new Set(["referer", "origin", "user-agent"]);

export function pickReplayHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    if (REPLAY_HEADER_NAMES.has(k.toLowerCase()) && typeof v === "string" && !/[\r\n]/.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

export function isMseChunkHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return MSE_CHUNK_HOST_PATTERNS.some((p) => host === p || host.endsWith(`.${p}`));
  } catch {
    return false;
  }
}

export interface CachedRequestHeaders {
  url: string;
  headers: Record<string, string>;
  timestamp: number;
}

export interface DetectedNetworkMedia {
  tabId: number;
  url: string;
  pageUrl?: string;
  cookieStoreId?: string;
  incognito?: boolean;
  contentType: string;
  extension: string;
  kind: "direct" | "hls" | "dash";
  size?: number;
  isRange: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
  requestHeaders: Record<string, string>;
  /** webRequest type "media": requested by a media element, not by a script (MSE). */
  fromMediaElement?: boolean;
}

/**
 * In-memory LRU for request headers. Never persisted to storage.
 */
export class HeaderLRU {
  private map = new Map<string, CachedRequestHeaders>();

  set(requestId: string, entry: CachedRequestHeaders): void {
    if (this.map.has(requestId)) {
      this.map.delete(requestId);
    } else if (this.map.size >= MAX_HEADER_CACHE) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(requestId, entry);
  }

  get(requestId: string): CachedRequestHeaders | undefined {
    const val = this.map.get(requestId);
    if (!val) return undefined;
    this.map.delete(requestId);
    this.map.set(requestId, val);
    return val;
  }

  delete(requestId: string): void {
    this.map.delete(requestId);
  }

  clear(): void {
    this.map.clear();
  }
}

export function isAdOrTrackerHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return AD_HOST_PATTERNS.some((p) => host.includes(p));
  } catch {
    return false;
  }
}

export function parseContentRangeTotal(headerVal?: string): number | undefined {
  if (!headerVal) return undefined;
  const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(headerVal);
  if (!match || !match[1]) return undefined;
  const total = Number(match[1]);
  return Number.isFinite(total) ? total : undefined;
}

/** Paths that are always pieces of an HLS/DASH stream, never a whole file. */
const SEGMENT_PATH_RE = /\.(ts|m4s|m2ts|cmfv|cmfa|aac\.part)$/i;

/** Content types only ever used for stream segments. */
const SEGMENT_TYPES = new Set(["video/mp2t", "audio/mp2t", "video/iso.segment", "audio/iso.segment", "video/vnd.dlna.mpeg-tts"]);

/** A stream segment: not listed itself, but a sign that the tab streams from a playlist. */
export function isSegmentUrl(url: string): boolean {
  try {
    return SEGMENT_PATH_RE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** A stream segment, known by its path or by its content type. */
export function isSegmentResponse(url: string, contentTypeRaw: string): boolean {
  const ct = contentTypeRaw.split(";")[0]?.trim().toLowerCase() ?? "";
  return SEGMENT_TYPES.has(ct) || isSegmentUrl(url);
}

const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mkv|flv|mov|mpeg|mpg|3gp|avi|wmv|mp3|aac|m4a|ogg|ogv|oga|opus|flac|wav|weba)$/i;
const AUDIO_EXTS = new Set(["mp3", "aac", "m4a", "ogg", "oga", "opus", "flac", "wav", "weba"]);

/** The file extension named by a Content-Disposition header, if it is a media one. */
export function dispositionMediaExt(header?: string): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  let name = star?.[1] ?? plain?.[1];
  if (!name) return undefined;
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep raw
  }
  return MEDIA_EXT_RE.exec(name.trim())?.[1]?.toLowerCase();
}

/**
 * Media named in the query instead of the path, e.g. "/get?file=clip.mp4" or "?mime=video%2Fwebm".
 * Returns a content type or an extension.
 */
function queryMediaHint(u: URL): { ct?: string; ext?: string } | undefined {
  for (const [k, v] of u.searchParams) {
    const val = v.trim().toLowerCase();
    if (/^(mime|mimetype|type|content-?type|ct)$/i.test(k) && /^(video|audio)\/[\w.+-]+$/.test(val)) return { ct: val };
    const ext = MEDIA_EXT_RE.exec(val.split(/[?#]/)[0] ?? "")?.[1];
    if (ext) return { ext: ext.toLowerCase() };
  }
  return undefined;
}

/** Responses that are never a media file, whatever the URL says (error pages, JSON APIs, images). */
const NON_MEDIA_TYPE_RE = /^(text\/(html|css|javascript|plain|xml)|application\/(json|javascript|xml|xhtml\+xml)|image\/|font\/)/;

export interface ClassifyHints {
  contentDisposition?: string;
  /** Requested by a <video>/<audio> element (webRequest type "media"): media whatever its type. */
  fromMediaElement?: boolean;
}

export function isTinyRangeProbe(rangeHeader?: string): boolean {
  if (!rangeHeader) return false;
  const m = /bytes=(\d+)-(\d+)/i.exec(rangeHeader);
  if (!m || !m[1] || !m[2]) return false;
  const start = Number(m[1]);
  const end = Number(m[2]);
  return end >= start && end - start <= 1024;
}

export function classifyMediaResponse(
  url: string,
  contentTypeRaw: string,
  statusCode: number,
  contentLength?: number,
  contentRange?: string,
  rangeReqHeader?: string,
  minSizeBytes = DEFAULT_MIN_MEDIA_BYTES,
  hints?: ClassifyHints
): Omit<DetectedNetworkMedia, "tabId" | "requestHeaders" | "pageUrl" | "cookieStoreId" | "incognito"> | null {
  if (statusCode !== 200 && statusCode !== 206) return null;
  if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
  if (isAdOrTrackerHost(url) || isMseChunkHost(url)) return null;

  const ct = contentTypeRaw.split(";")[0]?.trim().toLowerCase() ?? "";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  const pathname = parsedUrl.pathname.toLowerCase();

  // HLS
  if (
    ct === "application/vnd.apple.mpegurl" ||
    ct === "application/x-mpegurl" ||
    pathname.endsWith(".m3u8")
  ) {
    return {
      url,
      contentType: ct || "application/vnd.apple.mpegurl",
      extension: "mp4",
      kind: "hls",
      isRange: false,
      hasVideo: true,
      hasAudio: true
    };
  }

  // DASH
  if (ct === "application/dash+xml" || pathname.endsWith(".mpd")) {
    return {
      url,
      contentType: ct || "application/dash+xml",
      extension: "mp4",
      kind: "dash",
      isRange: false,
      hasVideo: true,
      hasAudio: true
    };
  }

  // Pieces of a stream: the manifest, not its segments, is what gets listed.
  if (isSegmentResponse(url, ct)) return null;
  if (NON_MEDIA_TYPE_RE.test(ct)) return null;

  // Progressive video / audio
  const videoExtMap: Record<string, string> = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
    "video/x-flv": "flv",
    "video/quicktime": "mov",
    "video/mpeg": "mpeg",
    "video/3gpp": "3gp",
    "video/x-m4v": "m4v",
    "video/ogg": "ogv",
    "video/x-msvideo": "avi",
    "video/avi": "avi",
    "video/x-ms-wmv": "wmv"
  };
  const audioExtMap: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/aac": "aac",
    "audio/mp4": "m4a",
    "audio/ogg": "ogg",
    "audio/webm": "webm",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/x-m4a": "m4a",
    "audio/opus": "opus"
  };

  const fromType = (t: string): { ext: string; audio: boolean } | undefined => {
    if (videoExtMap[t]) return { ext: videoExtMap[t]!, audio: false };
    if (audioExtMap[t]) return { ext: audioExtMap[t]!, audio: true };
    return undefined;
  };
  const fromExt = (e: string): { ext: string; audio: boolean } => ({ ext: e, audio: AUDIO_EXTS.has(e) });

  const pathExt = MEDIA_EXT_RE.exec(pathname)?.[1]?.toLowerCase();
  const dispExt = dispositionMediaExt(hints?.contentDisposition);
  const query = queryMediaHint(parsedUrl);

  // Most specific first: the declared type, then names the server gives, then what loaded it.
  let found =
    fromType(ct) ??
    (dispExt ? fromExt(dispExt) : undefined) ??
    (pathExt ? fromExt(pathExt) : undefined) ??
    (query?.ct ? fromType(query.ct) : undefined) ??
    (query?.ext ? fromExt(query.ext) : undefined);
  // Unknown video/* or audio/* subtypes are still media.
  if (!found && (ct.startsWith("video/") || ct.startsWith("audio/"))) {
    found = { ext: ct.startsWith("audio/") ? "m4a" : "mp4", audio: ct.startsWith("audio/") };
  }
  if (!found && hints?.fromMediaElement) found = { ext: "mp4", audio: false };
  if (!found) return null;
  const ext = found.ext;
  const isAudio = found.audio;

  // Filter out tiny range probes. A range that starts mid-file is kept: it names the same file
  // (the registry merges it by URL) and Content-Range carries the full size.
  if (isTinyRangeProbe(rangeReqHeader)) return null;

  const totalSize = parseContentRangeTotal(contentRange) ?? contentLength;
  if (totalSize !== undefined && totalSize < minSizeBytes) {
    return null;
  }

  return {
    url,
    contentType: ct,
    extension: ext,
    kind: "direct",
    size: totalSize,
    isRange: statusCode === 206,
    hasVideo: !isAudio,
    hasAudio: true
  };
}
