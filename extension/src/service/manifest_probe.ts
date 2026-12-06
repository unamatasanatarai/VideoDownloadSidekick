import { parseHlsPlaylist } from "../download_worker/hls_parser.js";
import { isAudioRepresentation, isVideoRepresentation, parseDashManifest } from "../download_worker/dash_parser.js";
import { simpleHash } from "../shared/hash.js";
import type { AudioTrack } from "../shared/types.js";
import { stripUrlQuery } from "../shared/validators.js";

const PROBE_TIMEOUT_MS = 8000;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export interface ProbedVariant {
  url: string;
  extension: string;
  width?: number;
  height?: number;
  bandwidth?: number;
  videoCodec?: string;
  audioCodec?: string;
  audioTrackId?: string;
  representationId?: string;
  hasVideo: boolean;
  hasAudio: boolean;
}

export interface ManifestProbe {
  kind: "hls" | "dash";
  isMaster: boolean;
  isLive: boolean;
  isProtected: boolean;
  durationS?: number;
  variants: ProbedVariant[];
  audioTracks: AudioTrack[];
  /** Query-stripped URLs of playlists referenced by this manifest (variant/rendition playlists). */
  childUrls: string[];
}

function splitCodecs(codecs?: string): { video?: string; audio?: string } {
  const out: { video?: string; audio?: string } = {};
  for (const c of (codecs ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    if (/^(avc|hvc|hev|vp0?8|vp0?9|av01|dvh)/i.test(c)) out.video ??= c;
    else if (/^(mp4a|opus|ac-3|ec-3|vorbis|flac|mp3)/i.test(c)) out.audio ??= c;
  }
  return out;
}

export function probeHls(text: string, url: string): ManifestProbe {
  const pl = parseHlsPlaylist(text, url);
  if (pl.kind === "media") {
    const durationS = pl.segments.reduce((sum, s) => sum + s.duration, 0) || undefined;
    return {
      kind: "hls",
      isMaster: false,
      isLive: pl.isLive,
      isProtected: pl.isProtected,
      durationS: pl.isLive ? undefined : durationS,
      variants: [{ url, extension: "mp4", hasVideo: true, hasAudio: true }],
      audioTracks: [],
      childUrls: []
    };
  }

  const audioTracks: AudioTrack[] = [];
  const defaultAudioByGroup = new Map<string, string>();
  for (const r of pl.renditions) {
    if (r.type !== "AUDIO" || !r.uri) continue;
    const id = `a_${simpleHash(r.uri)}`;
    if (!audioTracks.some((a) => a.id === id)) {
      audioTracks.push({ id, lang: r.language, label: r.name || r.language, url: r.uri });
    }
    if (r.default || !defaultAudioByGroup.has(r.groupId)) defaultAudioByGroup.set(r.groupId, id);
  }

  const seen = new Set<string>();
  const variants: ProbedVariant[] = [];
  for (const v of pl.variants) {
    if (seen.has(v.uri)) continue;
    seen.add(v.uri);
    const codecs = splitCodecs(v.codecs);
    const audioOnly = !v.width && !v.height && Boolean(codecs.audio) && !codecs.video;
    variants.push({
      url: v.uri,
      extension: audioOnly ? "m4a" : "mp4",
      width: v.width,
      height: v.height,
      bandwidth: v.bandwidth || undefined,
      videoCodec: codecs.video,
      audioCodec: codecs.audio,
      audioTrackId: v.audioGroupId ? defaultAudioByGroup.get(v.audioGroupId) : undefined,
      hasVideo: !audioOnly,
      hasAudio: true
    });
  }

  const childUrls = new Set<string>();
  for (const v of pl.variants) childUrls.add(stripUrlQuery(v.uri));
  for (const r of pl.renditions) if (r.uri) childUrls.add(stripUrlQuery(r.uri));

  return {
    kind: "hls",
    isMaster: true,
    isLive: false,
    isProtected: pl.isProtected,
    variants,
    audioTracks,
    childUrls: [...childUrls]
  };
}

export function probeDash(text: string, url: string): ManifestProbe {
  const mpd = parseDashManifest(text, url);
  const audios = mpd.representations.filter(isAudioRepresentation);
  const videos = mpd.representations.filter(isVideoRepresentation);
  const audioTracks: AudioTrack[] = audios
    .sort((a, b) => b.bandwidth - a.bandwidth)
    .map((a) => ({
      id: `a_${simpleHash(`${url}#${a.id}`)}`,
      lang: a.lang,
      codec: a.codecs,
      label: [a.lang, a.bandwidth ? `${Math.round(a.bandwidth / 1000)} kbps` : ""].filter(Boolean).join(" ")
    }));
  const source = videos.length > 0 ? videos : audios;
  const variants: ProbedVariant[] = source.map((r) => {
    const isVideo = isVideoRepresentation(r);
    return {
      url,
      extension: /webm/i.test(r.mimeType) ? "webm" : isVideo ? "mp4" : "m4a",
      width: r.width,
      height: r.height,
      bandwidth: r.bandwidth || undefined,
      videoCodec: isVideo ? r.codecs : undefined,
      audioCodec: isVideo ? audios[0]?.codecs : r.codecs,
      representationId: r.id,
      hasVideo: isVideo,
      hasAudio: !isVideo || audios.length > 0
    };
  });
  return {
    kind: "dash",
    isMaster: true,
    isLive: mpd.isLive,
    isProtected: mpd.isProtected,
    durationS: mpd.isLive ? undefined : mpd.durationS,
    variants,
    audioTracks,
    childUrls: []
  };
}

/** "hls" / "dash" when text is a playlist of that kind, else null (sniffed by content). */
export function manifestKindOf(text: string): "hls" | "dash" | null {
  const head = text.trimStart().slice(0, 2048);
  if (head.startsWith("#EXTM3U")) return "hls";
  if (/<MPD\b/i.test(head)) return "dash";
  return null;
}

/**
 * Fetches and parses a manifest from the event page. With kind "auto" the content decides, for
 * playlists served under unrecognizable URLs or content types. Failures (e.g. a CDN that insists
 * on a Referer) are non-fatal: the caller keeps the unparsed single-variant entry.
 */
export async function fetchManifest(
  url: string,
  kind: "hls" | "dash" | "auto",
  fetchFn: typeof fetch = fetch
): Promise<{ kind: "hls" | "dash"; probe: ManifestProbe } | null> {
  try {
    const resp = await fetchFn(url, {
      credentials: "include",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    if (!resp.ok) return null;
    const len = Number(resp.headers.get("content-length") ?? 0);
    if (len > MAX_MANIFEST_BYTES) return null;
    const text = await resp.text();
    if (text.length > MAX_MANIFEST_BYTES) return null;
    const found = manifestKindOf(text);
    if (!found || (kind !== "auto" && found !== kind)) return null;
    const base = resp.url || url;
    return { kind: found, probe: found === "hls" ? probeHls(text, base) : probeDash(text, base) };
  } catch {
    return null;
  }
}

export async function fetchManifestProbe(
  url: string,
  kind: "hls" | "dash",
  fetchFn: typeof fetch = fetch
): Promise<ManifestProbe | null> {
  return (await fetchManifest(url, kind, fetchFn))?.probe ?? null;
}
