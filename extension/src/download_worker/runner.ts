import {
  PROTOCOL_VERSION,
  type DownloadJobSpec,
  type FromRunnerToService,
  type FromServiceToRunner
} from "../shared/types.js";
import { cleanupOrphanedOpfsFiles, getOpfsFile, removeOpfsFiles } from "./opfs.js";
import type { WorkerInMessage, WorkerOutMessage } from "./worker.js";

const worker = new Worker(browser.runtime.getURL("download_worker/worker.js"), { type: "module" });

const activeJobs = new Map<string, DownloadJobSpec>();
/** Browser downloads that still read from a blob URL backed by an OPFS temp file. */
const pendingSaves = new Map<number, { downloadId: string; blobUrl: string }>();
/** Jobs still issuing their saves (main, then audio): their OPFS files must outlive the first save. */
const issuingSaves = new Set<string>();

/** Deletes a job's OPFS data once every save of it has been issued and has finished. */
function releaseIfSaved(downloadId: string): void {
  if (issuingSaves.has(downloadId)) return;
  if ([...pendingSaves.values()].some((s) => s.downloadId === downloadId)) return;
  void removeOpfsFiles(downloadId);
}

let port: browser.runtime.Port | null = null;
const outbox: FromRunnerToService[] = [];

function send(msg: FromRunnerToService): void {
  if (port) {
    try {
      port.postMessage(msg);
      return;
    } catch {
      port = null;
    }
  }
  if (msg.type !== "download_progress" && msg.type !== "heartbeat") outbox.push(msg);
}

function connect(): void {
  try {
    port = browser.runtime.connect({ name: "vds_runner" });
  } catch {
    port = null;
    setTimeout(connect, 1000);
    return;
  }
  port.onMessage.addListener((raw: unknown) => void onServiceMessage(raw as FromServiceToRunner));
  port.onDisconnect.addListener(() => {
    port = null;
    // The event page may have been suspended or restarted: reconnect and replay.
    setTimeout(connect, 500);
  });
  port.postMessage({
    v: PROTOCOL_VERSION,
    channel: "runner_to_service",
    type: "runner_hello",
    activeDownloadIds: [...activeJobs.keys()]
  } satisfies FromRunnerToService);
  for (const msg of outbox.splice(0)) port.postMessage(msg);
  maybeIdle();
}

function msg<T extends FromRunnerToService["type"]>(
  type: T,
  fields: Omit<Extract<FromRunnerToService, { type: T }>, "v" | "channel" | "type">
): FromRunnerToService {
  return { v: PROTOCOL_VERSION, channel: "runner_to_service", type, ...fields } as FromRunnerToService;
}

function maybeIdle(): void {
  if (activeJobs.size === 0 && pendingSaves.size === 0) send(msg("runner_idle", {}));
}

function withExtension(filename: string, ext: string | undefined, suffix = ""): string {
  if (!ext) return suffix ? filename.replace(/(\.[^./]+)?$/, `${suffix}$1`) : filename;
  const base = filename.replace(/\.[^./]+$/, "");
  return `${base}${suffix}.${ext}`;
}

// Saves run one at a time: Firefox's "uniquify" picks names per call, so two simultaneous saves
// of "Video.mp4" can both resolve to the same path and one overwrites the other.
let saveChain: Promise<unknown> = Promise.resolve();

function saveTrack(
  downloadId: string,
  track: "main" | "audio",
  filename: string,
  saveAs: boolean,
  incognito: boolean | undefined
): Promise<number | null> {
  const run = saveChain.then(() => saveTrackNow(downloadId, track, filename, saveAs, incognito));
  saveChain = run.catch(() => undefined);
  return run;
}

/** The name the browser actually gave a saved file (after uniquify / Save As), relative to `requested`'s folder. */
async function finalName(browserDownloadId: number, requested: string): Promise<string> {
  try {
    const [item] = await browser.downloads.search({ id: browserDownloadId });
    const base = item?.filename?.split(/[\\/]/).pop();
    if (!base) return requested;
    const dir = requested.includes("/") ? requested.slice(0, requested.lastIndexOf("/") + 1) : "";
    return dir + base;
  } catch {
    return requested;
  }
}

/** Audio sidecar name that matches the saved video, e.g. "Clip (1).mp4" -> "Clip (1).audio.m4a". */
async function audioName(mainId: number | null, requested: string, audioExt: string | undefined): Promise<string> {
  const main = mainId === null ? requested : await finalName(mainId, requested);
  return withExtension(main, audioExt, ".audio");
}

async function saveTrackNow(
  downloadId: string,
  track: "main" | "audio",
  filename: string,
  saveAs: boolean,
  incognito: boolean | undefined
): Promise<number | null> {
  const file = await getOpfsFile(downloadId, track);
  if (!file) return null;
  const blobUrl = URL.createObjectURL(file);
  try {
    const id = await browser.downloads.download({
      url: blobUrl,
      filename,
      saveAs,
      conflictAction: "uniquify",
      ...(incognito ? { incognito: true } : {})
    });
    pendingSaves.set(id, { downloadId, blobUrl });
    return id;
  } catch (err) {
    URL.revokeObjectURL(blobUrl);
    throw err;
  }
}

