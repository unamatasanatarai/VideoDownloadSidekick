(() => {
  const HANDSHAKE_EVENT = "vds:handshake:v1";
  const HELLO_EVENT = "vds:hello:v1";
  const MSG_SOURCE = "vds_main_untrusted";
  const MEDIA_PATH_RE = /\.(mp4|m4v|webm|mkv|mov|m4a|mp3|aac|ogg|opus|flac|wav|m3u8|mpd)$/i;
  let sessionNonce: string | null = null;
  const backlog: Array<Record<string, unknown>> = [];
  const seenUrls = new Set<string>();

  const onHandshake = (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail;
    if (sessionNonce || typeof detail !== "string" || !/^[0-9a-f]{32}$/.test(detail)) return;
    sessionNonce = detail;
    window.removeEventListener(HANDSHAKE_EVENT, onHandshake);
    for (const payload of backlog.splice(0)) postToBridge(payload);
  };
  window.addEventListener(HANDSHAKE_EVENT, onHandshake);
  // The isolated bridge may already have run: ask it for the nonce.
  window.dispatchEvent(new CustomEvent(HELLO_EVENT));

  function postToBridge(payload: Record<string, unknown>): void {
    if (!sessionNonce) {
      if (backlog.length < 50) backlog.push(payload);
      return;
    }
    window.postMessage({ source: MSG_SOURCE, nonce: sessionNonce, payload }, window.location.origin === "null" ? "*" : window.location.origin);
  }

  function looksLikeMediaUrl(url: string, contentType?: string | null): boolean {
    const ct = (contentType ?? "").toLowerCase();
    if (ct.includes("mpegurl") || ct.includes("dash+xml")) return true;
    if ((ct.startsWith("video/") || ct.startsWith("audio/")) && !ct.includes("mp2t") && !ct.includes("iso.segment")) {
      return true;
    }
    try {
      const u = new URL(url, location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      return MEDIA_PATH_RE.test(u.pathname);
    } catch {
      return false;
    }
  }

  // Playlists served under unrecognizable URLs / generic types are recognized by their first bytes.
  const MAX_SNIFF_BYTES = 2 * 1024 * 1024;
  function isAmbiguousType(contentType: string | null): boolean {
    const ct = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
    if (ct === "" || ct === "application/octet-stream" || ct === "binary/octet-stream") return true;
    if (ct === "application/xml" || ct === "text/xml") return true;
    return ct.startsWith("text/") && !/^text\/(html|css|javascript|ecmascript|csv|vtt|markdown)$/.test(ct);
  }

  function playlistTypeOf(head: string): string | null {
    const t = head.replace(/^\uFEFF/, "").trimStart();
    if (t.startsWith("#EXTM3U")) return "application/vnd.apple.mpegurl";
    if (/<MPD\b/i.test(t.slice(0, 2048))) return "application/dash+xml";
    return null;
  }

  function sniffFetchResponse(resp: Response, url: string): void {
    const len = Number(resp.headers.get("content-length") ?? "0");
    if (len > MAX_SNIFF_BYTES || !resp.body || !isAmbiguousType(resp.headers.get("content-type"))) return;
    // Read the first chunk of a copy, then let it go: the page's own response is untouched.
    const reader = resp.clone().body!.getReader();
    reader.read().then(
      ({ value }) => {
        void reader.cancel().catch(() => {});
        if (!value) return;
        const type = playlistTypeOf(new TextDecoder().decode(value.subarray(0, 2048)));
        if (type) emitMediaUrl(url, type);
      },
      () => {}
    );
  }

  function sniffXhr(xhr: XMLHttpRequest, url: string): void {
    if (!isAmbiguousType(xhr.getResponseHeader("content-type"))) return;
    let head = "";
    if (xhr.responseType === "" || xhr.responseType === "text") head = xhr.responseText.slice(0, 2048);
    else if (xhr.responseType === "arraybuffer" && xhr.response instanceof ArrayBuffer) {
      head = new TextDecoder().decode(new Uint8Array(xhr.response, 0, Math.min(2048, xhr.response.byteLength)));
    }
    const type = head ? playlistTypeOf(head) : null;
    if (type) emitMediaUrl(url, type);
  }

  function emitMediaUrl(rawUrl: string, contentType?: string | null): void {
    try {
      const abs = new URL(rawUrl, location.href).toString();
      if (!abs.startsWith("http://") && !abs.startsWith("https://")) return;
      if (seenUrls.has(abs)) return;
      if (seenUrls.size > 500) seenUrls.clear();
      seenUrls.add(abs);
      postToBridge({ kind: "media_url", url: abs, contentType: contentType ?? undefined });
    } catch {
      // Ignore malformed URLs
    }
  }

  // Hook fetch (observes only; the original request and response are untouched).
  const origFetch = window.fetch;
  window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
    const promise = origFetch.apply(window, args);
    promise.then(
      (resp) => {
        try {
          const req = args[0];
          const url = resp.url || (typeof req === "string" ? req : req instanceof Request ? req.url : String(req));
          const ct = resp.headers.get("content-type");
          if (looksLikeMediaUrl(url, ct)) emitMediaUrl(url, ct);
          else if (resp.ok) sniffFetchResponse(resp, url);
        } catch {
          // Ignore header read errors
        }
      },
      () => {}
    );
    return promise;
  };

  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const xhrUrls = new WeakMap<XMLHttpRequest, string>();

  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
    xhrUrls.set(this, String(args[1]));
    return (origOpen as (...a: unknown[]) => void).apply(this, args);
  };

  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: unknown[]) {
    this.addEventListener(
      "load",
      () => {
        try {
          const url = this.responseURL || xhrUrls.get(this) || "";
          const ct = this.getResponseHeader("content-type");
          if (looksLikeMediaUrl(url, ct)) emitMediaUrl(url, ct);
          else if (this.status >= 200 && this.status < 300) sniffXhr(this, url);
        } catch {
          // ignore
        }
      },
      { once: true }
    );
    return (origSend as (...a: unknown[]) => void).apply(this, args);
  };

  // --- MSE recorder ------------------------------------------------------------------------
  // Players that feed a MediaSource (blob: src) never fetch a whole file: what they append to
  // their SourceBuffers is the media itself. Keep a copy of every append so it can be saved.
  // Encrypted (DRM) playback is never recorded: the bytes would be unplayable.
  const MSE_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
  const MSE_MAX_RECORDINGS = 4;
  const MSE_REPORT_MS = 2000;
  const SAVE_EVENT = "vds:mse-save:v1";

  interface RecTrack {
    mime: string;
    chunks: Uint8Array[];
    bytes: number;
  }
  interface Recording {
    id: string;
    tracks: RecTrack[];
    truncated: boolean;
    reportedBytes: number;
    media?: HTMLMediaElement;
  }
  const recordings: Recording[] = [];
  const recordingOf = new WeakMap<MediaSource, Recording>();
  const trackOf = new WeakMap<SourceBuffer, { rec: Recording; track: RecTrack }>();
  let recordedTotal = 0;
  let drmActive = false;
  let reportTimer: ReturnType<typeof setTimeout> | undefined;

  function randomId(): string {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }

  function recBytes(rec: Recording): number {
    return rec.tracks.reduce((n, t) => n + t.bytes, 0);
  }

  function dropRecording(rec: Recording): void {
    const i = recordings.indexOf(rec);
    if (i >= 0) recordings.splice(i, 1);
    recordedTotal -= recBytes(rec);
    for (const t of rec.tracks) {
      t.chunks = [];
      t.bytes = 0;
    }
    postToBridge({ kind: "mse_capture", captureId: rec.id, size: 0 });
  }

  function reportSoon(): void {
    if (reportTimer) return;
    reportTimer = setTimeout(() => {
      reportTimer = undefined;
      for (const rec of recordings) {
        const bytes = recBytes(rec);
        if (bytes === rec.reportedBytes) continue;
        rec.reportedBytes = bytes;
        const media = rec.media;
        postToBridge({
          kind: "mse_capture",
          captureId: rec.id,
          size: bytes,
          tracks: rec.tracks.filter((t) => t.bytes > 0).map((t) => t.mime).join("|"),
          truncated: rec.truncated,
          duration: media && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : undefined
        });
      }
    }, MSE_REPORT_MS);
  }

  function copyBytes(data: BufferSource): Uint8Array | null {
    try {
      if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
      if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
      }
    } catch {
      // detached or unreadable buffer
    }
    return null;
  }

  if (typeof MediaSource !== "undefined" && typeof SourceBuffer !== "undefined") {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (this: MediaSource, type: string) {
      const sb = origAddSourceBuffer.call(this, type);
      try {
        let rec = recordingOf.get(this);
        if (!rec) {
          rec = { id: randomId(), tracks: [], truncated: false, reportedBytes: 0 };
          recordingOf.set(this, rec);
          recordings.push(rec);
          while (recordings.length > MSE_MAX_RECORDINGS) dropRecording(recordings[0]!);
        }
        const track: RecTrack = { mime: String(type).slice(0, 120), chunks: [], bytes: 0 };
        rec.tracks.push(track);
        trackOf.set(sb, { rec, track });
      } catch {
        // never break the player
      }
      return sb;
    };

    const origAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (this: SourceBuffer, data: BufferSource) {
      try {
        const entry = trackOf.get(this);
        if (entry && !drmActive && !entry.rec.truncated) {
          const copy = copyBytes(data);
          if (copy && copy.byteLength > 0) {
            if (recordedTotal + copy.byteLength > MSE_MAX_TOTAL_BYTES) {
              entry.rec.truncated = true;
            } else {
              entry.track.chunks.push(copy);
              entry.track.bytes += copy.byteLength;
              recordedTotal += copy.byteLength;
            }
            reportSoon();
          }
        }
      } catch {
        // never break the player
      }
      return origAppendBuffer.call(this, data);
    };

    // Remember which element plays each MediaSource, for its duration.
    const origCreateObjectURL = URL.createObjectURL;
    const mediaSourceByUrl = new Map<string, MediaSource>();
    URL.createObjectURL = function (obj: Blob | MediaSource): string {
      const url = origCreateObjectURL.call(URL, obj);
      try {
        if (obj instanceof MediaSource) {
          if (mediaSourceByUrl.size > 50) mediaSourceByUrl.clear();
          mediaSourceByUrl.set(url, obj);
        }
      } catch {
        // ignore
      }
      return url;
    };
    document.addEventListener(
      "loadedmetadata",
      (ev) => {
        const el = ev.target;
        if (!(el instanceof HTMLMediaElement)) return;
        const ms = mediaSourceByUrl.get(el.currentSrc || el.src);
        const rec = ms ? recordingOf.get(ms) : undefined;
        if (rec) {
          rec.media = el;
          rec.reportedBytes = -1; // report again with the duration
          reportSoon();
        }
      },
      true
    );
  }

  function extFor(mime: string, audioOnly: boolean): string {
    const m = mime.toLowerCase();
    if (m.includes("webm")) return audioOnly ? "weba" : "webm";
    if (m.includes("mp2t")) return "ts";
    if (m.startsWith("audio/mpeg")) return "mp3";
    if (m.startsWith("audio/aac")) return "aac";
    return audioOnly ? "m4a" : "mp4";
  }

  function saveRecording(id: string, baseName: string): void {
    const rec = recordings.find((r) => r.id === id);
    if (!rec) return;
    const tracks = rec.tracks.filter((t) => t.bytes > 0);
    for (const t of tracks) {
      const audioOnly = t.mime.toLowerCase().startsWith("audio/");
      const suffix = tracks.length > 1 ? (audioOnly ? " (audio)" : " (video)") : "";
      const blob = new Blob(t.chunks as BlobPart[], { type: t.mime.split(";")[0]!.trim() || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${baseName}${suffix}.${extFor(t.mime, audioOnly)}`;
      a.style.display = "none";
      (document.body ?? document.documentElement).append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120_000);
    }
  }

  // The isolated bridge forwards "save" requests from the extension as "nonce|id|name".
  window.addEventListener(SAVE_EVENT, (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail;
    if (!sessionNonce || typeof detail !== "string") return;
    const [nonce, id, ...rest] = detail.split("|");
    if (nonce !== sessionNonce || !id) return;
    saveRecording(id, (rest.join("|") || "stream").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 150));
  });

  // DRM: a MediaKeys object actually attached to a media element means protected playback.
  // (requestMediaKeySystemAccess alone is a capability probe many players call regardless.)
  if (typeof HTMLMediaElement !== "undefined" && HTMLMediaElement.prototype.setMediaKeys) {
    const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
    HTMLMediaElement.prototype.setMediaKeys = function (this: HTMLMediaElement, mediaKeys: MediaKeys | null) {
      if (mediaKeys) {
        postToBridge({ kind: "drm_detected" });
        drmActive = true;
        for (const rec of recordings.slice()) dropRecording(rec);
      }
      return origSetMediaKeys.call(this, mediaKeys);
    };
  }

  const onMediaEvent = (ev: Event) => {
    const target = ev.target;
    if (!(target instanceof HTMLMediaElement)) return;
    const src = target.currentSrc || target.src;
    if (src && (src.startsWith("http://") || src.startsWith("https://"))) emitMediaUrl(src, undefined);
    postToBridge({
      kind: "page_metadata",
      duration: Number.isFinite(target.duration) && target.duration > 0 ? target.duration : undefined,
      width: target instanceof HTMLVideoElement ? target.videoWidth || undefined : undefined,
      height: target instanceof HTMLVideoElement ? target.videoHeight || undefined : undefined,
      isPlaying: !target.paused
    });
  };

  document.addEventListener("play", onMediaEvent, true);
  document.addEventListener("pause", onMediaEvent, true);
  document.addEventListener("loadedmetadata", onMediaEvent, true);
})();
