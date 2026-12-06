import type { DownloadJobSpec, EndingReason, ErrorCode, ProgressState } from "../shared/types.js";
import { fetchBodyWithRetry, fetchWithRetry, FetchError } from "./fetch_retry.js";
import { parseHlsPlaylist, type HlsPlaylist, type HlsSegment } from "./hls_parser.js";
import {
  isAudioRepresentation,
  isVideoRepresentation,
  parseDashManifest,
  type DashRepresentation
} from "./dash_parser.js";
import {
  checkStoragePreflight,
  getOpfsFile,
  getOpfsRoot,
  opfsFilenameForJob,
  promoteMuxFile,
  removeOpfsFiles,
  type OpfsTrack
} from "./opfs.js";
import { decryptAes128Cbc } from "./remux.js";
import { isLibavBundled, planRemux, remux } from "./libav_remux.js";

export type WorkerInMessage =
  | { type: "start"; job: DownloadJobSpec }
  | { type: "pause" | "resume" | "abort"; downloadId: string }
  | { type: "source_refreshed"; downloadId: string; newUrl?: string }
  | { type: "hosts_added"; downloadId: string; requestId: number };

export type WorkerOutMessage =
  | { type: "progress"; downloadId: string; progress: ProgressState; bytesWritten: number }
  | {
      type: "result";
      downloadId: string;
      ending: EndingReason;
      bytesWritten: number;
      hasPartial: boolean;
      /** Real container of the main file (e.g. "ts" for concatenated MPEG-TS). */
      outputExt?: string;
      /** Set when a separate audio track was written next to the main file. */
      audioExt?: string;
    }
  | { type: "request_source_refresh"; downloadId: string; tabId: number; url: string }
  | { type: "add_hosts"; downloadId: string; requestId: number; hosts: string[] };

const MAX_LIVE_RECORDING_MS = 6 * 60 * 60 * 1000;
const STALL_TIMEOUT_MS = 60_000;
const MAX_DIRECT_RESUMES = 5;

class TaskError extends Error {
  constructor(
    public readonly ending: EndingReason,
    message?: string
  ) {
    super(message ?? ending.kind);
  }
}

function failed(code: ErrorCode, message: string): TaskError {
  return new TaskError({ kind: "failed", code, message }, message);
}

class Task {
  readonly ctrl = new AbortController();
  paused = false;
  isLive = false;
  stopRequested = false;
  refreshResolver?: (url?: string) => void;
  bytes = 0;
  /** Set while remuxing: the download signal is already aborted when a live recording was stopped. */
  muxCtrl?: AbortController;
  private resumeWaiters: Array<() => void> = [];

  get signal(): AbortSignal {
    return this.ctrl.signal;
  }

  async gate(): Promise<void> {
    while (this.paused && !this.signal.aborted) {
      await new Promise<void>((resolve) => this.resumeWaiters.push(resolve));
    }
    if (this.signal.aborted) throw new FetchError("Aborted", undefined, "aborted");
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    for (const wake of this.resumeWaiters.splice(0)) wake();
  }

  abort(): void {
    this.muxCtrl?.abort();
    // Stopping a live recording keeps what was captured so far.
    if (this.isLive) this.stopRequested = true;
    this.ctrl.abort();
    this.resume();
  }
}

class TrackWriter {
  offset = 0;
  constructor(readonly handle: FileSystemSyncAccessHandle) {
    handle.truncate(0);
  }

  write(data: Uint8Array): void {
    let written = 0;
    while (written < data.byteLength) {
      const n = this.handle.write(data.subarray(written), { at: this.offset });
      if (n <= 0) throw failed("disk_space", "Browser storage refused the write");
      written += n;
      this.offset += n;
    }
  }

  reset(): void {
    this.handle.truncate(0);
    this.offset = 0;
  }

  close(): void {
    try {
      this.handle.flush();
      this.handle.close();
    } catch {
      // already closed
    }
  }
}

class Progress {
  bytes = 0;
  doneUnits = 0;
  totalUnits = 0;
  totalBytes = 0;
  outputDurationS = 0;
  private lastReportAt = 0;
  private readonly startedAt = Date.now();

