import { PROTOCOL_VERSION, type FromContentToService, type UserSettings } from "../shared/types.js";
import { validateInjectedMessage } from "../shared/validators.js";
import {
  DEFAULT_SETTINGS,
  addToBlacklist,
  getBlacklist,
  getSessionTabMedia,
  getSettings,
  runMigrations
} from "../shared/storage.js";
import { HeaderLRU, classifyMediaResponse, isSegmentResponse, pickReplayHeaders } from "./sniffer.js";
import { MediaRegistry, type ExtractedVariantInput } from "./registry.js";
import { NativeClient } from "./native_client.js";
import { DownloadCoordinator } from "./coordinator.js";
import { fetchManifest, fetchManifestProbe } from "./manifest_probe.js";
import { PlaylistDiscovery, isPlaylistCandidate } from "./playlist_discovery.js";
import { withReplayHeaders } from "./header_replay.js";
import { StreamCaptures } from "./stream_captures.js";
import { sanitizeSegment } from "../shared/sanitizer.js";

const streamCaptures = new StreamCaptures();

const playlistDiscovery = new PlaylistDiscovery();

/**
 * The tab plays segments but no playlist is known: re-check its recent small responses by
 * content and adopt the first that is an HLS/DASH playlist.
 */
async function discoverPlaylist(tabId: number, segmentUrl: string, pageUrl: string | undefined, pageTitle: string): Promise<void> {
  for (const c of playlistDiscovery.take(tabId, segmentUrl)) {
    if (registry.tabHasStream(tabId)) return; // found meanwhile (sniffer or page hook)
    const found = await withReplayHeaders(c.url, c.headers, () => fetchManifest(c.url, "auto"));
    if (!found) continue;
    const result = registry.addNetworkDetection(
      {
        url: c.url,
        contentType: found.kind === "hls" ? "application/vnd.apple.mpegurl" : "application/dash+xml",
        extension: "mp4",
        kind: found.kind,
        isRange: false,
        hasVideo: true,
        hasAudio: true,
        tabId,
        pageUrl,
        requestHeaders: c.headers
      },
      pageTitle
    );
    if (result) registry.applyManifestProbe(tabId, c.url, found.probe);
    scheduleTabUpdate(tabId);
    coordinator.log(`Found the playlist for ${tabId} by content: ${c.url}`);
    return;
  }
}
import { audioOnlyVariant, effectiveAction, preferredVariant } from "../shared/actions.js";

const headerLru = new HeaderLRU();
const registry = new MediaRegistry();
const nativeClient = new NativeClient();
const coordinator = new DownloadCoordinator(registry, nativeClient);

const INJECTED_SCRIPT_IDS = ["vds-main-untrusted", "vds-isolated-bridge"];
const EXTENSION_ORIGIN = browser.runtime.getURL("");

// Settings and blacklist are read on every network response: keep them in memory.
let settingsCache: UserSettings = { ...DEFAULT_SETTINGS };
let blacklistCache: string[] = [];

async function ensureContentScriptsRegistered(): Promise<void> {
  try {
    const existing = await browser.scripting.getRegisteredContentScripts({ ids: INJECTED_SCRIPT_IDS });
    const existingIds = new Set(existing.map((s) => s.id));
    const toRegister: browser.scripting.RegisteredContentScript[] = [];
    if (!existingIds.has("vds-main-untrusted")) {
      toRegister.push({
        id: "vds-main-untrusted",
        js: ["injected/main_untrusted.js"],
        matches: ["<all_urls>"],
        allFrames: true,
        runAt: "document_start",
        persistAcrossSessions: true,
        world: "MAIN"
      });
    }
    if (!existingIds.has("vds-isolated-bridge")) {
      toRegister.push({
        id: "vds-isolated-bridge",
        js: ["injected/bridge.js"],
        matches: ["<all_urls>"],
        allFrames: true,
        runAt: "document_start",
        persistAcrossSessions: true,
        world: "ISOLATED"
      });
    }
    if (toRegister.length > 0) await browser.scripting.registerContentScripts(toRegister);
  } catch (err) {
    coordinator.log(`Failed to register content scripts: ${String(err)}`);
  }
}

