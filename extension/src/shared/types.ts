export const PROTOCOL_VERSION = 1;

export type ErrorCode =
  | "network"
  | "http_404"
  | "source_expired"
  | "protected"
  | "disk_space"
  | "unsupported"
  | "sidekick_unavailable"
  | "invalid_request"
  | "unknown";

export type ProgressState =
  | { status: "queued" }
  | { status: "resolving" }
  | {
      status: "downloading";
      percent: number | null;
      fetchedBytes: number;
      outputDurationS: number;
      speedBps: number;
      etaS: number | null;
    }
  | { status: "retrying"; attempt: number; inS: number }
  | { status: "paused" }
  | { status: "muxing" }
  | { status: "saving" };

export type EndingReason =
  | { kind: "ok" }
  | { kind: "user_abort" }
  | { kind: "http_error"; status: number }
  | { kind: "incomplete"; percent: number }
  | { kind: "protected" }
  | { kind: "failed"; code: ErrorCode; message: string };

export type ResolverKind = "direct" | "hls" | "dash" | "sidekick_ytdlp";
export type DownloadMode = "full" | "audio_only" | "video_only" | "preview" | "clip";
export type ContainerFormat = "mp4" | "mkv" | "webm" | "mp3" | "m4a" | "ts" | "keep";
export type BackendPreference = "auto" | "wasm" | "sidekick";

export interface VariantRef {
  variantId: string;
}

export interface TrackRef {
  id: string;
  url?: string;
  lang?: string;
  label?: string;
}

export interface PipelineSpec {
  resolver: ResolverKind;
  selection: {
    video?: VariantRef;
    audio?: TrackRef;
    subtitles?: TrackRef[];
  };
  mode: DownloadMode;
  container: ContainerFormat;
  backend: BackendPreference;
  previewSeconds?: number;
  clipStartS?: number;
  clipEndS?: number;
  /** Set for media found by yt-dlp: the sidekick lets yt-dlp fetch and merge these format ids. */
  ytdlp?: { pageUrl: string; format: string };
}

export interface MediaSourceSpec {
  url: string;
  contentType?: string;
  size?: number;
  isRange?: boolean;
  carryGetParams?: boolean;
  cookieStoreId?: string;
  incognito?: boolean;
  /** Only non-secret replay headers (Referer/Origin/User-Agent). Never cookies or auth. */
  requestHeaders?: Record<string, string>;
  /** DASH: which Representation of the manifest this variant selects. */
  representationId?: string;
}

export interface AudioTrack {
  id: string;
  lang?: string;
  label?: string;
  codec?: string;
  url?: string;
}

export interface SubtitleTrack {
  id: string;
  lang?: string;
  label?: string;
  format: "vtt" | "ttml" | "srt";
  url: string;
}

export interface MediaVariant {
  id: string;
  extension: string;
  size?: number;
  width?: number;
  height?: number;
  bitrate?: number;
  /** Frames per second, when known (shown as e.g. "1080p60"). */
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Loaded by a <video>/<audio> element itself: a real file, never an MSE segment. */
  playedByElement?: boolean;
  pipeline: PipelineSpec;
  sources: MediaSourceSpec[];
}

export interface MediaGroup {
  id: string;
  tabId: number;
  pageUrl: string;
  pageTitle: string;
  thumbnailUrl?: string;
  title: string;
  duration?: number;
  protected?: boolean;
  isLive?: boolean;
  isPlaying?: boolean;
  variants: MediaVariant[];
  audioTracks: AudioTrack[];
  subtitles: SubtitleTrack[];
  detectedAt: number;
  isPinned?: boolean;
  /** Child playlist URLs (query-stripped) referenced by this group's manifest; used for dedup. */
  childUrls?: string[];
}

export interface DownloadJobSpec {
  downloadId: string;
  groupId: string;
  variantId: string;
  tabId: number;
  pageUrl: string;
  title: string;
  filename: string;
  saveAs: boolean;
  cookieStoreId?: string;
  incognito?: boolean;
  pipeline: PipelineSpec;
  sources: MediaSourceSpec[];
  audioTrack?: AudioTrack;
  subtitles?: SubtitleTrack[];
  headers?: Record<string, string>;
  segmentConcurrency?: number;
  durationS?: number;
}

export interface PersistedJob {
  downloadId: string;
  groupId: string;
  variantId: string;
  tabId: number;
  pageUrl: string;
  title: string;
  filename: string;
  saveAs: boolean;
  pipeline: PipelineSpec;
  sourceUrls: string[];
  progress: ProgressState;
  ending?: EndingReason;
  completedSegments?: number[];
  bytesWritten?: number;
  browserDownloadId?: number;
  outputPath?: string;
  transport?: "runner" | "browser" | "sidekick";
  incognito?: boolean;
  hasPartial?: boolean;
  dnrRuleId?: number;
  durationS?: number;
  createdAt: number;
  updatedAt: number;
}

export interface UserSettings {
  theme: "system" | "light" | "dark";
  defaultContainer: ContainerFormat;
  backend: BackendPreference;
  minSizeBytes: number;
  maxConcurrentDownloads: number;
  segmentConcurrency: number;
  bandwidthCapBps: number | null;
  smartNamingEnabled: boolean;
  saveAsPrompt: boolean;
  recordPrivateMedia: boolean;
  maxHistoryEntries: number;
  sidekickEnabled: boolean;
  /** What the main button and the keyboard shortcut do (see shared/actions.ts). */
  defaultAction: "download" | "save_as" | "audio" | "copy_url";
  /** Per-site overrides of defaultAction, keyed by host without "www.". */
  defaultActionByHost: Record<string, "download" | "save_as" | "audio" | "copy_url">;
  /** Quality offered first: the best at or below this height. */
  preferredQuality: "highest" | 2160 | 1440 | 1080 | 720 | 480 | 360;
}