  constructor(
    private readonly downloadId: string,
    private readonly task: Task
  ) {}

  percent(): number | null {
    if (this.task.isLive) return null;
    if (this.totalUnits > 0) return Math.min(100, Math.round((this.doneUnits / this.totalUnits) * 1000) / 10);
    if (this.totalBytes > 0) return Math.min(100, Math.round((this.bytes / this.totalBytes) * 1000) / 10);
    return null;
  }

  report(force = false): void {
    this.task.bytes = this.bytes;
    const now = Date.now();
    if (!force && now - this.lastReportAt < 250) return;
    this.lastReportAt = now;
    if (this.task.paused) {
      postOut({ type: "progress", downloadId: this.downloadId, progress: { status: "paused" }, bytesWritten: this.bytes });
      return;
    }
    const percent = this.percent();
    const elapsedS = Math.max(0.1, (now - this.startedAt) / 1000);
    const speedBps = Math.round(this.bytes / elapsedS);
    const etaS =
      percent !== null && percent > 0 && percent < 100 && speedBps > 0
        ? Math.round((this.bytes / (percent / 100) - this.bytes) / speedBps)
        : null;
    postOut({
      type: "progress",
      downloadId: this.downloadId,
      bytesWritten: this.bytes,
      progress: {
        status: "downloading",
        percent,
        fetchedBytes: this.bytes,
        outputDurationS: Math.round(this.outputDurationS),
        speedBps,
        etaS
      }
    });
  }
}

interface Ctx {
  job: DownloadJobSpec;
  task: Task;
  progress: Progress;
  concurrency: number;
  onSourceRefresh: (expiredUrl: string) => Promise<string | undefined>;
  /** Hosts already covered by the service's header-replay rule. */
  hosts: Set<string>;
}

const HOSTS_ACK_TIMEOUT_MS = 5000;
let hostRequestSeq = 0;
const hostWaiters = new Map<number, () => void>();

/**
 * Before the first request to a new host (segments or keys on another CDN), asks the service to
 * replay the page's headers there too, and waits for it (or a timeout) so the request has them.
 */
async function ensureHosts(ctx: Ctx, urls: (string | undefined)[]): Promise<void> {
  const fresh: string[] = [];
  for (const u of urls) {
    if (!u) continue;
    let host: string;
    try {
      host = new URL(u).hostname;
    } catch {
      continue;
    }
    if (host && !ctx.hosts.has(host)) {
      ctx.hosts.add(host);
      fresh.push(host);
    }
  }
  if (fresh.length === 0) return;
  const requestId = ++hostRequestSeq;
  await new Promise<void>((resolve) => {
    hostWaiters.set(requestId, resolve);
    postOut({ type: "add_hosts", downloadId: ctx.job.downloadId, requestId, hosts: fresh });
    setTimeout(() => {
      if (hostWaiters.delete(requestId)) resolve();
    }, HOSTS_ACK_TIMEOUT_MS);
  });
}

const activeTasks = new Map<string, Task>();

function postOut(msg: WorkerOutMessage): void {
  self.postMessage(msg);
}

function endingFromError(err: unknown): EndingReason {
  if (err instanceof TaskError) return err.ending;
  if (err instanceof FetchError) {
    if (err.code === "aborted") return { kind: "user_abort" };
    if (err.code === "http_404") return { kind: "http_error", status: 404 };
    if (err.code === "source_expired") return { kind: "failed", code: "source_expired", message: err.message };
    if (err.status !== undefined && err.status >= 400) return { kind: "http_error", status: err.status };
    return { kind: "failed", code: "network", message: err.message };
  }
  if (err instanceof DOMException && err.name === "AbortError") return { kind: "user_abort" };
  if (err instanceof DOMException && err.name === "QuotaExceededError") {
    return { kind: "failed", code: "disk_space", message: err.message };
  }
  return { kind: "failed", code: "unknown", message: err instanceof Error ? err.message : String(err) };
}