function createContextMenus(): void {
  browser.contextMenus.removeAll().then(() => {
    browser.contextMenus.create({
      id: "vds-download-media",
      title: "Download this video/audio",
      contexts: ["video", "audio"]
    });
    browser.contextMenus.create({
      id: "vds-download-link",
      title: "Download linked media",
      contexts: ["link"],
      targetUrlPatterns: ["mp4", "m4v", "webm", "mkv", "mov", "mp3", "m4a", "ogg", "opus", "flac", "wav", "m3u8", "mpd"].flatMap(
        (ext) => [`*://*/*.${ext}`, `*://*/*.${ext}?*`]
      )
    });
  }).catch(() => {});
}

const badgeTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** Debounced: a page can produce dozens of detections per second. */
function scheduleTabUpdate(tabId: number): void {
  if (tabId < 0 || badgeTimers.has(tabId)) return;
  badgeTimers.set(
    tabId,
    setTimeout(() => {
      badgeTimers.delete(tabId);
      void updateActionBadge(tabId);
    }, 150)
  );
}

async function updateActionBadge(tabId: number): Promise<void> {
  if (tabId < 0) return;
  const groups = registry.getTabGroups(tabId);
  const count = groups.length + streamCaptures.list(tabId).length;
  try {
    await browser.action.setBadgeText({ tabId, text: count > 0 ? String(count) : "" });
    await browser.action.setIcon({
      tabId,
      path:
        count > 0
          ? { 16: "bitmaps/logo-16.png", 32: "bitmaps/logo-32.png" }
          : { 16: "bitmaps/logo-16-grey.png", 32: "bitmaps/logo-32-grey.png" }
    });
  } catch {
    // Tab may have been closed
  }
  coordinator.broadcastToContent({
    v: PROTOCOL_VERSION,
    channel: "service_to_content",
    type: "media_updated",
    tabId,
    groups
  });
}

async function probeManifest(
  tabId: number,
  url: string,
  kind: "hls" | "dash",
  requestHeaders?: Record<string, string>
): Promise<void> {
  // Same Referer/Origin as the player sent: CDNs that check them would otherwise refuse the probe.
  const probe = await withReplayHeaders(url, requestHeaders, () => fetchManifestProbe(url, kind));
  if (probe && registry.applyManifestProbe(tabId, url, probe)) scheduleTabUpdate(tabId);
}

function isBlacklisted(url: string, pageUrl?: string): boolean {
  if (blacklistCache.length === 0) return false;
  let hosts: string[] = [];
  try {
    hosts = [new URL(url).hostname, ...(pageUrl ? [new URL(pageUrl).hostname] : [])];
  } catch {
    // ignore
  }
  return blacklistCache.some((pat) => {
    if (!pat) return false;
    if (hosts.some((h) => h === pat || h.endsWith(`.${pat}`))) return true;
    return url.includes(pat) || Boolean(pageUrl?.includes(pat));
  });
}

async function initialize(): Promise<void> {
  await runMigrations();
  settingsCache = await getSettings();
  blacklistCache = await getBlacklist();
  registry.hydrate(await getSessionTabMedia());
  await coordinator.init();
  await ensureContentScriptsRegistered();
}

const initPromise = initialize().catch((err) => {
  coordinator.log(`Initialization failed: ${String(err)}`);
});

nativeClient.onStatusChange((status) => {
  coordinator.broadcastToContent({
    v: PROTOCOL_VERSION,
    channel: "service_to_content",
    type: "sidekick_status",
    connected: status.connected,
    info: status.info,
    error: status.error
  });
});

// --- Synchronous top-level listeners (MV3 event page requirement) ---

browser.runtime.onInstalled.addListener((details) => {
  createContextMenus();
  void initPromise.then(ensureContentScriptsRegistered);
  if (details.reason === "install") {
    void browser.tabs.create({ url: browser.runtime.getURL("content/onboarding.html") });
  }
});

browser.runtime.onStartup.addListener(() => {
  void initPromise;
});

