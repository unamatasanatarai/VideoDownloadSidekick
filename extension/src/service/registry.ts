import type { AudioTrack, MediaGroup, MediaSourceSpec, MediaVariant, PipelineSpec } from "../shared/types.js";
import type { DetectedNetworkMedia } from "./sniffer.js";
import type { ManifestProbe } from "./manifest_probe.js";
import { saveSessionTabMedia } from "../shared/storage.js";
import { simpleHash } from "../shared/hash.js";
import { isHttpOrHttpsUrl, sanitizeString, stripUrlQuery } from "../shared/validators.js";

/** Progressive hits below this size on a page that also streams HLS/DASH are treated as segments. */
const SEGMENT_LIKE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_GROUPS_PER_TAB = 50;
const MAX_VARIANTS_PER_GROUP = 40;

/**
 * Strips range-specific query parameters for 206 partial content deduplication.
 */
export function canonicalMediaUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete("range");
    u.searchParams.delete("bytestart");
    u.searchParams.delete("byteend");
    u.hash = "";
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function rankMediaGroups(groups: MediaGroup[]): MediaGroup[] {
  return [...groups].sort((a, b) => {
    // 1) Currently playing
    if (Boolean(a.isPlaying) !== Boolean(b.isPlaying)) {
      return a.isPlaying ? -1 : 1;
    }
    // 2) Longest duration
    const durA = a.duration ?? 0;
    const durB = b.duration ?? 0;
    if (durA !== durB) return durB - durA;

    // 3) Largest size among variants
    const sizeA = Math.max(0, ...a.variants.map((v) => v.size ?? 0));
    const sizeB = Math.max(0, ...b.variants.map((v) => v.size ?? 0));
    if (sizeA !== sizeB) return sizeB - sizeA;

    // 4) Most recently detected
    return b.detectedAt - a.detectedAt;
  });
}

export function sortVariantsBestFirst(variants: MediaVariant[]): MediaVariant[] {
  return [...variants].sort((a, b) => {
    if (a.hasVideo !== b.hasVideo) return a.hasVideo ? -1 : 1;
    const resA = (a.height ?? 0) * (a.width ?? 0) || (a.height ?? 0);
    const resB = (b.height ?? 0) * (b.width ?? 0) || (b.height ?? 0);
    if (resA !== resB) return resB - resA;
    const brA = a.bitrate ?? 0;
    const brB = b.bitrate ?? 0;
    if (brA !== brB) return brB - brA;
    return (b.size ?? 0) - (a.size ?? 0);
  });
}

/** H.264 first: it plays everywhere (QuickTime, phones, TVs); VP9/AV1 only when nothing else exists. */
function codecRank(codec: string | undefined): number {
  const c = (codec ?? "").toLowerCase();
  if (/^(avc|h264)/.test(c)) return 0;
  if (/^(vp0?9)/.test(c)) return 1;
  if (/^(av01|av1)/.test(c)) return 2;
  return 3;
}

function isHlsFormat(v: { protocol?: string; url: string }): boolean {
  return Boolean(v.protocol?.includes("m3u8") || /\.m3u8(\?|$)/i.test(v.url));
}