async function fetchBytes(ctx: Ctx, url: string, range?: string, carryFrom?: string): Promise<Uint8Array> {
  await ensureHosts(ctx, [url]);
  const headers: Record<string, string> = range ? { Range: `bytes=${range}` } : {};
  return fetchBodyWithRetry(
    url,
    { headers },
    { signal: ctx.task.signal, onSourceRefresh: ctx.onSourceRefresh, carryGetParamsFrom: carryFrom }
  );
}

async function fetchText(ctx: Ctx, url: string): Promise<string> {
  await ensureHosts(ctx, [url]);
  const body = await fetchBodyWithRetry(url, {}, { signal: ctx.task.signal, onSourceRefresh: ctx.onSourceRefresh });
  return new TextDecoder().decode(body);
}

/** Fetches items with bounded concurrency and hands the results over strictly in order. */
async function fetchOrdered<T>(
  ctx: Ctx,
  items: T[],
  fetchOne: (item: T) => Promise<Uint8Array>,
  onData: (item: T, data: Uint8Array) => Promise<void> | void
): Promise<void> {
  const queue: Array<{ item: T; data: Promise<Uint8Array> }> = [];
  const drainOne = async () => {
    const head = queue.shift()!;
    await onData(head.item, await head.data);
  };
  for (const item of items) {
    await ctx.task.gate();
    const data = fetchOne(item);
    data.catch(() => {}); // surfaced when awaited in order
    queue.push({ item, data });
    while (queue.length >= ctx.concurrency) await drainOne();
  }
  while (queue.length > 0) await drainOne();
}

async function openWriter(downloadId: string, track: OpfsTrack): Promise<TrackWriter> {
  const root = await getOpfsRoot();
  const fileHandle = await root.getFileHandle(opfsFilenameForJob(downloadId, track), { create: true });
  return new TrackWriter(await fileHandle.createSyncAccessHandle());
}

function pathExt(url: string): string {
  try {
    return /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase() ?? "";
  } catch {
    return "";
  }
}

// --- HLS ---------------------------------------------------------------------

interface HlsPlan {
  media: HlsPlaylist;
  mediaUrl: string;
  audioUrl?: string;
}