// The UI is a sidebar only: the toolbar button toggles it. This must run synchronously
// inside the user-input handler, so nothing is awaited before it.
browser.action.onClicked.addListener(() => {
  void browser.sidebarAction.toggle();
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.settings) settingsCache = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue ?? {}) };
  if (changes.blacklist) blacklistCache = Array.isArray(changes.blacklist.newValue) ? changes.blacklist.newValue : [];
});

browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers: Record<string, string> = {};
    for (const h of details.requestHeaders ?? []) {
      const name = h.name.toLowerCase();
      if (h.value && (name === "range" || name === "referer" || name === "origin" || name === "user-agent")) {
        headers[h.name] = h.value;
      }
    }
    headerLru.set(details.requestId, { url: details.url, headers, timestamp: Date.now() });
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders"]
);

// onResponseStarted (not onHeadersReceived) so responses served from the HTTP cache are seen too:
// revisiting a page must still list its media.
browser.webRequest.onResponseStarted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const cached = headerLru.get(details.requestId);
    headerLru.delete(details.requestId);
    if (details.statusCode !== 200 && details.statusCode !== 206) return;

    void (async () => {
      await initPromise;
      if (details.incognito && !settingsCache.recordPrivateMedia) return;

      const respHeaders: Record<string, string> = {};
      for (const h of details.responseHeaders ?? []) {
        if (h.name && h.value) respHeaders[h.name.toLowerCase()] = h.value;
      }
      const contentLength = respHeaders["content-length"] ? Number(respHeaders["content-length"]) : undefined;
      const rangeReq = Object.entries(cached?.headers ?? {}).find(([k]) => k.toLowerCase() === "range")?.[1];

      const classified = classifyMediaResponse(
        details.url,
        respHeaders["content-type"] ?? "",
        details.statusCode,
        Number.isFinite(contentLength) ? contentLength : undefined,
        respHeaders["content-range"],
        rangeReq,
        // Whatever a <video>/<audio> element loads itself is a real file, however small.
        details.type === "media" ? 0 : settingsCache.minSizeBytes,
        { contentDisposition: respHeaders["content-disposition"], fromMediaElement: details.type === "media" }
      );
      if (!classified) {
        if (details.method && isPlaylistCandidate(details.method, respHeaders["content-type"] ?? "", Number.isFinite(contentLength) ? contentLength : undefined)) {
          playlistDiscovery.note(
            details.tabId,
            details.url,
            pickReplayHeaders(cached?.headers ?? (details.documentUrl ? { Referer: details.documentUrl } : undefined))
          );
        } else if (isSegmentResponse(details.url, respHeaders["content-type"] ?? "") && !registry.tabHasStream(details.tabId)) {
          let title = "Untitled Media";
          let page = details.documentUrl || details.originUrl;
          try {
            const tab = await browser.tabs.get(details.tabId);
            title = tab.title || title;
            page = tab.url || page;
          } catch {
            return;
          }
          if (!isBlacklisted(details.url, page)) void discoverPlaylist(details.tabId, details.url, page, title);
        }
        return;
      }

      let pageUrl = details.documentUrl || details.originUrl || details.url;
      let pageTitle = "Untitled Media";
      try {
        const tab = await browser.tabs.get(details.tabId);
        if (tab.url) pageUrl = tab.url;
        if (tab.title) pageTitle = tab.title;
      } catch {
        return; // tab is gone
      }
      if (isBlacklisted(details.url, pageUrl)) return;

      // Cache hits skip onBeforeSendHeaders: fall back to the requesting document as Referer.
      const requestHeaders = pickReplayHeaders(
        cached?.headers ?? (details.documentUrl ? { Referer: details.documentUrl } : undefined)
      );
      const result = registry.addNetworkDetection(
        {
          ...classified,
          tabId: details.tabId,
          pageUrl,
          cookieStoreId: details.cookieStoreId,
          incognito: details.incognito,
          fromMediaElement: details.type === "media",
          requestHeaders
        },
        pageTitle
      );
      if (!result) return;
      scheduleTabUpdate(details.tabId);
      if (result.isNewVariant && (classified.kind === "hls" || classified.kind === "dash")) {
        void probeManifest(details.tabId, details.url, classified.kind, requestHeaders);
      }
    })();
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