/** A curated quality list: one choice per resolution (and high frame rate), plus the audio to pair. */
export function curateExtractedFormats<T extends ExtractedVariantInput>(
  formats: T[]
): { videos: T[]; muxAudio?: T; audioOnly?: T } {
  const audios = formats.filter((f) => !f.hasVideo && f.hasAudio);
  // YouTube's "-drc" tracks are dynamic-range-compressed duplicates: only a fallback.
  const plain = audios.filter((a) => !/-drc$/i.test(a.id));
  const pool = (plain.length > 0 ? plain : audios).filter((a) => !isHlsFormat(a));
  const byBitrate = (a: T, b: T) => (b.bitrate ?? 0) - (a.bitrate ?? 0);
  const aac = pool.filter((a) => /^mp4a/i.test(a.audioCodec ?? "") || a.extension === "m4a").sort(byBitrate);
  const muxAudio = aac[0] ?? [...pool].sort(byBitrate)[0];

  const best = new Map<string, T>();
  const better = (a: T, b: T): boolean => {
    if (codecRank(a.videoCodec) !== codecRank(b.videoCodec)) return codecRank(a.videoCodec) < codecRank(b.videoCodec);
    if (a.hasAudio !== b.hasAudio) return a.hasAudio; // already has sound: no merging needed
    if (isHlsFormat(a) !== isHlsFormat(b)) return !isHlsFormat(a); // direct files download faster
    return (a.bitrate ?? 0) > (b.bitrate ?? 0);
  };
  for (const f of formats) {
    if (!f.hasVideo) continue;
    const key = `${f.height ?? 0}:${(f.fps ?? 0) >= 50 ? "hfr" : ""}`;
    const cur = best.get(key);
    if (!cur || better(f, cur)) best.set(key, f);
  }
  const videos = [...best.values()].sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.fps ?? 0) - (a.fps ?? 0)
  );
  return { videos, muxAudio, audioOnly: muxAudio };
}

function isStreaming(v: MediaVariant): boolean {
  return v.pipeline.resolver === "hls" || v.pipeline.resolver === "dash";
}

export interface DetectionResult {
  groupId: string;
  variantId: string;
  isNewVariant: boolean;
}

export interface ExtractedVariantInput {
  id: string;
  extension: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  size?: number;
  videoCodec?: string;
  audioCodec?: string;
  hasVideo: boolean;
  hasAudio: boolean;
  protocol?: string;
  url: string;
  headers?: Record<string, string>;
}

/** Same page, ignoring the #fragment (players and SPAs change it without loading new media). */
function samePage(a: string, b: string): boolean {
  return a.split("#")[0] === b.split("#")[0];
}

