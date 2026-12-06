export interface HlsByteRange {
  length: number;
  offset?: number;
}

export interface HlsKeyInfo {
  method: "NONE" | "AES-128" | "SAMPLE-AES" | string;
  uri?: string;
  iv?: Uint8Array;
  keyFormat?: string;
  isDrm: boolean;
}

export interface HlsSegment {
  index: number;
  /** Media sequence number (EXT-X-MEDIA-SEQUENCE + index); default AES-128 IV and live dedup key. */
  sequence: number;
  uri: string;
  duration: number;
  byteRange?: HlsByteRange;
  mapUri?: string;
  mapByteRange?: HlsByteRange;
  key?: HlsKeyInfo;
  discontinuity?: boolean;
}

export interface HlsStreamVariant {
  uri: string;
  bandwidth: number;
  width?: number;
  height?: number;
  codecs?: string;
  audioGroupId?: string;
  subtitleGroupId?: string;
}

export interface HlsMediaRendition {
  type: "AUDIO" | "SUBTITLES" | "CLOSED-CAPTIONS" | "VIDEO";
  groupId: string;
  name: string;
  language?: string;
  uri?: string;
  default?: boolean;
}

export interface HlsPlaylist {
  kind: "master" | "media";
  isProtected: boolean;
  isLive: boolean;
  hasEndList: boolean;
  mediaSequence: number;
  playlistType?: "VOD" | "EVENT";
  targetDuration?: number;
  variants: HlsStreamVariant[];
  renditions: HlsMediaRendition[];
  segments: HlsSegment[];
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1];
    const val = m[3] !== undefined ? m[3] : (m[2] ?? "");
    if (key) attrs[key] = val;
  }
  return attrs;
}

function parseByteRange(raw: string, prevEndOffset: number): HlsByteRange | undefined {
  const [lenStr, offStr] = raw.split("@");
  const length = Number(lenStr);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const offset = offStr !== undefined ? Number(offStr) : prevEndOffset;
  return { length, offset: Number.isFinite(offset) ? offset : undefined };
}

function parseHexIv(hexRaw: string): Uint8Array | undefined {
  const clean = hexRaw.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{32}$/.test(clean)) return undefined;
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function resolveUri(baseUrl: string, ref: string): string {
  try {
    return new URL(ref, baseUrl).toString();
  } catch {
    return ref;
  }
}

export function parseHlsPlaylist(content: string, baseUrl: string): HlsPlaylist {
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  const variants: HlsStreamVariant[] = [];
  const renditions: HlsMediaRendition[] = [];
  const segments: HlsSegment[] = [];

  let isMaster = false;
  let isProtected = false;
  let hasEndList = false;
  let playlistType: "VOD" | "EVENT" | undefined;
  let targetDuration: number | undefined;
  let mediaSequence = 0;

  let currentKey: HlsKeyInfo | undefined;
  let currentMapUri: string | undefined;
  let currentMapRange: HlsByteRange | undefined;
  let pendingDuration = 0;
  let pendingByteRange: HlsByteRange | undefined;
  let nextDiscontinuity = false;
  let prevSegmentEnd = 0;
  let pendingStreamAttrs: Record<string, string> | null = null;

  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      pendingStreamAttrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA:")) {
      isMaster = true;
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      const type = (attrs.TYPE as HlsMediaRendition["type"]) || "AUDIO";
      renditions.push({
        type,
        groupId: attrs["GROUP-ID"] ?? "",
        name: attrs.NAME ?? "",
        language: attrs.LANGUAGE,
        uri: attrs.URI ? resolveUri(baseUrl, attrs.URI) : undefined,
        default: attrs.DEFAULT === "YES"
      });
      continue;
    }

    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-KEY:".length));
      const method = attrs.METHOD ?? "NONE";
      const keyFormat = attrs.KEYFORMAT ?? "identity";
      const isDrm =
        method === "SAMPLE-AES" ||
        (method !== "NONE" && keyFormat.toLowerCase() !== "identity");
      if (isDrm) isProtected = true;

      currentKey =
        method === "NONE"
          ? undefined
          : {
              method,
              uri: attrs.URI ? resolveUri(baseUrl, attrs.URI) : undefined,
              iv: attrs.IV ? parseHexIv(attrs.IV) : undefined,
              keyFormat,
              isDrm
            };
      continue;
    }

    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) {
        currentMapUri = resolveUri(baseUrl, attrs.URI);
        currentMapRange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : undefined;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const val = Number(line.slice("#EXT-X-TARGETDURATION:".length));
      if (Number.isFinite(val)) targetDuration = val;
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const val = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
      if (Number.isFinite(val) && val >= 0) mediaSequence = val;
      continue;
    }

    if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      const t = line.slice("#EXT-X-PLAYLIST-TYPE:".length).toUpperCase();
      if (t === "VOD" || t === "EVENT") playlistType = t;
      continue;
    }

    if (line.startsWith("#EXT-X-ENDLIST")) {
      hasEndList = true;
      continue;
    }

    if (line.startsWith("#EXT-X-DISCONTINUITY")) {
      nextDiscontinuity = true;
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      const durPart = line.slice("#EXTINF:".length).split(",")[0];
      const dur = Number(durPart);
      pendingDuration = Number.isFinite(dur) ? dur : 0;
      continue;
    }

    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = parseByteRange(line.slice("#EXT-X-BYTERANGE:".length), prevSegmentEnd);
      if (pendingByteRange && pendingByteRange.offset !== undefined) {
        prevSegmentEnd = pendingByteRange.offset + pendingByteRange.length;
      }
      continue;
    }

    if (line.startsWith("#")) continue;

    // Non-comment URI line
    const resolved = resolveUri(baseUrl, line);
    if (pendingStreamAttrs) {
      const resParts = (pendingStreamAttrs.RESOLUTION ?? "").split("x");
      const width = resParts[0] ? Number(resParts[0]) : undefined;
      const height = resParts[1] ? Number(resParts[1]) : undefined;
      variants.push({
        uri: resolved,
        bandwidth: Number(pendingStreamAttrs.BANDWIDTH ?? 0) || 0,
        width: width && Number.isFinite(width) ? width : undefined,
        height: height && Number.isFinite(height) ? height : undefined,
        codecs: pendingStreamAttrs.CODECS,
        audioGroupId: pendingStreamAttrs.AUDIO,
        subtitleGroupId: pendingStreamAttrs.SUBTITLES
      });
      pendingStreamAttrs = null;
    } else {
      segments.push({
        index: segments.length,
        sequence: mediaSequence + segments.length,
        uri: resolved,
        duration: pendingDuration,
        byteRange: pendingByteRange,
        mapUri: currentMapUri,
        mapByteRange: currentMapRange,
        key: currentKey,
        discontinuity: nextDiscontinuity || undefined
      });
      pendingDuration = 0;
      pendingByteRange = undefined;
      nextDiscontinuity = false;
    }
  }

  return {
    kind: isMaster || variants.length > 0 ? "master" : "media",
    isProtected,
    isLive: !isMaster && !hasEndList && playlistType !== "VOD",
    hasEndList,
    mediaSequence,
    playlistType,
    targetDuration,
    variants,
    renditions,
    segments
  };
}