browser.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  void initPromise.then(() => {
    registry.clearTab(details.tabId);
    playlistDiscovery.clearTab(details.tabId);
    streamCaptures.clearTab(details.tabId);
    scheduleTabUpdate(details.tabId);
  });
});

browser.tabs.onRemoved.addListener((tabId) => {
  void initPromise.then(() => {
    registry.clearTab(tabId);
    playlistDiscovery.clearTab(tabId);
    streamCaptures.clearTab(tabId);
  });
});

browser.downloads.onChanged.addListener((delta) => {
  void initPromise.then(() => coordinator.onBrowserDownloadChanged(delta));
});

browser.runtime.onConnect.addListener((port) => {
  if (port.sender?.url && !port.sender.url.startsWith(EXTENSION_ORIGIN)) return;
  if (port.name === "vds_runner") {
    coordinator.registerRunnerPort(port);
  } else if (port.name === "vds_content") {
    coordinator.registerContentPort(port);
  }
});

function isExtensionPage(sender: browser.runtime.MessageSender): boolean {
  return sender.id === browser.runtime.id && Boolean(sender.url?.startsWith(EXTENSION_ORIGIN));
}

async function handleInjected(raw: unknown, sender: browser.runtime.MessageSender): Promise<unknown> {
  const injected = validateInjectedMessage(raw);
  const tabId = sender.tab?.id;
  if (!injected || tabId === undefined) return undefined;
  if (sender.tab?.incognito && !settingsCache.recordPrivateMedia) return { ok: true };
  const pageUrl = sender.tab?.url ?? "";
  const p = injected.payload;

  if (p.kind === "mse_capture" && p.captureId) {
    const changed = streamCaptures.update(tabId, sender.frameId ?? 0, sender.tab?.title ?? "", {
      captureId: p.captureId,
      size: p.size ?? 0,
      tracks: p.tracks,
      truncated: p.truncated,
      duration: p.duration
    });
    if (changed) scheduleTabUpdate(tabId);
  } else if (p.kind === "drm_detected") {
    registry.updatePageMetadata(tabId, pageUrl, {
      title: p.title,
      thumbnailUrl: p.thumbnailUrl,
      duration: p.duration,
      protected: true
    });
    scheduleTabUpdate(tabId);
  } else if (p.kind === "page_metadata") {
    registry.updatePageMetadata(tabId, pageUrl, {
      title: p.title,
      thumbnailUrl: p.thumbnailUrl,
      duration: p.duration,
      isPlaying: p.isPlaying
    });
    scheduleTabUpdate(tabId);
  } else if (p.kind === "media_url" && p.url) {
    // Page-reported URLs (e.g. fetched by a service worker the sniffer cannot attribute).
    if (isBlacklisted(p.url, pageUrl)) return { ok: true };
    const classified = classifyMediaResponse(p.url, p.contentType ?? "", 200, undefined, undefined, undefined, 0);
    if (classified) {
      const result = registry.addNetworkDetection(
        { ...classified, tabId, pageUrl, incognito: sender.tab?.incognito, requestHeaders: {} },
        sender.tab?.title ?? "Untitled Media"
      );
      if (result) {
        scheduleTabUpdate(tabId);
        if (result.isNewVariant && (classified.kind === "hls" || classified.kind === "dash")) {
          void probeManifest(tabId, p.url, classified.kind, pageUrl ? { Referer: pageUrl } : undefined);
        }
      }
    }
  }
  return { ok: true };
}

/**
 * Runs the user's default action (globally or for this site) on a group: the keyboard shortcut,
 * the context menu and the panel's main button all go through here.
 */
