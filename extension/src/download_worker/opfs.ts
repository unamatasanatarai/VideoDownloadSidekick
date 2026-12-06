export const OPFS_PREFIX = "vds_job_";

/** "mux" is the remux output while it is being written; it replaces "main" when done. */
export type OpfsTrack = "main" | "audio" | "mux";

export async function checkStoragePreflight(expectedBytes: number): Promise<boolean> {
  if (expectedBytes <= 0) return true;
  if (!navigator.storage?.estimate) return true;
  try {
    const est = await navigator.storage.estimate();
    if (est.quota !== undefined && est.usage !== undefined) {
      const available = est.quota - est.usage;
      // OPFS temp + final download momentarily doubles disk use
      return available >= expectedBytes * 2;
    }
  } catch {
    // Ignore estimate errors
  }
  return true;
}

export async function getOpfsRoot(): Promise<FileSystemDirectoryHandle> {
  return navigator.storage.getDirectory();
}

export function opfsFilenameForJob(downloadId: string, track: OpfsTrack = "main"): string {
  return `${OPFS_PREFIX}${downloadId}${track === "main" ? "" : `.${track}`}.bin`;
}

export function downloadIdFromOpfsName(name: string): string | null {
  if (!name.startsWith(OPFS_PREFIX) || !name.endsWith(".bin")) return null;
  return name.slice(OPFS_PREFIX.length).replace(/(\.audio|\.mux)?\.bin$/, "");
}

/** Deletes temp files that do not belong to any download id in `keep`. */
export async function cleanupOrphanedOpfsFiles(keep: Set<string>): Promise<void> {
  try {
    const root = await getOpfsRoot();
    const names: string[] = [];
    for await (const name of root.keys()) {
      if (typeof name === "string") names.push(name);
    }
    for (const name of names) {
      const id = downloadIdFromOpfsName(name);
      if (id && !keep.has(id)) {
        await root.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // OPFS may not be available in all contexts
  }
}

export async function removeOpfsFiles(downloadId: string): Promise<void> {
  const root = await getOpfsRoot().catch(() => null);
  if (!root) return;
  for (const track of ["main", "audio", "mux"] as const) {
    await root.removeEntry(opfsFilenameForJob(downloadId, track)).catch(() => {});
  }
}

export async function getOpfsFile(downloadId: string, track: OpfsTrack = "main"): Promise<File | null> {
  try {
    const root = await getOpfsRoot();
    const handle = await root.getFileHandle(opfsFilenameForJob(downloadId, track));
    const file = await handle.getFile();
    return file.size > 0 ? file : null;
  } catch {
    return null;
  }
}

/**
 * Moves a job's finished remux output over its main file and drops the audio file it was merged from.
 * Uses FileSystemHandle.move() where available, else copies in chunks.
 */
export async function promoteMuxFile(downloadId: string): Promise<void> {
  const root = await getOpfsRoot();
  await replaceMainWithMux(root, downloadId);
  await root.removeEntry(opfsFilenameForJob(downloadId, "audio")).catch(() => {});
}

async function replaceMainWithMux(root: FileSystemDirectoryHandle, downloadId: string): Promise<void> {
  const muxName = opfsFilenameForJob(downloadId, "mux");
  const mainName = opfsFilenameForJob(downloadId, "main");
  const mux = await root.getFileHandle(muxName);
  const movable = mux as FileSystemFileHandle & { move?: (name: string) => Promise<void> };
  if (typeof movable.move === "function") {
    await root.removeEntry(mainName).catch(() => {});
    try {
      await movable.move(mainName);
      return;
    } catch {
      // fall through to copying
    }
  }
  const src = await mux.getFile();
  const dst = await (await root.getFileHandle(mainName, { create: true })).createSyncAccessHandle();
  try {
    dst.truncate(0);
    const chunk = 8 << 20;
    for (let at = 0; at < src.size; at += chunk) {
      const data = new Uint8Array(await src.slice(at, at + chunk).arrayBuffer());
      let done = 0;
      while (done < data.byteLength) {
        const n = dst.write(data.subarray(done), { at: at + done });
        if (n <= 0) throw new DOMException("Browser storage refused the write", "QuotaExceededError");
        done += n;
      }
    }
    dst.flush();
  } finally {
    dst.close();
  }
  await root.removeEntry(muxName).catch(() => {});
}
