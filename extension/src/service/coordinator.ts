import {
  PROTOCOL_VERSION,
  type ContainerFormat,
  type DownloadJobSpec,
  type DownloadMode,
  type EndingReason,
  type ErrorCode,
  type FromRunnerToService,
  type FromServiceToContent,
  type FromServiceToInjected,
  type FromServiceToRunner,
  type PersistedJob,
  type ProgressState
} from "../shared/types.js";
import { applyNameOverride, formatFilename } from "../shared/naming.js";
import {
  addHistoryEntry,
  getPersistedQueue,
  getSettings,
  getSmartNamingRules,
  savePersistedQueue
} from "../shared/storage.js";
import { stripUrlQuery } from "../shared/validators.js";
import { removeOpfsFiles } from "../download_worker/opfs.js";
import { buildReplayRule, hostsOf, replayHeaderActions } from "./header_replay.js";
import type { MediaRegistry } from "./registry.js";
import type { NativeClient, NativeCommand, NativeEvent } from "./native_client.js";

const MAX_DEBUG_LOGS = 200;
const MAX_FINISHED_JOBS = 100;
const DNR_RULE_BASE_ID = 10000;
const RUNNER_CONNECT_TIMEOUT_MS = 15_000;
const RUNNER_RECONCILE_MS = 8_000;
const RUNNER_LOST_GRACE_MS = 4_000;
const ABORT_FALLBACK_MS = 10_000;

export interface StartDownloadParams {
  groupId: string;
  variantId: string;
  mode?: DownloadMode;
  container?: ContainerFormat;
  audioTrackId?: string;
  subtitleIds?: string[];
  clipStartS?: number;
  clipEndS?: number;
  previewSeconds?: number;
  /** User-edited file name (folder and extension still come from the plan). */
  filename?: string;
  /** Overrides the "always ask where to save" setting for this download. */
  saveAs?: boolean;
}

type Transport = NonNullable<PersistedJob["transport"]>;