export class MediaRegistry {
  private byTab = new Map<number, MediaGroup[]>();
  /** `${tabId}|${manifest url}` of manifests already expanded into their variants. */
  private expanded = new Set<string>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  hydrate(data: Record<number, MediaGroup[]>): void {
    this.byTab.clear();
    for (const [k, groups] of Object.entries(data)) {
      const tabId = Number(k);
      if (Number.isFinite(tabId) && Array.isArray(groups)) {
        this.byTab.set(tabId, groups);
      }
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      const obj: Record<number, MediaGroup[]> = {};
      for (const [tabId, groups] of this.byTab.entries()) {
        obj[tabId] = groups;
      }
      saveSessionTabMedia(obj).catch(() => {});
    }, 250);
  }

  /** True once the tab has an HLS/DASH playlist (parsed or not). */
  tabHasStream(tabId: number): boolean {
    return (this.byTab.get(tabId) ?? []).some((g) => g.variants.some(isStreaming));
  }

  getTabGroups(tabId: number): MediaGroup[] {
    return rankMediaGroups(this.byTab.get(tabId) ?? []);
  }

  getAllGroups(): MediaGroup[] {
    const all: MediaGroup[] = [];
    for (const groups of this.byTab.values()) {
      all.push(...groups);
    }
    return rankMediaGroups(all);
  }

  findGroupAndVariant(
    groupId: string,
    variantId?: string
  ): { group: MediaGroup; variant?: MediaVariant } | null {
    for (const groups of this.byTab.values()) {
      const group = groups.find((g) => g.id === groupId);
      if (group) {
        const variant = variantId
          ? group.variants.find((v) => v.id === variantId)
          : group.variants[0];
        return { group, variant };
      }
    }
    return null;
  }

  /** Finds the group/variant that downloads `url` (e.g. the src of a right-clicked video). */
  findBySourceUrl(tabId: number, url: string): { group: MediaGroup; variant: MediaVariant } | null {
    const target = stripUrlQuery(url);
    for (const group of this.byTab.get(tabId) ?? []) {
      for (const variant of group.variants) {
        if (variant.sources.some((s) => s.url === url || stripUrlQuery(s.url) === target)) {
          return { group, variant };
        }
      }
    }
    return null;
  }

  private isKnownChild(groups: MediaGroup[], url: string): boolean {
    const stripped = stripUrlQuery(url);
    return groups.some((g) => g.childUrls?.includes(stripped));
  }

  addNetworkDetection(det: DetectedNetworkMedia, pageTitle = "Untitled Media"): DetectionResult | null {
    const groups = this.byTab.get(det.tabId) ?? [];
    const streaming = det.kind === "hls" || det.kind === "dash";
    const pageUrl = det.pageUrl ?? det.url;

    if (streaming && this.isKnownChild(groups, det.url)) return null;
    if (!streaming && !det.fromMediaElement && det.size !== undefined && det.size < SEGMENT_LIKE_MAX_BYTES) {
      const tabStreams = groups.some((g) => g.variants.some(isStreaming));
      if (tabStreams) return null;
    }

    const canonUrl = canonicalMediaUrl(det.url);
    const variantId = `v_${simpleHash(canonUrl)}`;
    const groupKey = streaming
      ? `${det.tabId}:stream:${stripUrlQuery(det.url)}`
      : `${det.tabId}:page:${pageUrl}`;
    const groupId = `g_${simpleHash(groupKey)}`;

    let group = groups.find((g) => g.id === groupId);
    if (!group) {
      if (groups.length >= MAX_GROUPS_PER_TAB) return null;
      group = {
        id: groupId,
        tabId: det.tabId,
        pageUrl,
        pageTitle,
        title: pageTitle || "Untitled Media",
        variants: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now()
      };
      groups.push(group);
    }

    const sourceSpec: MediaSourceSpec = {
      url: det.url,
      contentType: det.contentType,
      size: det.size,
      isRange: det.isRange,
      cookieStoreId: det.cookieStoreId,
      incognito: det.incognito,
      requestHeaders: det.requestHeaders
    };

    let isNewVariant = false;
    if (streaming && this.expanded.has(`${det.tabId}|${stripUrlQuery(det.url)}`)) {
      // A player re-fetching a manifest already expanded into its variants: refresh their
      // replay headers instead of re-adding the unparsed placeholder.
      if (Object.keys(det.requestHeaders).length > 0) {
        for (const v of group.variants) {
          const src = v.sources[0];
          if (src) v.sources = [{ ...src, requestHeaders: det.requestHeaders }, ...v.sources.slice(1)];
        }
      }
      return { groupId, variantId, isNewVariant: false };
    }
    const existingVariant = group.variants.find((v) => v.id === variantId);
    if (existingVariant) {
      const prev = existingVariant.sources[0];
      // A page-reported URL carries no headers: keep the ones the network sniffer captured.
      if (prev && Object.keys(sourceSpec.requestHeaders ?? {}).length === 0) {
        sourceSpec.requestHeaders = prev.requestHeaders;
      }
      existingVariant.sources = [{ ...prev, ...sourceSpec, size: sourceSpec.size ?? prev?.size }];
      if (det.size && (!existingVariant.size || det.size > existingVariant.size)) {
        existingVariant.size = det.size;
      }
      if (det.fromMediaElement) existingVariant.playedByElement = true;
    } else if (group.variants.length < MAX_VARIANTS_PER_GROUP) {
      const pipeline: PipelineSpec = {
        resolver: det.kind,
        selection: { video: { variantId } },
        mode: det.hasVideo ? "full" : "audio_only",
        container: det.kind === "direct" ? "keep" : "mp4",
        backend: "auto"
      };
      group.variants.push({
        id: variantId,
        extension: det.extension,
        size: det.size,
        hasVideo: det.hasVideo,
        hasAudio: det.hasAudio,
        ...(det.fromMediaElement ? { playedByElement: true } : {}),
        pipeline,
        sources: [sourceSpec]
      });
      isNewVariant = true;
    } else {
      return null;
    }

    group.variants = sortVariantsBestFirst(group.variants);
    if (streaming) this.pruneSegmentLike(groups);
    this.byTab.set(det.tabId, groups);
    this.schedulePersist();
    return { groupId, variantId, isNewVariant };
  }

  /** Once a tab streams HLS/DASH, small progressive hits are almost always its segments. */
  private pruneSegmentLike(groups: MediaGroup[]): void {
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i]!;
      if (g.variants.some(isStreaming) || g.isPinned) continue;
      g.variants = g.variants.filter(
        (v) => v.playedByElement || v.size === undefined || v.size >= SEGMENT_LIKE_MAX_BYTES
      );
      if (g.variants.length === 0) groups.splice(i, 1);
    }
  }

  /** Expands a parsed manifest into real quality variants and drops its child playlists. */
  applyManifestProbe(tabId: number, manifestUrl: string, probe: ManifestProbe): boolean {
    const groups = this.byTab.get(tabId);
    if (!groups) return false;
    const group = groups.find((g) => g.variants.some((v) => v.sources[0]?.url === manifestUrl));
    if (!group) return false;
    const original = group.variants.find((v) => v.sources[0]?.url === manifestUrl)!;
    const baseSource = original.sources[0]!;

    if (probe.isProtected) group.protected = true;
    if (probe.isLive) group.isLive = true;
    if (probe.durationS && !group.duration) group.duration = probe.durationS;

    if (probe.childUrls.length > 0) {
      const children = new Set([...(group.childUrls ?? []), ...probe.childUrls]);
      group.childUrls = [...children];
      // Child playlists that were detected before this manifest was parsed.
      for (let i = groups.length - 1; i >= 0; i--) {
        const g = groups[i]!;
        if (g === group) continue;
        g.variants = g.variants.filter((v) => !children.has(stripUrlQuery(v.sources[0]?.url ?? "")));
        if (g.variants.length === 0 && !g.isPinned) groups.splice(i, 1);
      }
    }

    if (probe.audioTracks.length > 0) {
      const known = new Map(group.audioTracks.map((a) => [a.id, a]));
      for (const a of probe.audioTracks) known.set(a.id, a);
      group.audioTracks = [...known.values()];
    }

    if (probe.isMaster && probe.variants.length > 0) {
      const duration = group.duration;
      const expanded: MediaVariant[] = probe.variants.map((pv) => {
        const id = `v_${simpleHash(pv.representationId ? `${pv.url}#${pv.representationId}` : canonicalMediaUrl(pv.url))}`;
        const audioTrack = pv.audioTrackId ? group.audioTracks.find((a) => a.id === pv.audioTrackId) : undefined;
        return {
          id,
          extension: pv.extension,
          width: pv.width,
          height: pv.height,
          bitrate: pv.bandwidth,
          size: pv.bandwidth && duration ? Math.round((pv.bandwidth / 8) * duration) : undefined,
          videoCodec: pv.videoCodec,
          audioCodec: pv.audioCodec,
          hasVideo: pv.hasVideo,
          hasAudio: pv.hasAudio,
          pipeline: {
            resolver: probe.kind,
            selection: {
              video: { variantId: id },
              audio: audioTrack ? { id: audioTrack.id, url: audioTrack.url, lang: audioTrack.lang } : undefined
            },
            mode: pv.hasVideo ? "full" : "audio_only",
            container: pv.hasVideo ? "mp4" : "m4a",
            backend: "auto"
          },
          sources: [{ ...baseSource, url: pv.url, size: undefined, representationId: pv.representationId }]
        };
      });
      const others = group.variants.filter((v) => v !== original && !expanded.some((e) => e.id === v.id));
      this.expanded.add(`${tabId}|${stripUrlQuery(manifestUrl)}`);
      group.variants = sortVariantsBestFirst([...expanded, ...others]).slice(0, MAX_VARIANTS_PER_GROUP);
    }

    this.schedulePersist();
    return true;
  }

  addExtractedGroup(
    tabId: number,
    pageUrl: string,
    rawTitle: string,
    rawDuration: number | undefined,
    rawThumbnailUrl: string | undefined,
    rawVariants: ExtractedVariantInput[]
  ): MediaGroup[] {
    // SideKick's output is untrusted data too (SPEC 11.5).
    const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);
    const title = sanitizeString(rawTitle, 300) ?? "Extracted media";
    const duration = num(rawDuration);
    const thumbnailUrl = isHttpOrHttpsUrl(rawThumbnailUrl) ? rawThumbnailUrl : undefined;
    const cleanVariants = (Array.isArray(rawVariants) ? rawVariants : [])
      .filter((v) => v && isHttpOrHttpsUrl(v.url))
      .slice(0, 200)
      .map((v) => ({
        ...v,
        extension: (sanitizeString(v.extension, 8) ?? "mp4").replace(/[^a-z0-9]/gi, "") || "mp4",
        width: num(v.width),
        height: num(v.height),
        fps: num(v.fps),
        bitrate: num(v.bitrate),
        size: num(v.size),
        videoCodec: sanitizeString(v.videoCodec, 64),
        audioCodec: sanitizeString(v.audioCodec, 64),
        hasVideo: Boolean(v.hasVideo),
        hasAudio: Boolean(v.hasAudio),
        headers: sanitizeHeaders(v.headers)
      }));

    const groups = this.byTab.get(tabId) ?? [];
    const groupId = `g_${simpleHash(`${tabId}:ytdlp:${pageUrl}`)}`;

    const { videos, muxAudio, audioOnly } = curateExtractedFormats(cleanVariants);
    // yt-dlp format ids go back to the sidekick on the command line: allow plain ids only.
    const formatId = (v: { id: string } | undefined) =>
      v && /^[A-Za-z0-9_.-]{1,64}$/.test(v.id) ? v.id : undefined;
    const ytdlpPipeline = (...ids: (string | undefined)[]) =>
      ids.every(Boolean) && isHttpOrHttpsUrl(pageUrl) ? { pageUrl, format: ids.join("+") } : undefined;
    const audioTrack = (a: (typeof cleanVariants)[number]): AudioTrack => ({
      id: `a_${simpleHash(a.url)}`,
      codec: a.audioCodec,
      label: `${a.extension.toUpperCase()} ${a.bitrate ? `${Math.round(a.bitrate / 1000)} kbps` : ""}`.trim(),
      url: a.url
    });
    const mux = muxAudio ? audioTrack(muxAudio) : undefined;
    const audioTracks: AudioTrack[] = mux ? [mux] : [];

    const variants: MediaVariant[] = videos.map((v) => {
      const isHls = isHlsFormat(v);
      const needsAudioMux = !v.hasAudio && Boolean(mux);
      const audioSize = needsAudioMux ? (muxAudio?.size ?? 0) : 0;
      const estSize =
        v.size && v.size > 0
          ? v.size + audioSize
          : v.bitrate && duration
            ? Math.round((v.bitrate / 8) * duration) + audioSize
            : undefined;
      const id = `v_${simpleHash(v.url)}`;
      return {
        id,
        extension: needsAudioMux || isHls ? "mp4" : v.extension,
        size: estSize,
        width: v.width,
        height: v.height,
        fps: v.fps,
        bitrate: v.bitrate,
        videoCodec: v.videoCodec,
        audioCodec: v.audioCodec ?? (needsAudioMux ? mux?.codec : undefined),
        hasVideo: true,
        hasAudio: v.hasAudio || needsAudioMux,
        pipeline: {
          resolver: isHls ? "hls" : "direct",
          selection: {
            video: { variantId: id },
            audio: needsAudioMux && mux ? { id: mux.id, url: mux.url } : undefined
          },
          mode: "full",
          container: needsAudioMux || isHls ? "mp4" : "keep",
          // yt-dlp itself downloads what it found (it knows each site's throttling and
          // signature rules); the in-browser path stays the fallback for plain files.
          backend: needsAudioMux || isHls ? "sidekick" : "auto",
          ytdlp: needsAudioMux ? ytdlpPipeline(formatId(v), formatId(muxAudio)) : ytdlpPipeline(formatId(v))
        },
        sources: [{ url: v.url, size: estSize, requestHeaders: v.headers }]
      } satisfies MediaVariant;
    });

    // Audio only (podcasts, music).
    if (audioOnly) {
      const id = `v_${simpleHash(audioOnly.url)}`;
      variants.push({
        id,
        extension: audioOnly.extension,
        size: audioOnly.size,
        bitrate: audioOnly.bitrate,
        audioCodec: audioOnly.audioCodec,
        hasVideo: false,
        hasAudio: true,
        pipeline: {
          resolver: "direct",
          selection: { video: { variantId: id } },
          mode: "audio_only",
          container: "keep",
          backend: "auto",
          ytdlp: ytdlpPipeline(formatId(audioOnly))
        },
        sources: [{ url: audioOnly.url, size: audioOnly.size, requestHeaders: audioOnly.headers }]
      });
    }

    const group: MediaGroup = {
      id: groupId,
      tabId,
      pageUrl,
      pageTitle: title,
      thumbnailUrl,
      title,
      duration,
      variants: sortVariantsBestFirst(variants).slice(0, MAX_VARIANTS_PER_GROUP),
      audioTracks,
      subtitles: [],
      detectedAt: Date.now(),
      isPlaying: true
    };

    const existingIdx = groups.findIndex((g) => g.id === groupId);
    if (existingIdx >= 0) {
      groups[existingIdx] = group;
    } else {
      groups.push(group);
    }
    this.byTab.set(tabId, groups);
    this.schedulePersist();
    return this.getTabGroups(tabId);
  }

  updatePageMetadata(
    tabId: number,
    pageUrl: string,
    meta: {
      title?: string;
      thumbnailUrl?: string;
      duration?: number;
      isPlaying?: boolean;
      protected?: boolean;
    }
  ): MediaGroup[] {
    const groups = this.byTab.get(tabId) ?? [];
    // Only media found on this page: a tab keeps groups from earlier pages (e.g. YouTube switching
    // videos in place), and those must keep their own title, thumbnail and playing state.
    for (const g of groups.filter((g) => samePage(g.pageUrl, pageUrl))) {
      if (meta.title && (!g.title || g.title === "Untitled Media" || g.title === g.pageTitle)) {
        g.title = meta.title;
        g.pageTitle = meta.title;
      }
      if (meta.thumbnailUrl && !g.thumbnailUrl) g.thumbnailUrl = meta.thumbnailUrl;
      if (meta.duration && !g.duration && !g.isLive) g.duration = meta.duration;
      if (meta.isPlaying !== undefined) g.isPlaying = meta.isPlaying;
      if (meta.protected) g.protected = true;
    }

    // If DRM was observed before any network hit, create a placeholder protected group
    if (meta.protected && groups.length === 0) {
      groups.push({
        id: `g_${simpleHash(`${tabId}:${pageUrl}`)}`,
        tabId,
        pageUrl,
        pageTitle: meta.title ?? pageUrl,
        title: meta.title ?? "Protected Media",
        thumbnailUrl: meta.thumbnailUrl,
        duration: meta.duration,
        protected: true,
        variants: [],
        audioTracks: [],
        subtitles: [],
        detectedAt: Date.now()
      });
    }

    if (groups.length > 0) this.byTab.set(tabId, groups);
    this.schedulePersist();
    return this.getTabGroups(tabId);
  }

  setPinned(groupId: string, pinned: boolean): boolean {
    for (const groups of this.byTab.values()) {
      const found = groups.find((g) => g.id === groupId);
      if (found) {
        found.isPinned = pinned;
        this.schedulePersist();
        return true;
      }
    }
    return false;
  }

  clearTab(tabId: number): void {
    for (const key of [...this.expanded]) if (key.startsWith(`${tabId}|`)) this.expanded.delete(key);
    const existing = this.byTab.get(tabId);
    if (!existing) return;
    const pinned = existing.filter((g) => g.isPinned);
    if (pinned.length > 0) {
      this.byTab.set(tabId, pinned);
    } else {
      this.byTab.delete(tabId);
    }
    this.schedulePersist();
  }
}

function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = k.toLowerCase();
    if ((name === "referer" || name === "origin" || name === "user-agent") && typeof v === "string" && !/[\r\n]/.test(v)) {
      out[k] = v.slice(0, 1024);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