async function resolveHls(ctx: Ctx, url: string): Promise<HlsPlan> {
  let playlist = parseHlsPlaylist(await fetchText(ctx, url), url);
  let mediaUrl = url;
  let audioUrl: string | undefined;
  if (playlist.kind === "master") {
    if (playlist.isProtected) throw new TaskError({ kind: "protected" });
    const best = [...playlist.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
    if (!best) throw failed("unsupported", "HLS master playlist lists no variants");
    if (best.audioGroupId) {
      const renditions = playlist.renditions.filter(
        (r) => r.type === "AUDIO" && r.groupId === best.audioGroupId && r.uri
      );
      audioUrl = (renditions.find((r) => r.default) ?? renditions[0])?.uri;
    }
    mediaUrl = best.uri;
    playlist = parseHlsPlaylist(await fetchText(ctx, mediaUrl), mediaUrl);
  }
  return { media: playlist, mediaUrl, audioUrl };
}

function hlsOutputExt(playlist: HlsPlaylist, audioOnly: boolean): string {
  const first = playlist.segments[0];
  if (first?.mapUri) return audioOnly ? "m4a" : "mp4";
  const ext = first ? pathExt(first.uri) : "";
  if (ext === "aac" || ext === "mp3" || ext === "ac3" || ext === "ec3") return ext;
  return "ts";
}

async function downloadHlsMedia(
  ctx: Ctx,
  initial: HlsPlaylist,
  playlistUrl: string,
  writer: TrackWriter,
  carryFrom?: string
): Promise<void> {
  if (initial.isProtected) throw new TaskError({ kind: "protected" });
  const keyCache = new Map<string, Promise<ArrayBuffer>>();
  let writtenMap: string | undefined;

  const fetchSegment = async (seg: HlsSegment): Promise<Uint8Array> => {
    const range = seg.byteRange?.offset !== undefined
      ? `${seg.byteRange.offset}-${seg.byteRange.offset + seg.byteRange.length - 1}`
      : undefined;
    let data = await fetchBytes(ctx, seg.uri, range, carryFrom);
    if (seg.key && seg.key.method === "AES-128") {
      if (!seg.key.uri) throw failed("unsupported", "AES-128 key URI missing");
      const keyUri = seg.key.uri;
      let rawKey = keyCache.get(keyUri);
      if (!rawKey) {
        rawKey = fetchBytes(ctx, keyUri).then((k) => k.slice().buffer as ArrayBuffer);
        keyCache.set(keyUri, rawKey);
      }
      const cipher = data.slice().buffer as ArrayBuffer;
      data = await decryptAes128Cbc(cipher, await rawKey, seg.key.iv, seg.sequence);
    } else if (seg.key && seg.key.method !== "NONE") {
      throw new TaskError({ kind: "protected" });
    }
    return data;
  };

  const writeSegment = async (seg: HlsSegment, data: Uint8Array): Promise<void> => {
    if (seg.mapUri) {
      const mapKey = `${seg.mapUri}#${seg.mapByteRange?.offset ?? ""}-${seg.mapByteRange?.length ?? ""}`;
      if (mapKey !== writtenMap) {
        const r = seg.mapByteRange;
        const mapRange = r ? `${r.offset ?? 0}-${(r.offset ?? 0) + r.length - 1}` : undefined;
        const mapData = await fetchBytes(ctx, seg.mapUri, mapRange, carryFrom);
        writer.write(mapData);
        ctx.progress.bytes += mapData.byteLength;
        writtenMap = mapKey;
      }
    }
    writer.write(data);
    ctx.progress.bytes += data.byteLength;
    ctx.progress.doneUnits += 1;
    ctx.progress.outputDurationS += seg.duration;
    ctx.progress.report();
  };

  let playlist = initial;
  let lastSequence = -1;
  const startedAt = Date.now();
  for (;;) {
    const fresh = playlist.segments.filter((s) => s.sequence > lastSequence);
    if (fresh.length > 0) {
      if (ctx.task.isLive) ctx.progress.totalUnits += fresh.length;
      await fetchOrdered(ctx, fresh, fetchSegment, writeSegment);
      lastSequence = fresh[fresh.length - 1]!.sequence;
    }
    if (!playlist.isLive || ctx.task.stopRequested) break;
    if (Date.now() - startedAt > MAX_LIVE_RECORDING_MS) break;
    const waitMs = Math.max(1000, ((playlist.targetDuration ?? 4) * 1000) / 2);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await ctx.task.gate();
    playlist = parseHlsPlaylist(await fetchText(ctx, playlistUrl), playlistUrl);
    if (playlist.isProtected) throw new TaskError({ kind: "protected" });
  }
}

// --- DASH --------------------------------------------------------------------

function bestByBandwidth(reps: DashRepresentation[]): DashRepresentation | undefined {
  return [...reps].sort((a, b) => b.bandwidth - a.bandwidth)[0];
}

function dashExt(rep: DashRepresentation, audioOnly: boolean): string {
  if (/webm/i.test(rep.mimeType)) return "webm";
  return audioOnly ? "m4a" : "mp4";
}

async function downloadDashRep(ctx: Ctx, rep: DashRepresentation, writer: TrackWriter): Promise<void> {
  const singleFile = !rep.initUri && rep.segments.length === 1;
  if (rep.initUri) {
    const init = await fetchBytes(ctx, rep.initUri, rep.initRange);
    writer.write(init);
    ctx.progress.bytes += init.byteLength;
  }
  if (singleFile) {
    // SegmentBase: the representation is one progressive file.
    await downloadDirect(ctx, rep.segments[0]!.uri, writer, rep.segments[0]!.durationS);
    ctx.progress.doneUnits += 1;
    return;
  }
  await fetchOrdered(
    ctx,
    rep.segments,
    (seg) => fetchBytes(ctx, seg.uri, seg.range),
    (seg, data) => {
      writer.write(data);
      ctx.progress.bytes += data.byteLength;
      ctx.progress.doneUnits += 1;
      ctx.progress.outputDurationS += seg.durationS;
      ctx.progress.report();
    }
  );
}

// --- Direct ------------------------------------------------------------------

async function readWithStallGuard(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FetchError("Download stalled", undefined, "network")), STALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(timer);
  }
}