async function runDefaultAction(groupId: string, variantId?: string): Promise<{ ok?: boolean; error?: string; copied?: string }> {
  const found = registry.findGroupAndVariant(groupId, variantId);
  if (!found) return { error: "This media is no longer available. Reload the page." };
  const { group } = found;
  const settings = await getSettings();
  const variant = found.variant ?? preferredVariant(group.variants, settings.preferredQuality);
  if (!variant) return { error: "No media URL is known for this item." };
  switch (effectiveAction(settings, group.pageUrl)) {
    case "save_as":
      return coordinator.startDownload({ groupId, variantId: variant.id, saveAs: true });
    case "audio": {
      const audio = audioOnlyVariant(group);
      return audio
        ? coordinator.startDownload({ groupId, variantId: audio.id })
        : coordinator.startDownload({ groupId, variantId: variant.id, mode: "audio_only", container: "m4a" });
    }
    case "copy_url": {
      const url = variant.sources[0]?.url;
      if (!url) return { error: "No media URL is known for this item." };
      // Copying from the background needs the optional clipboardWrite permission (requested when
      // the user picks "Copy link" as the default action); the panel copies by itself.
      try {
        await navigator.clipboard.writeText(url);
        return { ok: true, copied: url };
      } catch {
        return { ok: false, copied: url, error: "Couldn't copy the link from here. Use the panel." };
      }
    }
    default:
      return coordinator.startDownload({ groupId, variantId: variant.id });
  }
}

async function activeTabId(): Promise<number> {
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  return active?.id ?? -1;
}

