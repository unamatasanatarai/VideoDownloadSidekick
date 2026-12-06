// Finds a stream's playlist when the sniffer only saw its segments: players often load the
// playlist from a URL with no .m3u8/.mpd extension and a generic content type (text/plain,
// application/octet-stream), so it is not recognized as one. When segments arrive and the tab
// has no known playlist, the tab's recent small GET responses are fetched again and checked by
// content.

export interface PlaylistCandidate {
  url: string;
  time: number;
  headers: Record<string, string>;
}

const MAX_CANDIDATES_PER_TAB = 40;
const MAX_CANDIDATE_BYTES = 2 * 1024 * 1024;
const MAX_PROBES_PER_RUN = 8;
const RUN_COOLDOWN_MS = 10_000;

/** Content types a playlist could hide behind. Media, images, pages, scripts and styles never qualify. */
export function isPlaylistCandidate(method: string, contentType: string, length: number | undefined): boolean {
  if (method.toUpperCase() !== "GET") return false;
  if (length !== undefined && (length <= 0 || length > MAX_CANDIDATE_BYTES)) return false;
  const ct = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct === "" || ct === "application/octet-stream" || ct === "binary/octet-stream") return true;
  if (ct === "text/plain" || ct === "application/xml" || ct === "text/xml" || ct === "application/x-mpegurl") return true;
  // A plain-text answer with an unusual subtype (e.g. "text/x-whatever"), but not documents/code.
  return ct.startsWith("text/") && !/^text\/(html|css|javascript|ecmascript|csv|calendar|vtt|markdown)$/.test(ct);
}

export class PlaylistDiscovery {
  private recent = new Map<number, PlaylistCandidate[]>();
  private probed = new Map<number, Set<string>>();
  private lastRun = new Map<number, number>();

  note(tabId: number, url: string, headers: Record<string, string>): void {
    if (!/^https?:\/\//i.test(url)) return;
    const list = this.recent.get(tabId) ?? [];
    const i = list.findIndex((c) => c.url === url);
    if (i >= 0) list.splice(i, 1);
    list.push({ url, time: Date.now(), headers });
    if (list.length > MAX_CANDIDATES_PER_TAB) list.shift();
    this.recent.set(tabId, list);
  }

  /**
   * Candidates to check for segmentUrl's playlist, best first (same host, then newest), or none
   * while a recent run for this tab is cooling down.
   */
  take(tabId: number, segmentUrl: string, now = Date.now()): PlaylistCandidate[] {
    if (now - (this.lastRun.get(tabId) ?? 0) < RUN_COOLDOWN_MS) return [];
    let host = "";
    try {
      host = new URL(segmentUrl).hostname;
    } catch {
      // keep ""
    }
    const probed = this.probed.get(tabId) ?? new Set<string>();
    // The list is in arrival order, so a later index is newer (timestamps can tie).
    const picks = (this.recent.get(tabId) ?? [])
      .map((c, i) => ({ c, i, same: sameHost(c.url, host) ? 1 : 0 }))
      .filter(({ c }) => !probed.has(c.url) && c.url !== segmentUrl)
      .sort((a, b) => b.same - a.same || b.i - a.i)
      .map(({ c }) => c)
      .slice(0, MAX_PROBES_PER_RUN);
    if (picks.length === 0) return [];
    this.lastRun.set(tabId, now);
    for (const c of picks) probed.add(c.url);
    this.probed.set(tabId, probed);
    return picks;
  }

  clearTab(tabId: number): void {
    this.recent.delete(tabId);
    this.probed.delete(tabId);
    this.lastRun.delete(tabId);
  }
}

function sameHost(url: string, host: string): boolean {
  if (!host) return false;
  try {
    return new URL(url).hostname === host;
  } catch {
    return false;
  }
}