class JobError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string
  ) {
    super(message);
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class DownloadCoordinator {
  private jobs = new Map<string, PersistedJob>();
  /** In-memory only: carries replay headers, which are never persisted (SPEC 10). */
  private specs = new Map<string, DownloadJobSpec>();
  private runnerPort: browser.runtime.Port | null = null;
  private runnerTabId: number | null = null;
  private runnerEpoch = 0;
  private launchEpoch = new Map<string, number>();
  private runnerWaiters: Array<(port: browser.runtime.Port) => void> = [];
  private runnerOpening: Promise<browser.runtime.Port> | null = null;
  private nextRuleId = DNR_RULE_BASE_ID;
  /** Live header-replay rules by download id, so hosts found mid-download can be added. */
  private replayRules = new Map<
    string,
    { ruleId: number; actions: ReturnType<typeof replayHeaderActions>; domains: Set<string>; tabIds: number[] }
  >();
  private contentPorts = new Set<browser.runtime.Port>();
  private debugLog: string[] = [];
  private abortTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private abortRequested = new Set<string>();
  private savingPartial = new Set<string>();
  private browserSamples = new Map<number, { at: number; bytes: number; speed: number }>();
  private pumping = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private registry: MediaRegistry,
    private nativeClient: NativeClient
  ) {
    nativeClient.onEvent((ev) => this.onNativeEvent(ev));
  }

  log(msg: string): void {
    this.debugLog.push(`[${new Date().toISOString()}] ${msg}`);
    if (this.debugLog.length > MAX_DEBUG_LOGS) this.debugLog.shift();
  }

  // --- lifecycle -----------------------------------------------------------------

  async init(): Promise<void> {
    const persisted = await getPersistedQueue();
    const liveRuleIds = new Set<number>();
    const interrupted: PersistedJob[] = [];
    const browserJobs: PersistedJob[] = [];

    for (const job of persisted) {
      this.jobs.set(job.downloadId, job);
      if (job.dnrRuleId !== undefined) this.nextRuleId = Math.max(this.nextRuleId, job.dnrRuleId + 1);
      if (job.ending) continue;
      if (job.dnrRuleId !== undefined) liveRuleIds.add(job.dnrRuleId);
      if (job.transport === "browser" && job.browserDownloadId !== undefined) browserJobs.push(job);
      else if (job.transport === "runner") continue; // reconciled when the runner says hello
      else interrupted.push(job); // queued (spec lost) or sidekick (its native port died with us)
    }

    // Stale DNR rule sweep: keep only rules owned by jobs that are still running.
    try {
      const existing = await browser.declarativeNetRequest.getSessionRules();
      const stale = existing.map((r) => r.id).filter((id) => !liveRuleIds.has(id));
      if (stale.length > 0) await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
    } catch {
      // DNR session rules unavailable
    }

    for (const job of interrupted) {
      await this.finishJob(job, { kind: "failed", code: "unknown", message: "Interrupted by a browser restart" });
    }
    for (const job of browserJobs) await this.refreshBrowserJob(job);

    setTimeout(() => {
      if (this.runnerPort) return;
      for (const job of this.jobs.values()) {
        if (!job.ending && job.transport === "runner" && !this.launchEpoch.has(job.downloadId)) {
          void this.finishJob(job, { kind: "failed", code: "unknown", message: "Download was interrupted" });
        }
      }
    }, RUNNER_RECONCILE_MS);
  }

  registerContentPort(port: browser.runtime.Port): void {
    this.contentPorts.add(port);
    port.onDisconnect.addListener(() => this.contentPorts.delete(port));
  }

  broadcastToContent(msg: FromServiceToContent): void {
    for (const port of this.contentPorts) {
      try {
        port.postMessage(msg);
      } catch {
        this.contentPorts.delete(port);
      }
    }
  }

  private emitProgress(job: PersistedJob): void {
    this.broadcastToContent({
      v: PROTOCOL_VERSION,
      channel: "service_to_content",
      type: "download_progress",
      downloadId: job.downloadId,
      progress: job.progress
    });
  }

  // --- runner page ----------------------------------------------------------------

  registerRunnerPort(port: browser.runtime.Port): void {
    this.runnerPort = port;
    this.runnerEpoch++;
    if (port.sender?.tab?.id !== undefined) this.runnerTabId = port.sender.tab.id;
    this.log(`Runner connected (tab ${String(this.runnerTabId)})`);
    for (const wake of this.runnerWaiters.splice(0)) wake(port);

    port.onMessage.addListener((raw: unknown) => {
      this.handleRunnerMessage(raw as FromRunnerToService).catch((err) => {
        this.log(`Runner message error: ${errMessage(err)}`);
      });
    });

    port.onDisconnect.addListener(() => {
      if (this.runnerPort !== port) return;
      this.log("Runner disconnected");
      this.runnerPort = null;
      // The runner reconnects by itself after an event-page restart; a closed tab does not.
      setTimeout(() => {
        if (this.runnerPort) return;
        this.runnerTabId = null;
        for (const job of this.jobs.values()) {
          if (!job.ending && job.transport === "runner") {
            void this.finishJob(job, { kind: "failed", code: "unknown", message: "The download tab was closed" });
          }
        }
        this.savingPartial.clear();
      }, RUNNER_LOST_GRACE_MS);
    });
  }

  private ensureRunner(): Promise<browser.runtime.Port> {
    if (this.runnerPort) return Promise.resolve(this.runnerPort);
    if (this.runnerOpening) return this.runnerOpening;
    this.runnerOpening = (async () => {
      const waitForPort = (ms: number) =>
        new Promise<browser.runtime.Port | null>((resolve) => {
          const timer = setTimeout(() => {
            this.runnerWaiters = this.runnerWaiters.filter((w) => w !== waiter);
            resolve(null);
          }, ms);
          const waiter = (p: browser.runtime.Port) => {
            clearTimeout(timer);
            resolve(p);
          };
          this.runnerWaiters.push(waiter);
        });

      let tabAlive = false;
      if (this.runnerTabId !== null) {
        tabAlive = await browser.tabs.get(this.runnerTabId).then(() => true, () => false);
      }
      if (tabAlive) {
        const port = await waitForPort(2000);
        if (port) return port;
      }
      const tab = await browser.tabs.create({
        url: browser.runtime.getURL("content/runner.html"),
        active: false
      });
      this.runnerTabId = tab.id ?? null;
      const port = await waitForPort(RUNNER_CONNECT_TIMEOUT_MS);
      if (!port) throw new JobError("unknown", "The download page did not start");
      return port;
    })().finally(() => {
      this.runnerOpening = null;
    });
    return this.runnerOpening;
  }

  private postToRunner(msg: FromServiceToRunner): boolean {
    if (!this.runnerPort) return false;
    try {
      this.runnerPort.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  private closeRunnerIfIdle(): void {
    const busy =
      this.savingPartial.size > 0 ||
      [...this.jobs.values()].some((j) => !j.ending && (j.transport === "runner" || j.progress.status === "queued"));
    if (busy || this.runnerTabId === null) return;
    const tabId = this.runnerTabId;
    this.runnerTabId = null;
    this.runnerPort = null;
    browser.tabs.remove(tabId).catch(() => {});
  }

  // --- persistence ----------------------------------------------------------------

  private async persistQueue(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await savePersistedQueue([...this.jobs.values()]);
  }

  private schedulePersistQueue(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      savePersistedQueue([...this.jobs.values()]).catch(() => {});
    }, 1000);
  }

  // --- header replay (DNR) --------------------------------------------------------

  private async installDnrRules(job: DownloadJobSpec, tabIds: number[]): Promise<number | undefined> {
    const actions = replayHeaderActions(job.headers);
    if (actions.length === 0) return undefined;
    const domains = hostsOf([...job.sources.map((s) => s.url), job.audioTrack?.url]);
    if (domains.length === 0) return undefined;

    const ruleId = this.nextRuleId++;
    try {
      await browser.declarativeNetRequest.updateSessionRules({
        addRules: [buildReplayRule(ruleId, actions, domains, tabIds)]
      });
      this.replayRules.set(job.downloadId, { ruleId, actions, domains: new Set(domains), tabIds });
      return ruleId;
    } catch (err) {
      this.log(`DNR rule install failed: ${errMessage(err)}`);
      return undefined;
    }
  }

  /** Segments, keys or init files on other hosts (e.g. a second CDN) need the same headers. */
  private async addReplayHosts(downloadId: string, hosts: string[]): Promise<void> {
    const rule = this.replayRules.get(downloadId);
    if (!rule) return;
    const fresh = hosts.filter((h) => typeof h === "string" && h && !rule.domains.has(h));
    if (fresh.length === 0) return;
    for (const h of fresh) rule.domains.add(h);
    try {
      // Remove + add in one call replaces the rule atomically.
      await browser.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [rule.ruleId],
        addRules: [buildReplayRule(rule.ruleId, rule.actions, [...rule.domains], rule.tabIds)]
      });
    } catch (err) {
      this.log(`DNR rule update failed: ${errMessage(err)}`);
    }
  }

  private async removeDnrRules(job: PersistedJob): Promise<void> {
    this.replayRules.delete(job.downloadId);
    const ruleId = job.dnrRuleId;
    if (ruleId === undefined) return;
    job.dnrRuleId = undefined;
    await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  }

  // --- starting jobs ----------------------------------------------------------------

  async startDownload(params: StartDownloadParams): Promise<{ job?: PersistedJob; error?: string }> {
    const { spec, error } = await this.prepare(params);
    if (!spec) return { error: error ?? "This media can't be downloaded." };
    const running = [...this.jobs.values()].find(
      (j) =>
        !j.ending &&
        j.groupId === spec.groupId &&
        j.variantId === spec.variantId &&
        j.pipeline.mode === spec.pipeline.mode &&
        j.filename === spec.filename
    );
    if (running) return { error: "This is already downloading." };
    const job = this.enqueue(spec);
    await this.persistQueue();
    this.emitProgress(job);
    void this.pump();
    return { job };
  }

  /** The path a download would be saved under, for the panel to show and let the user edit. */
  async previewFilename(params: StartDownloadParams): Promise<{ filename?: string; error?: string }> {
    const { spec, error } = await this.prepare(params);
    return spec ? { filename: spec.filename } : { error };
  }

  private async prepare(params: StartDownloadParams): Promise<{ spec?: DownloadJobSpec; error?: string }> {
    const found = this.registry.findGroupAndVariant(params.groupId, params.variantId);
    if (!found || !found.variant) return { error: "This media is no longer available. Reload the page." };
    const { group, variant } = found;
    if (group.protected) return { error: "Protected content can't be downloaded." };

    const settings = await getSettings();
    const rules = await getSmartNamingRules();
    const mode = params.mode ?? variant.pipeline.mode;
    const primarySource = variant.sources[0];
    if (!primarySource) return { error: "No media URL is known for this item." };

    const audioTrack = params.audioTrackId
      ? group.audioTracks.find((a) => a.id === params.audioTrackId)
      : variant.pipeline.selection.audio
        ? (group.audioTracks.find((a) => a.id === variant.pipeline.selection.audio!.id) ?? {
            id: variant.pipeline.selection.audio.id,
            url: variant.pipeline.selection.audio.url
          })
        : undefined;

    let backend = variant.pipeline.backend === "sidekick" ? "sidekick" : settings.backend;
    // Extracting audio from a progressive video file needs ffmpeg.
    if (mode === "audio_only" && variant.hasVideo && variant.pipeline.resolver === "direct") {
      if (!settings.sidekickEnabled) {
        return { error: "Extracting audio from this file needs SideKick (see Settings)." };
      }
      backend = "sidekick";
    }
    if (backend === "sidekick" && !settings.sidekickEnabled) {
      return { error: "This download needs SideKick. Enable it in Settings." };
    }

    const container: ContainerFormat =
      params.container ?? (mode === "audio_only" && variant.hasVideo ? "m4a" : variant.pipeline.container);
    const ext =
      container === "keep"
        ? variant.extension
        : backend === "sidekick" && container === "mp4" && settings.defaultContainer !== "keep" && mode !== "audio_only"
          ? settings.defaultContainer
          : container;

    const computedName = formatFilename(
      {
        title: group.title,
        pageUrl: group.pageUrl,
        width: variant.width,
        height: variant.height,
        ext,
        vcodec: variant.videoCodec,
        acodec: variant.audioCodec,
        lang: audioTrack?.lang
      },
      rules,
      settings.smartNamingEnabled
    );
    const filename = applyNameOverride(computedName, params.filename);

    const downloadId = `dl_${crypto.randomUUID()}`;
    const pipeline = {
      ...variant.pipeline,
      mode,
      container,
      backend,
      previewSeconds: params.previewSeconds,
      clipStartS: params.clipStartS,
      clipEndS: params.clipEndS
    };

    const spec: DownloadJobSpec = {
      downloadId,
      groupId: group.id,
      variantId: variant.id,
      tabId: group.tabId,
      pageUrl: group.pageUrl,
      title: group.title,
      filename,
      saveAs: params.saveAs ?? settings.saveAsPrompt,
      cookieStoreId: primarySource.cookieStoreId,
      incognito: primarySource.incognito,
      pipeline,
      sources: variant.sources,
      audioTrack,
      subtitles: params.subtitleIds ? group.subtitles.filter((s) => params.subtitleIds!.includes(s.id)) : undefined,
      headers: primarySource.requestHeaders,
      segmentConcurrency: settings.segmentConcurrency,
      durationS: group.duration
    };
    return { spec };
  }

  private enqueue(spec: DownloadJobSpec): PersistedJob {
    const now = Date.now();
    const job: PersistedJob = {
      downloadId: spec.downloadId,
      groupId: spec.groupId,
      variantId: spec.variantId,
      tabId: spec.tabId,
      pageUrl: spec.pageUrl,
      title: spec.title,
      filename: spec.filename,
      saveAs: spec.saveAs,
      pipeline: spec.pipeline,
      sourceUrls: spec.sources.map((s) => s.url),
      progress: { status: "queued" },
      incognito: spec.incognito,
      durationS: spec.durationS,
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(spec.downloadId, job);
    this.specs.set(spec.downloadId, spec);
    this.trimFinishedJobs();
    return job;
  }

  private trimFinishedJobs(): void {
    const finished = [...this.jobs.values()].filter((j) => j.ending).sort((a, b) => b.updatedAt - a.updatedAt);
    for (const old of finished.slice(MAX_FINISHED_JOBS)) {
      if (old.hasPartial) void removeOpfsFiles(old.downloadId);
      this.jobs.delete(old.downloadId);
      this.specs.delete(old.downloadId);
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const settings = await getSettings();
      const max = Math.max(1, settings.maxConcurrentDownloads || 1);
      for (;;) {
        const all = [...this.jobs.values()];
        const active = all.filter((j) => !j.ending && j.progress.status !== "queued").length;
        const next = all
          .filter((j) => !j.ending && j.progress.status === "queued")
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!next || active >= max) break;
        await this.launch(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async chooseTransport(spec: DownloadJobSpec): Promise<Transport> {
    const p = spec.pipeline;
    if (p.backend === "sidekick" || p.resolver === "sidekick_ytdlp") return "sidekick";
    if (p.ytdlp) {
      // Found by yt-dlp, so the sidekick is set up: let yt-dlp download it (the bare format URLs
      // are often throttled or expire when fetched by the browser).
      const info = await this.nativeClient.connect().catch(() => null);
      if (info) return "sidekick";
    }
    if (p.resolver === "direct") return p.backend === "wasm" ? "runner" : "browser";
    if (p.backend === "auto") {
      // Prefer ffmpeg for streams when SideKick is set up: it produces a single real MP4.
      const settings = await getSettings();
      if (settings.sidekickEnabled) {
        const info = await this.nativeClient.connect().catch(() => null);
        if (info?.ffmpeg) return "sidekick";
      }
    }
    return "runner";
  }

  private async launch(job: PersistedJob): Promise<void> {
    const spec = this.specs.get(job.downloadId);
    if (!spec) {
      await this.finishJob(job, { kind: "failed", code: "unknown", message: "Download was interrupted" });
      return;
    }
    job.progress = { status: "resolving" };
    job.updatedAt = Date.now();
    this.emitProgress(job);
    try {
      const transport = await this.chooseTransport(spec);
      job.transport = transport;
      this.log(`Starting ${job.downloadId} via ${transport} (${spec.pipeline.resolver} -> ${spec.filename})`);
      if (transport === "browser") await this.launchBrowser(job, spec);
      else if (transport === "runner") await this.launchRunner(job, spec);
      else await this.launchSideKick(job, spec);
      await this.persistQueue();
    } catch (err) {
      const code = err instanceof JobError ? err.code : job.transport === "sidekick" ? "sidekick_unavailable" : "unknown";
      const message = errMessage(err);
      await this.finishJob(
        job,
        /cancel/i.test(message) ? { kind: "user_abort" } : { kind: "failed", code, message }
      );
    }
  }

  private async launchBrowser(job: PersistedJob, spec: DownloadJobSpec): Promise<void> {
    const source = spec.sources[0]!;
    job.dnrRuleId = await this.installDnrRules(spec, [-1]);
    const id = await browser.downloads.download({
      url: source.url,
      filename: spec.filename,
      saveAs: spec.saveAs,
      conflictAction: "uniquify",
      ...(spec.incognito ? { incognito: true } : {})
    });
    job.browserDownloadId = id;
    job.progress = { status: "downloading", percent: null, fetchedBytes: 0, outputDurationS: 0, speedBps: 0, etaS: null };
    this.emitProgress(job);
  }

  private async launchRunner(job: PersistedJob, spec: DownloadJobSpec): Promise<void> {
    const port = await this.ensureRunner();
    const tabIds = this.runnerTabId !== null ? [this.runnerTabId, -1] : [-1];
    job.dnrRuleId = await this.installDnrRules(spec, tabIds);
    this.launchEpoch.set(job.downloadId, this.runnerEpoch);
    port.postMessage({
      v: PROTOCOL_VERSION,
      channel: "service_to_runner",
      type: "start_download",
      downloadId: job.downloadId,
      job: spec
    } satisfies FromServiceToRunner);
  }

  private async launchSideKick(job: PersistedJob, spec: DownloadJobSpec): Promise<void> {
    try {
      await this.nativeClient.connect(true);
    } catch (err) {
      throw new JobError("sidekick_unavailable", errMessage(err));
    }
    const source = spec.sources[0]!;
    job.progress = { status: "downloading", percent: null, fetchedBytes: 0, outputDurationS: 0, speedBps: 0, etaS: null };
    this.emitProgress(job);
    void (async () => {
      try {
        const res = await this.nativeClient.sendCommand(this.sidekickCommand(job, spec, source.url));
        job.outputPath = typeof res.outputPath === "string" ? res.outputPath : spec.filename;
        await this.finishJob(job, { kind: "ok" });
      } catch (err) {
        const aborted = this.abortRequested.has(job.downloadId);
        await this.finishJob(
          job,
          aborted ? { kind: "user_abort" } : { kind: "failed", code: "sidekick_unavailable", message: errMessage(err) }
        );
      }
    })();
  }

  private sidekickCommand(job: PersistedJob, spec: DownloadJobSpec, sourceUrl: string): NativeCommand {
    const yt = spec.pipeline.ytdlp;
    if (yt) {
      const ids = yt.format.split("+");
      const audioOnly = spec.pipeline.mode === "audio_only";
      return {
        id: job.downloadId,
        cmd: "ytdlp_download",
        url: yt.pageUrl,
        // Audio only from a "video+audio" pick: just the audio part.
        format: audioOnly && ids.length > 1 ? ids[ids.length - 1]! : yt.format,
        container: audioOnly || spec.pipeline.container === "keep" ? "" : spec.pipeline.container,
        outputPath: spec.filename
      };
    }
    return {
      id: job.downloadId,
      cmd: "download",
      url: sourceUrl,
      audioUrl: spec.audioTrack?.url,
      outputPath: spec.filename,
      headers: spec.headers,
      mode: spec.pipeline.mode
    };
  }

  // --- progress sources ----------------------------------------------------------------

  private onNativeEvent(ev: NativeEvent): void {
    if (ev.event !== "progress" || typeof ev.id !== "string") return;
    const job = this.jobs.get(ev.id);
    if (!job || job.ending) return;
    const bytes = typeof ev.bytes === "number" ? ev.bytes : 0;
    const outS = typeof ev.out_time_ms === "number" ? ev.out_time_ms / 1_000_000 : 0;
    const speed = typeof ev.speed_bps === "number" ? ev.speed_bps : 0;
    const duration = job.durationS ?? 0;
    // yt-dlp reports bytes of a known total; ffmpeg reports output time of a known duration.
    const totalBytes = typeof ev.total_bytes === "number" && ev.total_bytes > 0 ? ev.total_bytes : 0;
    const percent =
      totalBytes > 0
        ? Math.min(100, Math.round((bytes / totalBytes) * 1000) / 10)
        : duration > 0
          ? Math.min(100, Math.round((outS / duration) * 1000) / 10)
          : null;
    job.bytesWritten = bytes;
    job.progress = {
      status: "downloading",
      percent,
      fetchedBytes: bytes,
      outputDurationS: Math.round(outS),
      speedBps: speed,
      etaS: percent && percent > 0 && speed > 0 ? Math.round((bytes / (percent / 100) - bytes) / speed) : null
    };
    job.updatedAt = Date.now();
    this.schedulePersistQueue();
    this.emitProgress(job);
  }

  /** Called from the top-level downloads.onChanged listener. */
  async onBrowserDownloadChanged(delta: browser.downloads._OnChangedDownloadDelta): Promise<void> {
    const job = [...this.jobs.values()].find(
      (j) => j.transport === "browser" && j.browserDownloadId === delta.id && !j.ending
    );
    if (!job) return;
    if (delta.state?.current || delta.paused || delta.error) await this.refreshBrowserJob(job);
  }

  private async refreshBrowserJob(job: PersistedJob): Promise<void> {
    if (job.browserDownloadId === undefined || job.ending) return;
    const [item] = await browser.downloads.search({ id: job.browserDownloadId }).catch(() => []);
    if (!item) {
      await this.finishJob(job, { kind: "failed", code: "unknown", message: "The browser download disappeared" });
      return;
    }
    job.bytesWritten = item.bytesReceived;
    if (item.state === "complete") {
      job.outputPath = item.filename;
      await this.finishJob(job, { kind: "ok" });
      return;
    }
    if (item.state === "interrupted") {
      const error = item.error ?? "";
      if (error === "USER_CANCELED" || this.abortRequested.has(job.downloadId)) {
        await this.finishJob(job, { kind: "user_abort" });
      } else if (/^SERVER_(FORBIDDEN|UNAUTHORIZED)/.test(error)) {
        await this.finishJob(job, { kind: "failed", code: "source_expired", message: error });
      } else if (error === "SERVER_BAD_CONTENT") {
        await this.finishJob(job, { kind: "http_error", status: 404 });
      } else if (/^FILE_(NO_SPACE|TOO_LARGE)/.test(error)) {
        await this.finishJob(job, { kind: "failed", code: "disk_space", message: error });
      } else {
        await this.finishJob(job, { kind: "failed", code: "network", message: error || "Download interrupted" });
      }
      return;
    }

    if (item.paused) {
      job.progress = { status: "paused" };
    } else {
      const now = Date.now();
      const prev = this.browserSamples.get(item.id);
      let speed = prev?.speed ?? 0;
      if (prev && now > prev.at) {
        const instant = ((item.bytesReceived - prev.bytes) * 1000) / (now - prev.at);
        speed = prev.speed ? Math.round(prev.speed * 0.6 + instant * 0.4) : Math.round(instant);
      }
      this.browserSamples.set(item.id, { at: now, bytes: item.bytesReceived, speed });
      const total = item.totalBytes > 0 ? item.totalBytes : 0;
      const percent = total > 0 ? Math.min(100, Math.round((item.bytesReceived / total) * 1000) / 10) : null;
      job.progress = {
        status: "downloading",
        percent,
        fetchedBytes: item.bytesReceived,
        outputDurationS: 0,
        speedBps: Math.max(0, speed),
        etaS: total > 0 && speed > 0 ? Math.round((total - item.bytesReceived) / speed) : null
      };
    }
    job.updatedAt = Date.now();
    this.schedulePersistQueue();
    this.emitProgress(job);
  }

  /** Refreshes progress of browser-managed downloads (the panel polls while jobs run). */
  async pollBrowserDownloads(): Promise<void> {
    const active = [...this.jobs.values()].filter((j) => j.transport === "browser" && !j.ending);
    await Promise.all(active.map((j) => this.refreshBrowserJob(j)));
  }

  private async handleRunnerMessage(msg: FromRunnerToService): Promise<void> {
    if (!msg || msg.v !== PROTOCOL_VERSION || msg.channel !== "runner_to_service") return;

    switch (msg.type) {
      case "heartbeat":
        return;
      case "runner_hello": {
        const epoch = this.runnerEpoch;
        const running = new Set(msg.activeDownloadIds);
        for (const job of this.jobs.values()) {
          const launchedEarlier = (this.launchEpoch.get(job.downloadId) ?? -1) < epoch;
          if (!job.ending && job.transport === "runner" && launchedEarlier && !running.has(job.downloadId)) {
            await this.finishJob(job, { kind: "failed", code: "unknown", message: "Download was interrupted" });
          }
        }
        const keep = [...this.jobs.values()].filter((j) => !j.ending || j.hasPartial).map((j) => j.downloadId);
        this.postToRunner({ v: PROTOCOL_VERSION, channel: "service_to_runner", type: "cleanup_opfs", keepDownloadIds: keep });
        return;
      }
      case "runner_idle":
        this.closeRunnerIfIdle();
        return;
      case "download_progress": {
        const job = this.jobs.get(msg.downloadId);
        if (!job || job.ending) return;
        job.progress = msg.progress;
        if (msg.completedSegments) job.completedSegments = msg.completedSegments;
        if (msg.bytesWritten !== undefined && msg.bytesWritten > 0) job.bytesWritten = msg.bytesWritten;
        job.updatedAt = Date.now();
        this.schedulePersistQueue();
        this.emitProgress(job);
        return;
      }
      case "download_result": {
        const job = this.jobs.get(msg.downloadId);
        if (!job) return;
        if (msg.bytesWritten !== undefined && msg.bytesWritten > 0) job.bytesWritten = msg.bytesWritten;
        if (msg.browserDownloadId !== undefined) job.browserDownloadId = msg.browserDownloadId;
        if (msg.internal_filename) job.outputPath = msg.internal_filename;
        const wasPartialSave = this.savingPartial.delete(msg.downloadId);
        await this.finishJob(job, msg.ending, {
          hasPartial: Boolean(msg.partial) || (wasPartialSave && msg.ending.kind !== "ok"),
          force: wasPartialSave || this.abortRequested.has(msg.downloadId)
        });
        return;
      }
      case "add_hosts": {
        await this.addReplayHosts(msg.downloadId, Array.isArray(msg.hosts) ? msg.hosts.slice(0, 50) : []);
        this.postToRunner({
          v: PROTOCOL_VERSION,
          channel: "service_to_runner",
          type: "hosts_added",
          downloadId: msg.downloadId,
          requestId: msg.requestId
        });
        return;
      }
      case "request_source_refresh": {
        let newUrl: string | undefined;
        try {
          const probe: FromServiceToInjected = {
            v: PROTOCOL_VERSION,
            channel: "service_to_injected",
            type: "probe_refresh",
            targetUrl: msg.url
          };
          const resp = (await browser.tabs.sendMessage(msg.tabId, probe)) as { candidates?: unknown };
          const candidates = Array.isArray(resp?.candidates) ? resp.candidates : [];
          newUrl = candidates.find((c): c is string => typeof c === "string" && /^https?:\/\//i.test(c));
        } catch {
          // Source tab closed or navigated away
        }
        this.postToRunner({
          v: PROTOCOL_VERSION,
          channel: "service_to_runner",
          type: "source_refreshed",
          downloadId: msg.downloadId,
          newUrl
        });
        return;
      }
    }
  }

  // --- finishing ----------------------------------------------------------------

  private async finishJob(
    job: PersistedJob,
    ending: EndingReason,
    opts: { hasPartial?: boolean; force?: boolean } = {}
  ): Promise<void> {
    if (job.ending && !opts.force) return;
    const firstEnding = !job.ending;
    job.ending = ending;
    job.hasPartial = Boolean(opts.hasPartial);
    if (ending.kind === "ok") job.progress = { status: "saving" };
    job.updatedAt = Date.now();
    this.abortRequested.delete(job.downloadId);
    const timer = this.abortTimers.get(job.downloadId);
    if (timer) clearTimeout(timer);
    this.abortTimers.delete(job.downloadId);
    if (job.browserDownloadId !== undefined) this.browserSamples.delete(job.browserDownloadId);
    await this.removeDnrRules(job);
    await this.persistQueue();

    if (ending.kind !== "failed" || ending.message) {
      this.log(`Finished ${job.downloadId}: ${ending.kind}${ending.kind === "failed" ? ` (${ending.code}: ${ending.message})` : ""}`);
    }

    const settings = await getSettings();
    if (!job.incognito || settings.recordPrivateMedia) {
      let domain = "unknown";
      try {
        domain = new URL(job.pageUrl).hostname;
      } catch {
        // ignore
      }
      const status =
        ending.kind === "ok"
          ? "ok"
          : ending.kind === "user_abort" && !job.hasPartial
            ? "user_abort"
            : ending.kind === "incomplete" || job.hasPartial
              ? "incomplete"
              : "failed";
      if (firstEnding || status === "ok") {
        await addHistoryEntry(
          {
            id: job.downloadId,
            title: job.title,
            pageUrl: job.pageUrl,
            domain,
            filename: job.outputPath ?? job.filename,
            status,
            bytesWritten: job.bytesWritten ?? 0,
            createdAt: job.createdAt,
            finishedAt: Date.now(),
            pipeline: job.pipeline,
            sourceUrl: stripUrlQuery(job.sourceUrls[0] ?? "")
          },
          settings.maxHistoryEntries
        ).catch((err) => this.log(`History write failed: ${errMessage(err)}`));
      }
    }

    this.broadcastToContent({
      v: PROTOCOL_VERSION,
      channel: "service_to_content",
      type: "download_finished",
      downloadId: job.downloadId,
      ending
    });
    void this.pump();
  }

  // --- user controls ----------------------------------------------------------------

  async controlDownload(action: "pause_download" | "resume_download" | "abort_download", downloadId: string): Promise<void> {
    const job = this.jobs.get(downloadId);
    if (!job || job.ending) return;

    if (job.progress.status === "queued" && action === "abort_download") {
      await this.finishJob(job, { kind: "user_abort" });
      return;
    }

    if (job.transport === "browser" && job.browserDownloadId !== undefined) {
      const id = job.browserDownloadId;
      if (action === "pause_download") await browser.downloads.pause(id).catch(() => {});
      else if (action === "resume_download") await browser.downloads.resume(id).catch(() => {});
      else {
        this.abortRequested.add(downloadId);
        await browser.downloads.cancel(id).catch(() => {});
        await this.finishJob(job, { kind: "user_abort" });
        return;
      }
      await this.refreshBrowserJob(job);
      return;
    }

    if (job.transport === "sidekick") {
      if (action === "abort_download") {
        this.abortRequested.add(downloadId);
        await this.nativeClient
          .sendCommand({ id: crypto.randomUUID(), cmd: "abort", target: downloadId }, 5000)
          .catch(() => {});
        this.armAbortFallback(job);
      }
      return;
    }

    if (job.transport === "runner") {
      const sent = this.postToRunner({ v: PROTOCOL_VERSION, channel: "service_to_runner", type: action, downloadId });
      if (action === "abort_download") {
        this.abortRequested.add(downloadId);
        if (!sent) await this.finishJob(job, { kind: "user_abort" });
        else this.armAbortFallback(job);
      } else if (action === "pause_download") {
        job.progress = { status: "paused" };
        this.emitProgress(job);
      }
    }
  }

  private armAbortFallback(job: PersistedJob): void {
    if (this.abortTimers.has(job.downloadId)) return;
    this.abortTimers.set(
      job.downloadId,
      setTimeout(() => void this.finishJob(job, { kind: "user_abort" }), ABORT_FALLBACK_MS)
    );
  }

  async retryDownload(downloadId: string): Promise<{ job?: PersistedJob; error?: string }> {
    const old = this.jobs.get(downloadId);
    if (!old || !old.ending) return { error: "Nothing to retry" };
    if (old.hasPartial) await this.discardPartial(downloadId);

    let result: { job?: PersistedJob; error?: string };
    if (this.registry.findGroupAndVariant(old.groupId, old.variantId)?.variant) {
      result = await this.startDownload({
        groupId: old.groupId,
        variantId: old.variantId,
        mode: old.pipeline.mode,
        container: old.pipeline.container
      });
    } else {
      const previous = this.specs.get(downloadId);
      const settings = await getSettings();
      const spec: DownloadJobSpec = previous
        ? { ...previous, downloadId: `dl_${crypto.randomUUID()}` }
        : {
            downloadId: `dl_${crypto.randomUUID()}`,
            groupId: old.groupId,
            variantId: old.variantId,
            tabId: old.tabId,
            pageUrl: old.pageUrl,
            title: old.title,
            filename: old.filename,
            saveAs: old.saveAs,
            incognito: old.incognito,
            pipeline: old.pipeline,
            sources: old.sourceUrls.map((url) => ({ url })),
            segmentConcurrency: settings.segmentConcurrency,
            durationS: old.durationS
          };
      const job = this.enqueue(spec);
      await this.persistQueue();
      void this.pump();
      result = { job };
    }
    if (result.job) {
      this.jobs.delete(downloadId);
      this.specs.delete(downloadId);
      await this.persistQueue();
    }
    return result;
  }

  async savePartial(downloadId: string): Promise<void> {
    const job = this.jobs.get(downloadId);
    if (!job || !job.hasPartial || this.savingPartial.has(downloadId)) return;
    this.savingPartial.add(downloadId);
    try {
      await this.ensureRunner();
      this.postToRunner({
        v: PROTOCOL_VERSION,
        channel: "service_to_runner",
        type: "save_partial",
        downloadId,
        filename: job.outputPath ?? job.filename,
        saveAs: job.saveAs
      });
    } catch (err) {
      this.savingPartial.delete(downloadId);
      this.log(`Save partial failed: ${errMessage(err)}`);
    }
  }

  async discardPartial(downloadId: string): Promise<void> {
    const job = this.jobs.get(downloadId);
    if (!job) return;
    await removeOpfsFiles(downloadId);
    job.hasPartial = false;
    job.updatedAt = Date.now();
    await this.persistQueue();
    this.broadcastToContent({
      v: PROTOCOL_VERSION,
      channel: "service_to_content",
      type: "download_finished",
      downloadId,
      ending: job.ending ?? { kind: "user_abort" }
    });
  }

  async showInFolder(downloadId: string): Promise<void> {
    const job = this.jobs.get(downloadId);
    if (!job) return;
    if (job.browserDownloadId !== undefined && job.transport !== "sidekick") {
      await browser.downloads.show(job.browserDownloadId);
      return;
    }
    if (job.outputPath || job.filename) {
      await this.nativeClient.connect(true);
      await this.nativeClient.sendCommand(
        { id: crypto.randomUUID(), cmd: "reveal_file", outputPath: job.outputPath ?? job.filename },
        10_000
      );
    }
  }

  async removeJob(downloadId: string): Promise<void> {
    const job = this.jobs.get(downloadId);
    if (!job || !job.ending) return;
    if (job.hasPartial) await removeOpfsFiles(downloadId);
    this.jobs.delete(downloadId);
    this.specs.delete(downloadId);
    await this.persistQueue();
  }

  async clearFinishedJobs(): Promise<void> {
    let changed = false;
    for (const [id, job] of this.jobs.entries()) {
      if (job.ending) {
        if (job.hasPartial) await removeOpfsFiles(id);
        this.jobs.delete(id);
        this.specs.delete(id);
        changed = true;
      }
    }
    if (changed) await this.persistQueue();
  }

  getJobs(): PersistedJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  hasActiveJobs(): boolean {
    return [...this.jobs.values()].some((j) => !j.ending);
  }

  getDiagnostics(): string {
    const manifest = browser.runtime.getManifest();
    const sidekick = this.nativeClient.getStatus();
    const safeJobs = this.getJobs().map((j) => ({
      downloadId: j.downloadId,
      transport: j.transport,
      resolver: j.pipeline.resolver,
      mode: j.pipeline.mode,
      container: j.pipeline.container,
      backend: j.pipeline.backend,
      progress: j.progress.status,
      ending: j.ending,
      hasPartial: j.hasPartial,
      sourceUrl: stripUrlQuery(j.sourceUrls[0] ?? "")
    }));
    return JSON.stringify(
      {
        version: manifest.version,
        userAgent: navigator.userAgent,
        sidekick: { connected: sidekick.connected, version: sidekick.info?.version, ffmpeg: sidekick.info?.ffmpeg?.version, error: sidekick.error },
        jobs: safeJobs,
        logs: this.debugLog.map((l) => l.replace(/https?:\/\/[^\s"')]+/g, (u) => stripUrlQuery(u)))
      },
      null,
      2
    );
  }
}

export type { ProgressState };