export interface SmartNamingRule {
  id: string;
  name: string;
  enabled: boolean;
  pattern: string;
  isRegex: boolean;
  template: string;
  replacePattern?: string;
  replaceWith?: string;
}

export interface DownloadHistoryEntry {
  id: string;
  title: string;
  pageUrl: string;
  domain: string;
  filename: string;
  status: "ok" | "incomplete" | "failed" | "user_abort";
  bytesWritten: number;
  createdAt: number;
  finishedAt: number;
  pipeline: PipelineSpec;
  sourceUrl: string;
}

export interface SidekickInfo {
  protocol: number;
  minAddonProtocol: number;
  name: string;
  version: string;
  /** Present once ffmpeg is usable (the user's own, or one Sidekick downloaded). */
  ffmpeg?: { version: string; path: string; managed?: boolean };
  /** "installing" while Sidekick downloads ffmpeg; "failed: …" if that did not work. */
  ffmpegSetup?: string;
  /** yt-dlp is always usable: Sidekick downloads its own copy on first use when none exists. */
  ytdlp?: { installed?: boolean; managed?: boolean; version?: string };
  target?: { os: string; arch: string };
}

// --- Message Envelopes ---

export interface InjectedMediaPayload {
  kind: "media_url" | "mse_event" | "drm_detected" | "page_metadata" | "mse_capture";
  url?: string;
  /** mse_capture: the recording's id, its bytes so far (0 = gone), its SourceBuffer types ("|"-joined). */
  captureId?: string;
  size?: number;
  tracks?: string;
  truncated?: boolean;
  contentType?: string;
  title?: string;
  thumbnailUrl?: string;
  duration?: number;
  width?: number;
  height?: number;
  isPlaying?: boolean;
  opaqueMseOnly?: boolean;
}

export interface FromInjectedToService {
  v: typeof PROTOCOL_VERSION;
  channel: "injected_to_service";
  payload: InjectedMediaPayload;
}

export interface FromServiceToInjected {
  v: typeof PROTOCOL_VERSION;
  channel: "service_to_injected";
  type: "probe_refresh" | "mse_save";
  targetUrl?: string;
  captureId?: string;
  filenameBase?: string;
}

/** A player stream recorded in the page from its MediaSource buffers (blob: players). */
export interface StreamCapture {
  key: string;
  tabId: number;
  frameId: number;
  captureId: string;
  title: string;
  bytes: number;
  /** SourceBuffer MIME types, e.g. "video/mp4; codecs=..." */
  tracks: string[];
  duration?: number;
  truncated: boolean;
  updatedAt: number;
}

export type FromContentToService =
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "get_tab_media"; tabId?: number; allTabs?: boolean }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "get_jobs" }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "start_download"; groupId: string; variantId: string; mode?: DownloadMode; container?: ContainerFormat; audioTrackId?: string; subtitleIds?: string[]; clipStartS?: number; clipEndS?: number; previewSeconds?: number; filename?: string; saveAs?: boolean }
  /** The file name a download would get (folder/name.ext), so the panel can show and edit it. */
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "preview_filename"; groupId: string; variantId: string; mode?: DownloadMode; container?: ContainerFormat }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "run_default_action"; groupId: string; variantId?: string }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "pause_download" | "resume_download" | "abort_download" | "retry_download" | "save_partial" | "discard_partial" | "show_in_folder" | "remove_job"; downloadId: string }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "clear_finished_jobs" }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "pin_group"; groupId: string; pinned: boolean }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "blacklist_add"; pattern: string }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "get_sidekick_status"; force?: boolean }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "extract_with_sidekick"; pageUrl?: string; tabId?: number }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "get_diagnostics" }
  | { v: typeof PROTOCOL_VERSION; channel: "content_to_service"; type: "save_stream_capture"; key: string; filename?: string };

export type FromServiceToContent =
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_content"; type: "media_updated"; tabId: number; groups: MediaGroup[] }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_content"; type: "download_progress"; downloadId: string; progress: ProgressState }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_content"; type: "download_finished"; downloadId: string; ending: EndingReason; partial?: { internalFilename: string; internalBlobUrl: string } }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_content"; type: "sidekick_status"; connected: boolean; info?: SidekickInfo; error?: string };

export type FromServiceToRunner =
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_runner"; type: "start_download"; downloadId: string; job: DownloadJobSpec }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_runner"; type: "pause_download" | "resume_download" | "abort_download" | "discard_partial"; downloadId: string }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_runner"; type: "save_partial"; downloadId: string; filename: string; saveAs: boolean }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_runner"; type: "cleanup_opfs"; keepDownloadIds: string[] }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_runner"; type: "source_refreshed"; downloadId: string; newUrl?: string }
  | { v: typeof PROTOCOL_VERSION; channel: "service_to_runner"; type: "hosts_added"; downloadId: string; requestId: number };

export type FromRunnerToService =
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "runner_hello"; activeDownloadIds: string[] }
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "runner_idle" }
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "heartbeat" }
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "download_progress"; downloadId: string; progress: ProgressState; completedSegments?: number[]; bytesWritten?: number }
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "download_result"; downloadId: string; ending: EndingReason; bytesWritten?: number; browserDownloadId?: number; partial?: { internal_filename: string; internal_bloburl: string }; internal_filename?: string; internal_bloburl?: string }
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "request_source_refresh"; downloadId: string; tabId: number; url: string }
  /** Hosts the download is about to fetch from; the service adds them to its header-replay rule, then answers hosts_added. */
  | { v: typeof PROTOCOL_VERSION; channel: "runner_to_service"; type: "add_hosts"; downloadId: string; requestId: number; hosts: string[] };