async function downloadDirect(ctx: Ctx, url: string, writer: TrackWriter, durationS = 0): Promise<void> {
  await ensureHosts(ctx, [url]);
  const startOffset = writer.offset;
  let resumes = 0;
  let currentUrl = url;
  for (;;) {
    const resumeAt = writer.offset - startOffset;
    const headers: Record<string, string> = resumeAt > 0 ? { Range: `bytes=${resumeAt}-` } : {};
    let resp: Response;
    try {
      resp = await fetchWithRetry(
        currentUrl,
        { headers },
        { signal: ctx.task.signal, onSourceRefresh: ctx.onSourceRefresh, isRangeResume: resumeAt > 0 }
      );
    } catch (err) {
      if (err instanceof FetchError && err.code === "eof_416") return;
      throw err;
    }
    currentUrl = resp.url || currentUrl;
    if (resumeAt > 0 && resp.status !== 206) {
      // Server ignored the Range request: start this track over.
      ctx.progress.bytes -= writer.offset - startOffset;
      writer.offset = startOffset;
    }
    const contentLength = Number(resp.headers.get("content-length") ?? 0);
    if (contentLength > 0 && ctx.progress.totalUnits === 0) {
      ctx.progress.totalBytes = (resp.status === 206 ? resumeAt : 0) + contentLength;
    }
    const acceptsRanges =
      resp.status === 206 || (resp.headers.get("accept-ranges") ?? "").toLowerCase().includes("bytes");

    const reader = resp.body?.getReader();
    try {
      if (!reader) {
        const buf = new Uint8Array(await resp.arrayBuffer());
        writer.write(buf);
        ctx.progress.bytes += buf.byteLength;
      } else {
        for (;;) {
          await ctx.task.gate();
          const { done, value } = await readWithStallGuard(reader);
          if (done) break;
          if (value && value.byteLength > 0) {
            writer.write(value);
            ctx.progress.bytes += value.byteLength;
            ctx.progress.report();
          }
        }
      }
      ctx.progress.outputDurationS += durationS;
      return;
    } catch (err) {
      reader?.cancel().catch(() => {});
      const ending = endingFromError(err);
      const transient = ending.kind === "failed" && ending.code === "network";
      if (!transient || !acceptsRanges || resumes >= MAX_DIRECT_RESUMES || ctx.task.signal.aborted) throw err;
      resumes++;
      postOut({
        type: "progress",
        downloadId: ctx.job.downloadId,
        progress: { status: "retrying", attempt: resumes, inS: 1 },
        bytesWritten: ctx.progress.bytes
      });
      await new Promise((resolve) => setTimeout(resolve, 1000 * resumes));
    }
  }
}

// --- Remux -----------------------------------------------------------------

interface Outputs {
  outputExt?: string;
  audioExt?: string;
}

/**
 * Merges the separate audio track into the main file and/or moves MPEG-TS into the requested
 * container, in the browser. If libav.js is missing or the remux fails, the files are kept as
 * they were downloaded (separate video and audio, or .ts): an unmerged download beats none.
 */
async function remuxIfNeeded(ctx: Ctx, outputs: Outputs): Promise<Outputs> {
  const { job, task } = ctx;
  if (job.pipeline.backend === "sidekick" || !isLibavBundled()) return outputs;
  const target = planRemux(job.pipeline.container, outputs.outputExt, outputs.audioExt);
  if (!target) return outputs;

  const main = await getOpfsFile(job.downloadId, "main");
  const audio = outputs.audioExt ? await getOpfsFile(job.downloadId, "audio") : null;
  if (!main) return outputs;

  postOut({ type: "progress", downloadId: job.downloadId, progress: { status: "muxing" }, bytesWritten: ctx.progress.bytes });
  const muxCtrl = (task.muxCtrl = new AbortController());
  let out: TrackWriter | null = null;
  try {
    out = await openWriter(job.downloadId, "mux");
    await remux({
      inputs: audio ? [main, audio] : [main],
      target,
      output: out.handle,
      signal: muxCtrl.signal
    });
    out.close();
    out = null;
    await promoteMuxFile(job.downloadId);
    return { outputExt: target.ext, audioExt: undefined };
  } catch (err) {
    out?.close();
    await (await getOpfsRoot()).removeEntry(opfsFilenameForJob(job.downloadId, "mux")).catch(() => {});
    // Cancelled while processing: a download is cancelled; a stopped recording is kept unmerged.
    if (muxCtrl.signal.aborted && !task.isLive) throw err;
    if (!muxCtrl.signal.aborted) {
      console.warn(`Remux of ${job.downloadId} failed; keeping the downloaded files as they are`, err);
    }
    return outputs;
  } finally {
    task.muxCtrl = undefined;
  }
}