async function handleContent(msg: FromContentToService): Promise<unknown> {
  switch (msg.type) {
    case "get_tab_media": {
      if (msg.allTabs) return { groups: registry.getAllGroups() };
      const tabId = msg.tabId ?? (await activeTabId());
      return { tabId, groups: registry.getTabGroups(tabId), captures: streamCaptures.list(tabId) };
    }
    case "get_jobs":
      await coordinator.pollBrowserDownloads();
      return { jobs: coordinator.getJobs() };
    case "start_download":
      return coordinator.startDownload({
        ...msg,
        filename: typeof msg.filename === "string" ? msg.filename.slice(0, 300) : undefined,
        saveAs: typeof msg.saveAs === "boolean" ? msg.saveAs : undefined
      });
    case "preview_filename":
      return coordinator.previewFilename({ groupId: msg.groupId, variantId: msg.variantId, mode: msg.mode, container: msg.container });
    case "run_default_action":
      return runDefaultAction(msg.groupId, msg.variantId);
    case "pause_download":
    case "resume_download":
    case "abort_download":
      await coordinator.controlDownload(msg.type, msg.downloadId);
      return { ok: true };
    case "retry_download":
      return coordinator.retryDownload(msg.downloadId);
    case "save_partial":
      await coordinator.savePartial(msg.downloadId);
      return { ok: true };
    case "discard_partial":
      await coordinator.discardPartial(msg.downloadId);
      return { ok: true };
    case "show_in_folder":
      await coordinator.showInFolder(msg.downloadId);
      return { ok: true };
    case "remove_job":
      await coordinator.removeJob(msg.downloadId);
      return { ok: true };
    case "clear_finished_jobs":
      await coordinator.clearFinishedJobs();
      return { ok: true };
    case "pin_group":
      return { ok: registry.setPinned(msg.groupId, msg.pinned) };
    case "blacklist_add": {
      const pattern = String(msg.pattern ?? "").trim().slice(0, 256);
      if (!pattern) return { error: "Empty pattern" };
      return { blacklist: await addToBlacklist(pattern) };
    }
    case "get_sidekick_status": {
      if (settingsCache.sidekickEnabled && !nativeClient.getStatus().connected) {
        await nativeClient.connect(Boolean(msg.force)).catch(() => {});
      }
      return nativeClient.getStatus();
    }
    case "extract_with_sidekick": {
      let targetUrl = msg.pageUrl;
      let targetTabId = msg.tabId ?? -1;
      if (targetTabId >= 0 && !targetUrl) {
        targetUrl = (await browser.tabs.get(targetTabId).catch(() => undefined))?.url;
      }
      if (!targetUrl) {
        const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
        targetUrl = active?.url;
        targetTabId = active?.id ?? -1;
      }
      if (!targetUrl || !/^https?:/i.test(targetUrl)) return { error: "Open a web page first" };
      try {
        await nativeClient.connect(true);
        const res = await nativeClient.sendCommand(
          { id: crypto.randomUUID(), cmd: "ytdlp_extract", url: targetUrl },
          // The first search may download yt-dlp (~35 MB) before extracting.
          300_000
        );
        const extracted = res.group as
          | { title?: string; pageUrl?: string; thumbnailUrl?: string; duration?: number; variants?: ExtractedVariantInput[] }
          | undefined;
        if (!extracted?.variants?.length) return { error: "No downloadable formats found on this page" };
        if (targetTabId >= 0) {
          registry.addExtractedGroup(
            targetTabId,
            targetUrl,
            extracted.title ?? "Extracted media",
            extracted.duration,
            extracted.thumbnailUrl,
            extracted.variants
          );
          scheduleTabUpdate(targetTabId);
        }
        return { ok: true, groups: registry.getTabGroups(targetTabId) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
    case "get_diagnostics":
      return { diagnostics: coordinator.getDiagnostics() };
    case "save_stream_capture": {
      const cap = streamCaptures.get(String(msg.key ?? ""));
      if (!cap) return { error: "This recording is gone. Play the video again." };
      const base = sanitizeSegment(typeof msg.filename === "string" && msg.filename.trim() ? msg.filename.slice(0, 200) : cap.title, "stream");
      try {
        await browser.tabs.sendMessage(
          cap.tabId,
          { v: PROTOCOL_VERSION, channel: "service_to_injected", type: "mse_save", captureId: cap.captureId, filenameBase: base },
          { frameId: cap.frameId }
        );
        return { ok: true };
      } catch (err) {
        return { error: `Couldn't reach the page: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    default:
      return undefined;
  }
}

browser.runtime.onMessage.addListener((raw: unknown, sender) => {
  if (!raw || typeof raw !== "object") return undefined;
  const channel = (raw as { channel?: unknown }).channel;

  if (channel === "injected_to_service") {
    return initPromise.then(() => handleInjected(raw, sender));
  }
  if (channel === "content_to_service") {
    // Control messages are only accepted from the extension's own pages, never from web content.
    if (!isExtensionPage(sender)) return undefined;
    const msg = raw as FromContentToService;
    if (msg.v !== PROTOCOL_VERSION) return undefined;
    return initPromise.then(() => handleContent(msg)).catch((err: unknown) => ({
      error: err instanceof Error ? err.message : String(err)
    }));
  }
  return undefined;
});

browser.commands.onCommand.addListener((command) => {
  if (command !== "default-action") return;
  void (async () => {
    await initPromise;
    const tabId = await activeTabId();
    const primary = registry.getTabGroups(tabId).find((g) => !g.protected && g.variants.length > 0);
    if (primary) await runDefaultAction(primary.id);
  })();
});

browser.contextMenus.onClicked.addListener((info, tab) => {
  if ((info.menuItemId !== "vds-download-media" && info.menuItemId !== "vds-download-link") || tab?.id === undefined) {
    return;
  }
  const tabId = tab.id;
  void (async () => {
    await initPromise;
    const clicked = info.menuItemId === "vds-download-link" ? info.linkUrl : info.srcUrl;
    if (clicked && /^https?:/i.test(clicked)) {
      let match = registry.findBySourceUrl(tabId, clicked);
      if (!match) {
        const classified = classifyMediaResponse(clicked, "", 200, undefined, undefined, undefined, 0);
        if (classified) {
          registry.addNetworkDetection(
            { ...classified, tabId, pageUrl: tab.url, incognito: tab.incognito, requestHeaders: tab.url ? { Referer: tab.url } : {} },
            tab.title ?? "Untitled Media"
          );
          scheduleTabUpdate(tabId);
          match = registry.findBySourceUrl(tabId, clicked);
        }
      }
      if (match) {
        await coordinator.startDownload({ groupId: match.group.id, variantId: match.variant.id });
        return;
      }
    }
    // blob:/MSE sources: fall back to the primary media of the page.
    const primary = registry.getTabGroups(tabId).find((g) => !g.protected && g.variants.length > 0);
    if (primary) await runDefaultAction(primary.id);
  })();
});