async function onServiceMessage(m: FromServiceToRunner): Promise<void> {
  if (!m || m.v !== PROTOCOL_VERSION || m.channel !== "service_to_runner") return;
  switch (m.type) {
    case "start_download":
      if (activeJobs.has(m.downloadId)) return;
      activeJobs.set(m.downloadId, m.job);
      worker.postMessage({ type: "start", job: m.job } satisfies WorkerInMessage);
      break;
    case "pause_download":
      worker.postMessage({ type: "pause", downloadId: m.downloadId } satisfies WorkerInMessage);
      break;
    case "resume_download":
      worker.postMessage({ type: "resume", downloadId: m.downloadId } satisfies WorkerInMessage);
      break;
    case "abort_download":
      worker.postMessage({ type: "abort", downloadId: m.downloadId } satisfies WorkerInMessage);
      break;
    case "source_refreshed":
      worker.postMessage({ type: "source_refreshed", downloadId: m.downloadId, newUrl: m.newUrl } satisfies WorkerInMessage);
      break;
    case "hosts_added":
      worker.postMessage({ type: "hosts_added", downloadId: m.downloadId, requestId: m.requestId } satisfies WorkerInMessage);
      break;
    case "save_partial": {
      let ending: FromRunnerToService;
      issuingSaves.add(m.downloadId);
      try {
        const id = await saveTrack(m.downloadId, "main", m.filename, m.saveAs, false);
        await saveTrack(m.downloadId, "audio", await audioName(id, m.filename, undefined), m.saveAs, false);
        ending = msg("download_result", {
          downloadId: m.downloadId,
          ending: id === null ? { kind: "failed", code: "unknown", message: "Partial file no longer exists" } : { kind: "ok" },
          browserDownloadId: id ?? undefined,
          internal_filename: m.filename
        });
      } catch (err) {
        ending = msg("download_result", {
          downloadId: m.downloadId,
          ending: { kind: "failed", code: "unknown", message: String(err) }
        });
      }
      issuingSaves.delete(m.downloadId);
      if (ending.type === "download_result" && ending.ending.kind === "ok") releaseIfSaved(m.downloadId);
      send(ending);
      maybeIdle();
      break;
    }
    case "discard_partial":
      await removeOpfsFiles(m.downloadId);
      maybeIdle();
      break;
    case "cleanup_opfs": {
      const keep = new Set([...m.keepDownloadIds, ...activeJobs.keys()]);
      for (const save of pendingSaves.values()) keep.add(save.downloadId);
      for (const id of issuingSaves) keep.add(id);
      await cleanupOrphanedOpfsFiles(keep);
      break;
    }
  }
}

worker.addEventListener("message", (ev: MessageEvent<WorkerOutMessage>) => {
  const out = ev.data;
  if (!out) return;
  if (out.type === "progress") {
    send(msg("download_progress", { downloadId: out.downloadId, progress: out.progress, bytesWritten: out.bytesWritten }));
  } else if (out.type === "add_hosts") {
    send(msg("add_hosts", { downloadId: out.downloadId, requestId: out.requestId, hosts: out.hosts }));
  } else if (out.type === "request_source_refresh") {
    send(msg("request_source_refresh", { downloadId: out.downloadId, tabId: out.tabId, url: out.url }));
  } else if (out.type === "result") {
    void finishJob(out);
  }
});

async function finishJob(out: Extract<WorkerOutMessage, { type: "result" }>): Promise<void> {
  const job = activeJobs.get(out.downloadId);
  try {
    if (out.ending.kind === "ok" && job) {
      send(msg("download_progress", { downloadId: out.downloadId, progress: { status: "saving" }, bytesWritten: out.bytesWritten }));
      const filename = withExtension(job.filename, out.outputExt);
      issuingSaves.add(out.downloadId);
      try {
        const id = await saveTrack(out.downloadId, "main", filename, job.saveAs, job.incognito);
        if (id === null) throw new Error("Downloaded file is missing from browser storage");
        if (out.audioExt) {
          await saveTrack(out.downloadId, "audio", await audioName(id, filename, out.audioExt), job.saveAs, job.incognito);
        }
        send(msg("download_result", {
          downloadId: out.downloadId,
          ending: out.ending,
          bytesWritten: out.bytesWritten,
          browserDownloadId: id,
          internal_filename: await finalName(id, filename)
        }));
        issuingSaves.delete(out.downloadId);
        releaseIfSaved(out.downloadId);
      } catch (err) {
        issuingSaves.delete(out.downloadId);
        // e.g. the user cancelled the Save As dialog: keep the data as a partial so it can be saved again.
        send(msg("download_result", {
          downloadId: out.downloadId,
          ending: { kind: "failed", code: "unknown", message: err instanceof Error ? err.message : String(err) },
          bytesWritten: out.bytesWritten,
          partial: { internal_filename: filename, internal_bloburl: "" }
        }));
      }
      return;
    }

    send(msg("download_result", {
      downloadId: out.downloadId,
      ending: out.ending,
      bytesWritten: out.bytesWritten,
      partial: out.hasPartial && job
        ? { internal_filename: withExtension(job.filename, out.outputExt), internal_bloburl: "" }
        : undefined
    }));
  } finally {
    activeJobs.delete(out.downloadId);
    maybeIdle();
  }
}

browser.downloads.onChanged.addListener((delta) => {
  const entry = pendingSaves.get(delta.id);
  if (!entry) return;
  const state = delta.state?.current;
  if (state !== "complete" && state !== "interrupted") return;
  URL.revokeObjectURL(entry.blobUrl);
  pendingSaves.delete(delta.id);
  releaseIfSaved(entry.downloadId);
  maybeIdle();
});

// Keep the event page awake while work is in flight (MV3 event pages suspend when idle).
setInterval(() => {
  if (activeJobs.size > 0 || pendingSaves.size > 0) send(msg("heartbeat", {}));
}, 20_000);

connect();