// --- Job -------------------------------------------------------------------

async function runJob(job: DownloadJobSpec): Promise<void> {
  const task = new Task();
  activeTasks.set(job.downloadId, task);
  const progress = new Progress(job.downloadId, task);
  const ctx: Ctx = {
    job,
    task,
    progress,
    concurrency: Math.min(16, Math.max(1, job.segmentConcurrency ?? 4)),
    hosts: new Set(
      [...job.sources.map((src) => src.url), job.audioTrack?.url].flatMap((u) => {
        try {
          return u ? [new URL(u).hostname] : [];
        } catch {
          return [];
        }
      })
    ),
    onSourceRefresh: (expiredUrl) =>
      new Promise((resolve) => {
        task.refreshResolver = resolve;
        postOut({ type: "request_source_refresh", downloadId: job.downloadId, tabId: job.tabId, url: expiredUrl });
      })
  };

  let main: TrackWriter | null = null;
  let audio: TrackWriter | null = null;
  let outputExt: string | undefined;
  let audioExt: string | undefined;

  try {
    postOut({ type: "progress", downloadId: job.downloadId, progress: { status: "resolving" }, bytesWritten: 0 });
    const source = job.sources[0];
    if (!source) throw failed("invalid_request", "No media source URL available");
    if (!(await checkStoragePreflight(source.size ?? 0))) {
      throw failed("disk_space", "Insufficient browser storage space");
    }

    const audioOnly = job.pipeline.mode === "audio_only";
    const resolver = job.pipeline.resolver;

    if (resolver === "hls") {
      const plan = await resolveHls(ctx, source.url);
      const explicitAudio = job.audioTrack?.url;
      const audioUrl = explicitAudio ?? plan.audioUrl;
      let mainPlaylist = plan.media;
      let mainUrl = plan.mediaUrl;
      let audioPlaylist: HlsPlaylist | undefined;
      let audioPlaylistUrl: string | undefined;

      if (audioUrl) {
        const parsed = parseHlsPlaylist(await fetchText(ctx, audioUrl), audioUrl);
        if (parsed.kind === "media" && parsed.segments.length > 0) {
          if (audioOnly) {
            mainPlaylist = parsed;
            mainUrl = audioUrl;
          } else if (!plan.media.isLive) {
            audioPlaylist = parsed;
            audioPlaylistUrl = audioUrl;
          }
        }
      }

      task.isLive = mainPlaylist.isLive;
      progress.totalUnits = task.isLive
        ? 0
        : mainPlaylist.segments.length + (audioPlaylist?.segments.length ?? 0);
      outputExt = hlsOutputExt(mainPlaylist, audioOnly && mainUrl === audioUrl);
      const carry = source.carryGetParams ? source.url : undefined;

      main = await openWriter(job.downloadId, "main");
      await downloadHlsMedia(ctx, mainPlaylist, mainUrl, main, carry);
      if (audioPlaylist && audioPlaylistUrl && !task.stopRequested) {
        audio = await openWriter(job.downloadId, "audio");
        audioExt = hlsOutputExt(audioPlaylist, true);
        await downloadHlsMedia(ctx, audioPlaylist, audioPlaylistUrl, audio, carry);
      }
    } else if (resolver === "dash") {
      const mpd = parseDashManifest(await fetchText(ctx, source.url), source.url);
      if (mpd.isProtected) throw new TaskError({ kind: "protected" });
      const reps = mpd.representations.filter((r) => r.segments.length > 0);
      const videos = reps.filter(isVideoRepresentation);
      const audios = reps.filter(isAudioRepresentation);
      let mainRep: DashRepresentation | undefined;
      let audioRep: DashRepresentation | undefined;
      if (audioOnly) {
        mainRep = bestByBandwidth(audios) ?? bestByBandwidth(reps);
      } else {
        mainRep =
          reps.find((r) => r.id === source.representationId) ?? bestByBandwidth(videos) ?? bestByBandwidth(reps);
        const muxed = mainRep && /mp4a|opus|vorbis|ac-3|ec-3/i.test(mainRep.codecs ?? "");
        if (mainRep && isVideoRepresentation(mainRep) && !muxed) audioRep = bestByBandwidth(audios);
      }
      if (!mainRep) throw failed("unsupported", "No downloadable DASH representation found");

      task.isLive = mpd.isLive;
      progress.totalUnits = mainRep.segments.length + (audioRep?.segments.length ?? 0);
      outputExt = dashExt(mainRep, audioOnly || isAudioRepresentation(mainRep));
      main = await openWriter(job.downloadId, "main");
      await downloadDashRep(ctx, mainRep, main);
      if (audioRep) {
        audio = await openWriter(job.downloadId, "audio");
        audioExt = dashExt(audioRep, true);
        await downloadDashRep(ctx, audioRep, audio);
      }
    } else {
      progress.totalBytes = source.size ?? 0;
      main = await openWriter(job.downloadId, "main");
      await downloadDirect(ctx, source.url, main);
    }

    progress.report(true);
    main?.close();
    audio?.close();
    if (progress.bytes < 1000) {
      await removeOpfsFiles(job.downloadId);
      throw failed("unknown", "The server returned no media data");
    }
    ({ outputExt, audioExt } = await remuxIfNeeded(ctx, { outputExt, audioExt }));
    postOut({ type: "result", downloadId: job.downloadId, ending: { kind: "ok" }, bytesWritten: progress.bytes, hasPartial: false, outputExt, audioExt });
  } catch (err) {
    main?.close();
    audio?.close();

    // A stopped live recording is a successful recording.
    if (task.isLive && task.stopRequested && progress.bytes >= 1000) {
      ({ outputExt, audioExt } = await remuxIfNeeded(ctx, { outputExt, audioExt }));
      postOut({ type: "result", downloadId: job.downloadId, ending: { kind: "ok" }, bytesWritten: progress.bytes, hasPartial: false, outputExt, audioExt });
      return;
    }

    let ending = endingFromError(err);
    if (ending.kind === "failed" && ending.code === "unknown" && /storage|quota/i.test(ending.message)) {
      ending = { kind: "failed", code: "disk_space", message: ending.message };
    }
    const pct = progress.percent() ?? 0;
    const keepPartial = progress.bytes >= 1000 && pct >= 5 && ending.kind !== "protected";
    if (!keepPartial) await removeOpfsFiles(job.downloadId);
    postOut({
      type: "result",
      downloadId: job.downloadId,
      ending,
      bytesWritten: progress.bytes,
      hasPartial: keepPartial,
      outputExt,
      audioExt
    });
  } finally {
    activeTasks.delete(job.downloadId);
  }
}

self.addEventListener("message", (ev: MessageEvent<WorkerInMessage>) => {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === "start") {
    if (activeTasks.has(msg.job.downloadId)) return;
    void runJob(msg.job);
    return;
  }
  const task = activeTasks.get(msg.downloadId);
  if (!task) return;
  if (msg.type === "abort") {
    task.abort();
  } else if (msg.type === "pause") {
    task.pause();
    postOut({ type: "progress", downloadId: msg.downloadId, progress: { status: "paused" }, bytesWritten: task.bytes });
  } else if (msg.type === "resume") {
    task.resume();
  } else if (msg.type === "hosts_added") {
    hostWaiters.get(msg.requestId)?.();
    hostWaiters.delete(msg.requestId);
  } else if (msg.type === "source_refreshed") {
    task.refreshResolver?.(msg.newUrl);
    task.refreshResolver = undefined;
  }
});
