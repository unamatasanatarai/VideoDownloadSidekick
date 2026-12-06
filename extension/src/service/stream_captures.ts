// Player streams recorded in pages from their MediaSource buffers (see the recorder in
// injected/main_untrusted.ts). The bytes stay in the page; this only tracks what exists, per tab,
// so the panel can list them and ask the page to save one.

import type { StreamCapture } from "../shared/types.js";

/** Below this a recording is a player warming up (init segments, a first chunk): not listed. */
export const MIN_CAPTURE_BYTES = 256 * 1024;

export interface CaptureReport {
  captureId: string;
  size: number;
  tracks?: string;
  truncated?: boolean;
  duration?: number;
}

export class StreamCaptures {
  private byTab = new Map<number, Map<string, StreamCapture>>();

  /** Applies a page report; true when the listed captures changed. */
  update(tabId: number, frameId: number, title: string, r: CaptureReport, now = Date.now()): boolean {
    const key = `${tabId}:${frameId}:${r.captureId}`;
    const tab = this.byTab.get(tabId) ?? new Map<string, StreamCapture>();
    if (r.size <= 0) {
      const had = tab.delete(key);
      if (tab.size === 0) this.byTab.delete(tabId);
      return had;
    }
    const prev = tab.get(key);
    const tracks = r.tracks ? r.tracks.split("|").filter(Boolean).slice(0, 8) : (prev?.tracks ?? []);
    tab.set(key, {
      key,
      tabId,
      frameId,
      captureId: r.captureId,
      title: title || prev?.title || "Player stream",
      bytes: r.size,
      tracks,
      duration: r.duration ?? prev?.duration,
      truncated: Boolean(r.truncated),
      updatedAt: now
    });
    this.byTab.set(tabId, tab);
    return true;
  }

  /** Captures worth listing for a tab, newest first. */
  list(tabId: number): StreamCapture[] {
    return [...(this.byTab.get(tabId)?.values() ?? [])]
      .filter((c) => c.bytes >= MIN_CAPTURE_BYTES)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(key: string): StreamCapture | undefined {
    const tabId = Number(key.split(":")[0]);
    return Number.isInteger(tabId) ? this.byTab.get(tabId)?.get(key) : undefined;
  }

  clearTab(tabId: number): void {
    this.byTab.delete(tabId);
  }
}
