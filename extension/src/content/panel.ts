import {
  PROTOCOL_VERSION,
  type FromContentToService,
  type FromServiceToContent,
  type MediaGroup,
  type MediaVariant,
  type PersistedJob,
  type SidekickInfo,
  type StreamCapture,
  type UserSettings
} from "../shared/types.js";
import { getSettings, saveSettings } from "../shared/storage.js";
import {
  ACTION_LABELS,
  DEFAULT_ACTIONS,
  audioOnlyVariant,
  effectiveAction,
  hostKey,
  preferredVariant,
  type DefaultAction
} from "../shared/actions.js";
import { getLocalizedError } from "../shared/errors.js";
import { stripUrlQuery } from "../shared/validators.js";
import { hasHostAccess, onPermissionsChanged, requestHostAccess } from "../shared/permissions.js";

// --- state -------------------------------------------------------------------

const state = {
  windowId: -1,
  tabId: -1,
  tabTitle: "",
  tabUrl: "",
  showAll: false,
  groups: [] as MediaGroup[],
  captures: [] as StreamCapture[],
  jobs: [] as PersistedJob[],
  sidekick: false,
  sidekickEnabled: false,
  /** Sidekick already has a yt-dlp: a slow search is the site, not a first-time setup. */
  ytdlpReady: false,
  hostAccess: true,
  notice: "" as string,
  settings: null as UserSettings | null
};
/** Quality the user picked per group, and file names they typed; kept for the browser session. */
const selectedVariant = new Map<string, string>();
const nameOverrides = new Map<string, string>();
/** Computed file names by `${groupId}|${variantId}|${mode}`. */
const filenameCache = new Map<string, string>();
const PANEL_STATE_KEY = "panelState";
let panelStateTimer: ReturnType<typeof setTimeout> | undefined;

async function loadPanelState(): Promise<void> {
  try {
    const { [PANEL_STATE_KEY]: saved } = await browser.storage.session.get(PANEL_STATE_KEY);
    const st = saved as { picks?: Record<string, string>; names?: Record<string, string> } | undefined;
    for (const [k, v] of Object.entries(st?.picks ?? {})) if (typeof v === "string") selectedVariant.set(k, v);
    for (const [k, v] of Object.entries(st?.names ?? {})) if (typeof v === "string") nameOverrides.set(k, v);
  } catch {
    // storage.session unavailable: picks last until the panel closes
  }
}

function savePanelState(): void {
  clearTimeout(panelStateTimer);
  panelStateTimer = setTimeout(() => {
    void browser.storage.session
      .set({ [PANEL_STATE_KEY]: { picks: Object.fromEntries(selectedVariant), names: Object.fromEntries(nameOverrides) } })
      .catch(() => {});
  }, 300);
}
let mediaDirty = false;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

// --- messaging ---------------------------------------------------------------

type Payload = FromContentToService extends infer T
  ? T extends FromContentToService
    ? Omit<T, "v" | "channel">
    : never
  : never;

async function send<T = unknown>(msg: Payload): Promise<T | undefined> {
  try {
    return (await browser.runtime.sendMessage({ v: PROTOCOL_VERSION, channel: "content_to_service", ...msg })) as T;
  } catch {
    return undefined;
  }
}

function connectPort(): void {
  const port = browser.runtime.connect({ name: "vds_content" });
  port.onMessage.addListener((raw: unknown) => {
    const msg = raw as FromServiceToContent;
    if (!msg || msg.v !== PROTOCOL_VERSION) return;
    if (msg.type === "media_updated") {
      if (state.showAll || msg.tabId === state.tabId) void loadMedia();
    } else if (msg.type === "download_progress") {
      const job = state.jobs.find((j) => j.downloadId === msg.downloadId);
      if (job) {
        job.progress = msg.progress;
        if (msg.progress.status === "downloading") job.bytesWritten = msg.progress.fetchedBytes;
        renderJobs();
      } else {
        void loadJobs();
      }
    } else if (msg.type === "download_finished") {
      void loadJobs();
    } else if (msg.type === "sidekick_status") {
      state.sidekick = msg.connected;
      renderTopbar();
    }
  });
  // The event page can restart; reconnect and resync.
  port.onDisconnect.addListener(() => {
    setTimeout(() => {
      connectPort();
      void refreshAll();
    }, 1000);
  });
}

// --- formatting --------------------------------------------------------------

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx <= 1 ? 0 : 1)} ${units[idx]}`;
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return "";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h > 0 ? 2 : 1, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** "VP9"/"AV1" for codecs some players (e.g. QuickTime) can't open; "" for H.264 and unknown. */
function codecNote(v: MediaVariant): string {
  const c = (v.videoCodec ?? "").toLowerCase();
  if (/^vp0?9/.test(c)) return "VP9";
  if (/^(av01|av1)/.test(c)) return "AV1";
  return "";
}

function variantLabel(v: MediaVariant): string {
  const fps = v.fps && v.fps >= 50 ? String(Math.round(v.fps)) : "";
  const quality = v.height
    ? `${v.height}p${fps}`
    : !v.hasVideo
      ? "Audio"
      : v.bitrate
        ? `${Math.round(v.bitrate / 1000)} kbps`
        : v.pipeline.resolver === "direct"
          ? "Original"
          : "Stream";
  const size = v.size ? formatBytes(v.size) : v.height && v.bitrate ? `${(v.bitrate / 1e6).toFixed(1)} Mbps` : "";
  const note = codecNote(v);
  const container = note ? `${v.extension.toUpperCase()} (${note})` : v.extension.toUpperCase();
  return [quality, container, size].filter(Boolean).join(" · ");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

// --- DOM helpers -------------------------------------------------------------

const ICONS: Record<string, string> = {
  download: "M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  play: "M5 3.2v9.6L13 8z",
  close: "M4 4l8 8M12 4l-8 8",
  folder: "M2 4.5h4l1.5 1.5H14v6.5H2z",
  retry: "M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  history: "M8 5v3l2 1.5M2.6 8a5.4 5.4 0 1 0 1.6-3.8M2.5 2.5V5H5",
  settings: "M2 4h6M11 4h3M2 12h3M8 12h6M9.5 2.5v3M6.5 10.5v3",
  tabs: "M8 2 2 5l6 3 6-3zM2 8l6 3 6-3M2 11l6 3 6-3",
  edit: "M10.5 2.5l3 3L6 13H3v-3zM9 4l3 3",
  video: "M2 4.5h8.5v7H2zM10.5 7 14 5v6l-3.5-2",
  audio: "M6 11.5V4l7-1.5v7.5M6 11.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0zM13 10a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0z"
};

function icon(name: keyof typeof ICONS): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]!);
  if (name === "more") path.setAttribute("stroke-width", "2.6");
  svg.appendChild(path);
  return svg;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const c of children) if (c) node.append(c);
  return node;
}

function iconButton(name: keyof typeof ICONS, label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", { className: "icon-btn", type: "button", title: label });
  b.setAttribute("aria-label", label);
  b.append(icon(name));
  b.addEventListener("click", onClick);
  return b;
}

function showNotice(text: string): void {
  state.notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    state.notice = "";
    renderNotice();
  }, 7000);
  renderNotice();
}

function openPage(path: string): void {
  void browser.tabs.create({ url: browser.runtime.getURL(path), windowId: state.windowId >= 0 ? state.windowId : undefined });
}

// --- layout ------------------------------------------------------------------

const root = document.getElementById("app")!;
const topbar = el("header", { className: "topbar" });
const noticeEl = el("div");
const mediaEl = el("main");
const downloadsEl = el("section", { className: "downloads" });
downloadsEl.setAttribute("aria-label", "Downloads");
const panel = el("div", { className: "panel" }, topbar, noticeEl, mediaEl, downloadsEl);
root.replaceChildren(panel);

function renderTopbar(): void {
  const count = state.groups.length + state.captures.length;
  const title = el(
    "div",
    { className: "topbar-title" },
    el("strong", { textContent: state.showAll ? "All tabs" : state.tabTitle || hostOf(state.tabUrl) || "This tab" }),
    el("span", { textContent: count === 0 ? "No media" : count === 1 ? "1 item" : `${count} items` })
  );
  const scope = iconButton("tabs", state.showAll ? "Show this tab only" : "Show all tabs", () => {
    state.showAll = !state.showAll;
    void loadMedia();
  });
  scope.setAttribute("aria-pressed", String(state.showAll));
  const children: Node[] = [title];
  if (state.sidekick) {
    const dot = el("span", { className: "status-dot", title: "Sidekick connected" });
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", "Sidekick connected");
    children.push(dot);
  }
  children.push(
    scope,
    iconButton("history", "Download history", () => openPage("content/history.html")),
    iconButton("settings", "Settings", () => void browser.runtime.openOptionsPage())
  );
  topbar.replaceChildren(...children);
}

function renderNotice(): void {
  const nodes: Node[] = [];
  if (!state.hostAccess) {
    const grant = el("button", { type: "button", className: "btn-primary", textContent: "Allow access" });
    grant.addEventListener("click", async () => {
      let ok = false;
      try {
        // Must stay the first await of the handler so Firefox still sees a user gesture.
        ok = await requestHostAccess();
      } catch (e) {
        console.error("host permission request failed", e);
        state.hostAccess = false;
        showNotice(
          `Request failed: ${e instanceof Error ? e.message : String(e)}. Allow it in about:addons → Video Download Sidekick → Permissions.`
        );
        return;
      }
      state.hostAccess = ok;
      if (ok) {
        renderNotice();
        void loadMedia();
      } else {
        showNotice("Not granted. You can also allow it in about:addons → Video Download Sidekick → Permissions.");
      }
    });
    nodes.push(
      el("div", { className: "notice" }, "Media detection needs access to websites. Nothing leaves your device.", el("br"), grant)
    );
  }
  if (state.notice) {
    const n = el("div", { className: "notice", textContent: state.notice });
    n.setAttribute("role", "alert");
    nodes.push(n);
  }
  noticeEl.replaceChildren(...nodes);
}

function menuIsOpen(): boolean {
  const active = document.activeElement;
  return (
    Boolean(mediaEl.querySelector("details[open]")) ||
    (mediaEl.contains(active) && (active?.tagName === "SELECT" || active?.tagName === "INPUT"))
  );
}

function renderMedia(): void {
  if (menuIsOpen()) {
    mediaDirty = true;
    return;
  }
  mediaDirty = false;

  if (state.groups.length === 0 && state.captures.length > 0) {
    mediaEl.replaceChildren(...(isAutoSearchingPage() ? [searchingNote()] : []), renderCaptures());
    return;
  }

  if (state.groups.length === 0) {
    const empty = el(
      "div",
      { className: "empty" },
      el("p", { textContent: "No media found on this page yet." }),
      el("p", { textContent: "Start playing the video and it will show up here." })
    );
    if (isAutoSearchingPage()) {
      empty.replaceChildren(searchingNote());
    } else if (state.sidekick && !state.showAll && /^https?:/i.test(state.tabUrl)) {
      const btn = el("button", { type: "button", textContent: "Find with Sidekick" });
      btn.addEventListener("click", () => void extractWithSidekick(btn));
      empty.append(btn);
    } else if (!state.sidekickEnabled) {
      const link = el("button", { type: "button", className: "link-btn", textContent: "Sites like YouTube need Sidekick" });
      link.addEventListener("click", () => void browser.runtime.openOptionsPage());
      empty.append(link);
    }
    mediaEl.replaceChildren(empty);
    return;
  }

  const list = el("ul", { className: "media-list" });
  for (const g of state.groups) list.append(renderGroup(g));
  if (isAutoSearchingPage()) {
    const more = el("li", { className: "media" });
    more.append(searchingNote());
    list.append(more);
  } else if (state.sidekick && !state.showAll && /^https?:/i.test(state.tabUrl)) {
    const more = el("li", { className: "media" });
    const btn = el("button", { type: "button", className: "link-btn", textContent: "Find more qualities with Sidekick" });
    btn.addEventListener("click", () => void extractWithSidekick(btn));
    more.append(btn);
    list.append(more);
  }
  mediaEl.replaceChildren(list);
  if (state.captures.length > 0) mediaEl.append(renderCaptures());
}

function captureLabel(c: StreamCapture): string {
  const hasVideo = c.tracks.some((t) => t.toLowerCase().startsWith("video/"));
  const hasAudio = c.tracks.some((t) => t.toLowerCase().startsWith("audio/") || /mp4a|opus|vorbis|ac-3|ec-3/i.test(t));
  const kind = hasVideo && hasAudio ? "Video + audio" : hasVideo ? "Video" : hasAudio ? "Audio" : "Stream";
  const parts = [kind, formatBytes(c.bytes)];
  if (c.duration) parts.push(formatDuration(c.duration));
  if (c.tracks.length > 1) parts.push(`${c.tracks.length} separate files`);
  if (c.truncated) parts.push("memory limit reached");
  return parts.join(" · ");
}

/** Streams recorded from the page's player buffers: the fallback when no file was seen. */
function renderCaptures(): HTMLElement {
  const wrap = el("div");
  wrap.append(el("div", { className: "section-label", textContent: "Recorded from the player" }));
  const list = el("ul", { className: "media-list" });
  for (const c of state.captures) {
    const item = el("li", { className: "media" });
    const body = el("div", { className: "media-body" });
    body.append(
      el("div", { className: "media-title", textContent: c.title, title: c.title }),
      el("div", { className: "media-meta", textContent: captureLabel(c) }),
      el("div", { className: "media-meta", textContent: "Holds what the player has loaded so far. For the whole video, play it to the end without seeking, then save." })
    );
    const actions = el("div", { className: "media-actions" });
    const spacer = el("span");
    spacer.style.flex = "1";
    const save = el("button", { type: "button", className: "btn-primary", textContent: "Save" });
    save.addEventListener("click", async () => {
      save.disabled = true;
      const res = await send<{ ok?: boolean; error?: string }>({ type: "save_stream_capture", key: c.key });
      save.disabled = false;
      if (res?.error) showNotice(res.error);
    });
    actions.append(spacer, save);
    body.append(actions);
    item.append(body);
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}

function currentVariant(g: MediaGroup): MediaVariant | undefined {
  const picked = g.variants.find((v) => v.id === selectedVariant.get(g.id));
  return picked ?? preferredVariant(g.variants, state.settings?.preferredQuality);
}

function actionFor(g: MediaGroup): DefaultAction {
  return state.settings ? effectiveAction(state.settings, g.pageUrl) : "download";
}

function renderThumb(g: MediaGroup): HTMLElement {
  const box = el("div", { className: "thumb" });
  if (g.thumbnailUrl) {
    const img = el("img", { src: g.thumbnailUrl, alt: "", loading: "lazy", referrerPolicy: "no-referrer" });
    img.addEventListener("error", () => img.remove());
    box.append(img);
  } else {
    box.append(icon(g.variants.some((v) => v.hasVideo) ? "video" : "audio"));
  }
  const badge = g.isLive ? "LIVE" : formatDuration(g.duration);
  if (badge) box.append(el("span", { className: g.isLive ? "thumb-badge is-live" : "thumb-badge", textContent: badge }));
  return box;
}

/** "Name.mp4" line under the title: shows the computed name; click to rename before downloading. */
function renderFilename(g: MediaGroup, variant: () => MediaVariant | undefined): HTMLElement {
  const wrap = el("div", { className: "filename" });
  const show = el("button", { type: "button", className: "filename-btn", title: "Rename before downloading" });
  const text = el("span", { className: "filename-text" });
  show.append(text, icon("edit"));
  wrap.append(show);

  const update = async (): Promise<void> => {
    const v = variant();
    if (!v) return;
    const key = `${g.id}|${v.id}|${v.pipeline.mode}`;
    let computed = filenameCache.get(key);
    if (!computed) {
      const res = await send<{ filename?: string }>({ type: "preview_filename", groupId: g.id, variantId: v.id });
      if (!res?.filename) return;
      computed = res.filename;
      filenameCache.set(key, computed);
    }
    const file = computed.slice(computed.lastIndexOf("/") + 1);
    const dot = file.lastIndexOf(".");
    const ext = dot > 0 ? file.slice(dot) : "";
    const custom = nameOverrides.get(g.id);
    text.textContent = custom ? `${custom}${ext}` : file;
    show.title = `Saved as ${custom ? computed.slice(0, computed.lastIndexOf("/") + 1) + custom + ext : computed} — click to rename`;
    wrap.dataset.ext = ext;
  };

  show.addEventListener("click", () => {
    const ext = wrap.dataset.ext ?? "";
    const current = text.textContent ?? "";
    const input = el("input", {
      type: "text",
      className: "filename-input",
      value: ext && current.endsWith(ext) ? current.slice(0, -ext.length) : current
    });
    input.setAttribute("aria-label", "File name");
    const suffix = el("span", { className: "filename-ext", textContent: ext });
    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      if (commit) {
        const name = input.value.trim();
        if (name) nameOverrides.set(g.id, name);
        else nameOverrides.delete(g.id);
        savePanelState();
      }
      wrap.replaceChildren(show);
      void update();
      if (mediaDirty) setTimeout(renderMedia, 0);
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") finish(true);
      else if (ev.key === "Escape") {
        ev.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    wrap.replaceChildren(input, suffix);
    input.focus();
    input.select();
  });

  void update();
  (wrap as HTMLElement & { refresh?: () => void }).refresh = () => void update();
  return wrap;
}

function renderGroup(g: MediaGroup): HTMLLIElement {
  const item = el("li", { className: "media" });
  const body = el("div", { className: "media-body" });
  item.append(renderThumb(g), body);
  body.append(el("div", { className: "media-title", textContent: g.title, title: g.title }));

  const variants = g.variants;
  const current = currentVariant(g);

  const metaParts = [
    variants.length === 1 && current ? variantLabel(current) : "",
    state.showAll ? hostOf(g.pageUrl) : ""
  ].filter(Boolean);
  if (metaParts.length) body.append(el("div", { className: "media-meta", textContent: metaParts.join(" · ") }));

  if (g.protected) {
    body.append(el("div", { className: "protected", textContent: "Protected content — can't be downloaded" }));
    return item;
  }
  if (!current) return item;

  let select: HTMLSelectElement | null = null;
  const selected = () => g.variants.find((v) => v.id === (select?.value ?? current.id)) ?? current;
  const filename = renderFilename(g, selected);
  body.append(filename);

  const actions = el("div", { className: "media-actions" });
  if (variants.length > 1) {
    select = el("select");
    select.setAttribute("aria-label", "Quality");
    for (const v of variants) select.append(el("option", { value: v.id, textContent: variantLabel(v), selected: v.id === current.id }));
    select.addEventListener("change", () => {
      selectedVariant.set(g.id, select!.value);
      savePanelState();
      (filename as HTMLElement & { refresh?: () => void }).refresh?.();
    });
    select.addEventListener("blur", () => mediaDirty && setTimeout(renderMedia, 0));
    actions.append(select);
  } else {
    const spacer = el("span");
    spacer.style.flex = "1";
    actions.append(spacer);
  }

  const action = actionFor(g);
  const label = g.isLive && action === "download" ? "Record" : ACTION_LABELS[action];
  const main = el("button", { type: "button", className: "btn-primary", textContent: label });
  main.addEventListener("click", () => void runAction(main, g, action, selected()));
  actions.append(main, renderMenu(g, selected));
  body.append(actions);
  return item;
}

async function runAction(button: HTMLButtonElement | null, g: MediaGroup, action: DefaultAction, v: MediaVariant): Promise<void> {
  const filename = nameOverrides.get(g.id);
  switch (action) {
    case "copy_url": {
      const url = v.sources[0]?.url;
      if (!url) return;
      try {
        await navigator.clipboard.writeText(url);
        showNotice("Link copied.");
      } catch {
        showNotice("Could not copy the link.");
      }
      return;
    }
    case "audio": {
      const audio = audioOnlyVariant(g);
      if (audio) await startDownload(button, { groupId: g.id, variantId: audio.id, filename });
      else await startDownload(button, { groupId: g.id, variantId: v.id, mode: "audio_only", container: "m4a", filename });
      return;
    }
    case "save_as":
      await startDownload(button, { groupId: g.id, variantId: v.id, saveAs: true, filename });
      return;
    default:
      await startDownload(button, { groupId: g.id, variantId: v.id, filename });
  }
}

/** Main-button choice for this site: changing it saves a per-site default. */
function renderSiteDefault(g: MediaGroup): HTMLElement | null {
  const host = hostKey(g.pageUrl);
  if (!host || !state.settings) return null;
  const wrap = el("label", { className: "menu-field" });
  wrap.append(el("span", { textContent: `Main button on ${host}` }));
  const sel = el("select");
  const siteValue = state.settings.defaultActionByHost?.[host];
  sel.append(el("option", { value: "", textContent: `Same as everywhere (${ACTION_LABELS[state.settings.defaultAction] ?? "Download"})`, selected: !siteValue }));
  for (const a of DEFAULT_ACTIONS) sel.append(el("option", { value: a, textContent: ACTION_LABELS[a], selected: siteValue === a }));
  sel.addEventListener("change", () => {
    const next = { ...(state.settings?.defaultActionByHost ?? {}) };
    if (sel.value) next[host] = sel.value as DefaultAction;
    else delete next[host];
    // The keyboard shortcut copies from the background, which needs clipboard access.
    if (sel.value === "copy_url") void browser.permissions.request({ permissions: ["clipboardWrite"] }).catch(() => false);
    void saveSettings({ defaultActionByHost: next });
  });
  wrap.append(sel);
  return wrap;
}

function renderMenu(g: MediaGroup, selected: () => MediaVariant): HTMLDetailsElement {
  const menu = el("details", { className: "menu" });
  const summary = el("summary", { className: "icon-btn", title: "More actions" });
  summary.setAttribute("role", "button");
  summary.setAttribute("aria-label", "More actions");
  summary.append(icon("more"));
  const list = el("div", { className: "menu-list" });
  list.setAttribute("role", "menu");

  const add = (label: string, fn: () => void) => {
    const b = el("button", { type: "button", textContent: label });
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => {
      menu.open = false;
      fn();
    });
    list.append(b);
  };

  const main = actionFor(g);
  const canAudio = Boolean(audioOnlyVariant(g)) || g.audioTracks.length > 0 || g.variants.some((v) => v.pipeline.resolver === "dash") || state.sidekick;
  for (const a of DEFAULT_ACTIONS) {
    if (a === main || (a === "audio" && !canAudio)) continue;
    add(ACTION_LABELS[a], () => void runAction(null, g, a, selected()));
  }
  list.append(el("hr"));
  add("Inspect", () => openPage(`content/details.html?groupId=${encodeURIComponent(g.id)}`));
  add(g.isPinned ? "Unpin" : "Keep after leaving page", () => {
    void send({ type: "pin_group", groupId: g.id, pinned: !g.isPinned }).then(() => loadMedia());
  });
  const host = hostOf(g.variants[0]?.sources[0]?.url ?? g.pageUrl);
  if (host) {
    add(`Ignore media from ${host}`, () => {
      void send({ type: "blacklist_add", pattern: host }).then(() => showNotice(`Media from ${host} will be ignored.`));
    });
  }
  const siteDefault = renderSiteDefault(g);
  if (siteDefault) list.append(el("hr"), siteDefault);

  menu.append(summary, list);
  menu.addEventListener("toggle", () => {
    if (!menu.open && mediaDirty) setTimeout(renderMedia, 0);
  });
  return menu;
}

async function startDownload(
  button: HTMLButtonElement | null,
  params: { groupId: string; variantId: string; mode?: "audio_only"; container?: "m4a"; filename?: string; saveAs?: boolean }
): Promise<void> {
  if (button) button.disabled = true;
  const res = await send<{ job?: PersistedJob; error?: string }>({ type: "start_download", ...params });
  if (button) setTimeout(() => (button.disabled = false), 800);
  if (!res) showNotice("The extension is restarting. Try again in a moment.");
  else if (res.error) showNotice(res.error);
  await loadJobs();
}

// --- automatic Sidekick lookup ------------------------------------------------------

/** Wait this long after a page shows up, so media the browser detects by itself comes first. */
const AUTO_SEARCH_DELAY_MS = 2000;
/** Pages already looked up automatically: never repeated, even when nothing was found. */
const autoSearched = new Set<string>();
/** Page being looked up right now ("" when none). */
let autoSearching = "";
let autoSearchTimer: ReturnType<typeof setTimeout> | undefined;

function pageKey(url: string): string {
  return url.split("#")[0] ?? url;
}

function hasMediaForPage(): boolean {
  const key = pageKey(state.tabUrl);
  return state.groups.some((g) => pageKey(g.pageUrl) === key);
}

function isAutoSearchingPage(): boolean {
  return autoSearching !== "" && autoSearching === pageKey(state.tabUrl);
}

/** Asks Sidekick about the page when the browser found nothing for it (e.g. YouTube). */
function scheduleAutoSearch(): void {
  clearTimeout(autoSearchTimer);
  if (!state.sidekick || state.showAll || state.tabId < 0 || !/^https?:/i.test(state.tabUrl)) return;
  const key = pageKey(state.tabUrl);
  if (autoSearched.has(key) || hasMediaForPage()) return;
  const tabId = state.tabId;
  autoSearchTimer = setTimeout(() => void autoSearch(key, tabId), AUTO_SEARCH_DELAY_MS);
}

async function autoSearch(key: string, tabId: number): Promise<void> {
  if (tabId !== state.tabId || pageKey(state.tabUrl) !== key || autoSearched.has(key) || hasMediaForPage()) return;
  autoSearched.add(key);
  autoSearching = key;
  renderMedia();
  // Pages without video simply return nothing: no notice for those, the manual button stays.
  await send({ type: "extract_with_sidekick", tabId, pageUrl: state.tabUrl });
  if (autoSearching === key) autoSearching = "";
  await loadMedia();
}

function searchingNote(): HTMLElement {
  const note = el("p", { className: "searching", textContent: "Looking this page up with Sidekick…" });
  note.setAttribute("role", "status");
  return note;
}

async function extractWithSidekick(btn: HTMLButtonElement): Promise<void> {
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "Searching…";
  // The very first search also downloads yt-dlp into Sidekick.
  const slow = setTimeout(
    () => (btn.textContent = state.ytdlpReady ? "Still searching… (some sites take a while)" : "Still searching… (first time sets up yt-dlp)"),
    6000
  );
  const res = await send<{ ok?: boolean; error?: string }>({ type: "extract_with_sidekick", tabId: state.tabId });
  clearTimeout(slow);
  btn.disabled = false;
  btn.textContent = label;
  if (res?.error) showNotice(res.error);
  await loadMedia();
}

// --- downloads -----------------------------------------------------------------

function jobStatus(j: PersistedJob): { text: string; tone: "" | "is-ok" | "is-error"; percent: number | null; busy: boolean } {
  const bytes = formatBytes(j.bytesWritten);
  if (j.ending) {
    switch (j.ending.kind) {
      case "ok":
        return { text: ["Done", bytes].filter(Boolean).join(" · "), tone: "is-ok", percent: null, busy: false };
      case "user_abort":
        return { text: j.hasPartial ? `Cancelled · ${bytes} kept` : "Cancelled", tone: "", percent: null, busy: false };
      case "protected":
        return { text: "Protected content", tone: "is-error", percent: null, busy: false };
      case "http_error":
        return { text: `Server error ${j.ending.status}${j.hasPartial ? ` · ${bytes} kept` : ""}`, tone: "is-error", percent: null, busy: false };
      case "incomplete":
        return { text: `Incomplete (${Math.round(j.ending.percent)}%)`, tone: "is-error", percent: null, busy: false };
      case "failed": {
        const { message } = getLocalizedError(j.ending.code);
        const text = j.ending.code === "unknown" && j.ending.message ? j.ending.message : message;
        return { text: `${text}${j.hasPartial ? ` · ${bytes} kept` : ""}`, tone: "is-error", percent: null, busy: false };
      }
    }
  }
  const p = j.progress;
  switch (p.status) {
    case "queued":
      return { text: "Queued", tone: "", percent: null, busy: false };
    case "resolving":
      return { text: "Preparing…", tone: "", percent: null, busy: true };
    case "retrying":
      return { text: `Connection lost, retrying (${p.attempt})…`, tone: "", percent: null, busy: true };
    case "paused":
      return { text: ["Paused", bytes].filter(Boolean).join(" · "), tone: "", percent: null, busy: false };
    case "muxing":
      return { text: "Processing…", tone: "", percent: null, busy: true };
    case "saving":
      return { text: "Saving…", tone: "", percent: 100, busy: false };
    case "downloading": {
      const parts =
        p.percent === null
          ? [p.outputDurationS ? `● ${formatDuration(p.outputDurationS)}` : "", formatBytes(p.fetchedBytes)]
          : [`${Math.floor(p.percent)}%`, formatBytes(p.fetchedBytes)];
      if (p.speedBps > 0) parts.push(`${formatBytes(p.speedBps)}/s`);
      if (p.etaS) parts.push(`${formatDuration(p.etaS)} left`);
      return { text: parts.filter(Boolean).join(" · ") || "Downloading…", tone: "", percent: p.percent, busy: p.percent === null };
    }
  }
}

const jobRows = new Map<string, { li: HTMLLIElement; name: HTMLElement; status: HTMLElement; bar: HTMLElement; fill: HTMLElement; actions: HTMLElement; sig: string }>();

/** The saved file's name once known (after uniquify), else the requested one. */
function jobFileName(j: PersistedJob): string {
  return (j.outputPath ?? j.filename).split(/[\\/]/).pop() || j.filename;
}

function jobActionsSignature(j: PersistedJob): string {
  return `${j.ending?.kind ?? j.progress.status}|${j.hasPartial ? 1 : 0}|${j.transport ?? ""}`;
}

function buildJobActions(j: PersistedJob): Node[] {
  const act = (type: "pause_download" | "resume_download" | "abort_download" | "retry_download" | "save_partial" | "show_in_folder" | "remove_job") =>
    async () => {
      const res = await send<{ error?: string }>({ type, downloadId: j.downloadId });
      if (res?.error) showNotice(res.error);
      await loadJobs();
    };
  const nodes: Node[] = [];
  if (!j.ending) {
    const canPause = j.transport !== "sidekick" && j.progress.status !== "queued";
    if (canPause && j.progress.status === "paused") nodes.push(iconButton("play", "Resume", act("resume_download")));
    else if (canPause) nodes.push(iconButton("pause", "Pause", act("pause_download")));
    nodes.push(iconButton("close", "Cancel", act("abort_download")));
    return nodes;
  }
  if (j.ending.kind === "ok") {
    nodes.push(iconButton("folder", "Show in folder", act("show_in_folder")));
  } else {
    if (j.hasPartial) nodes.push(iconButton("download", "Save what was downloaded", act("save_partial")));
    nodes.push(iconButton("retry", "Retry", act("retry_download")));
  }
  nodes.push(iconButton("close", j.hasPartial ? "Remove and discard partial file" : "Remove from list", act("remove_job")));
  return nodes;
}

function renderJobs(): void {
  const jobs = state.jobs.slice(0, 20);
  if (jobs.length === 0) {
    downloadsEl.replaceChildren();
    downloadsEl.hidden = true;
    jobRows.clear();
    return;
  }
  downloadsEl.hidden = false;

  let header = downloadsEl.querySelector<HTMLElement>(".section-label");
  if (!header) {
    header = el("div", { className: "section-label" });
    downloadsEl.prepend(header);
  }
  const clear = state.jobs.some((j) => j.ending)
    ? (() => {
        const b = el("button", { type: "button", className: "link-btn", textContent: "Clear" });
        b.addEventListener("click", () => void send({ type: "clear_finished_jobs" }).then(loadJobs));
        return b;
      })()
    : null;
  header.replaceChildren(el("span", { textContent: "Downloads" }), ...(clear ? [clear] : []));

  let list = downloadsEl.querySelector<HTMLUListElement>(".job-list");
  if (!list) {
    list = el("ul", { className: "job-list" });
    list.setAttribute("aria-live", "polite");
    downloadsEl.append(list);
  }

  const keep = new Set(jobs.map((j) => j.downloadId));
  for (const [id, row] of jobRows) {
    if (!keep.has(id)) {
      row.li.remove();
      jobRows.delete(id);
    }
  }

  jobs.forEach((j, index) => {
    let row = jobRows.get(j.downloadId);
    if (!row) {
      const name = jobFileName(j);
      const actions = el("div", { className: "job-row" });
      const status = el("div", { className: "job-status" });
      const nameEl = el("span", { className: "job-name", textContent: name, title: j.title });
      const fill = el("i");
      const bar = el("div", { className: "bar" }, fill);
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-label", name);
      const li = el(
        "li",
        { className: "job" },
        el("div", { className: "job-row" }, nameEl, actions),
        bar,
        status
      );
      row = { li, name: nameEl, status, bar, fill, actions, sig: "" };
      jobRows.set(j.downloadId, row);
    }
    if (list!.children[index] !== row.li) list!.insertBefore(row.li, list!.children[index] ?? null);

    const fileName = jobFileName(j);
    if (row.name.textContent !== fileName) {
      row.name.textContent = fileName;
      row.bar.setAttribute("aria-label", fileName);
    }
    const s = jobStatus(j);
    row.status.textContent = s.text;
    row.status.className = `job-status ${s.tone}`;
    const showBar = !j.ending && (s.percent !== null || s.busy);
    row.bar.hidden = !showBar;
    row.bar.classList.toggle("is-indeterminate", s.busy && s.percent === null);
    if (s.percent !== null) {
      row.fill.style.width = `${s.percent}%`;
      row.bar.setAttribute("aria-valuenow", String(Math.round(s.percent)));
    } else {
      row.fill.style.width = "";
      row.bar.removeAttribute("aria-valuenow");
    }
    const sig = jobActionsSignature(j);
    if (sig !== row.sig) {
      row.sig = sig;
      row.actions.replaceChildren(...buildJobActions(j));
    }
  });
}

// --- data loading -----------------------------------------------------------------

async function loadMedia(): Promise<void> {
  const res = await send<{ groups: MediaGroup[]; captures?: StreamCapture[] }>(
    state.showAll ? { type: "get_tab_media", allTabs: true } : { type: "get_tab_media", tabId: state.tabId }
  );
  state.groups = res?.groups ?? [];
  state.captures = res?.captures ?? [];
  renderTopbar();
  renderMedia();
  scheduleAutoSearch();
}

async function loadJobs(): Promise<void> {
  const res = await send<{ jobs: PersistedJob[] }>({ type: "get_jobs" });
  state.jobs = res?.jobs ?? [];
  renderJobs();
}

async function loadActiveTab(): Promise<void> {
  const [tab] = await browser.tabs.query({ active: true, windowId: state.windowId });
  state.tabId = tab?.id ?? -1;
  state.tabTitle = tab?.title ?? "";
  state.tabUrl = tab?.url ?? "";
}

async function loadSidekick(force = false): Promise<void> {
  const settings = await getSettings();
  state.settings = settings;
  state.sidekickEnabled = settings.sidekickEnabled;
  document.documentElement.setAttribute("data-theme", settings.theme);
  if (!settings.sidekickEnabled) {
    state.sidekick = false;
    return;
  }
  const res = await send<{ connected: boolean; info?: SidekickInfo }>({ type: "get_sidekick_status", force });
  state.sidekick = Boolean(res?.connected);
  state.ytdlpReady = Boolean(res?.info?.ytdlp?.installed);
}

async function refreshAll(): Promise<void> {
  state.hostAccess = await hasHostAccess().catch(() => true);
  await loadActiveTab();
  await Promise.all([loadSidekick(), loadJobs()]);
  renderNotice();
  await loadMedia();
}

// --- wiring ---------------------------------------------------------------------

// Access may be granted elsewhere (welcome page, about:addons): update the notice without a reload.
onPermissionsChanged(() => {
  void hasHostAccess()
    .catch(() => true)
    .then((ok) => {
      const gained = ok && !state.hostAccess;
      state.hostAccess = ok;
      renderNotice();
      if (gained) void loadMedia();
    });
});

browser.tabs.onActivated.addListener((info) => {
  if (info.windowId !== state.windowId) return;
  void loadActiveTab().then(loadMedia);
});

browser.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId !== state.tabId) return;
  if (change.title !== undefined || change.url !== undefined || change.status !== undefined) {
    void loadActiveTab().then(() => (change.url !== undefined ? loadMedia() : renderTopbar()));
  }
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.settings || changes.smartNamingRules)) filenameCache.clear();
  if (area === "local" && changes.settings) void loadSidekick().then(() => {
    renderTopbar();
    renderMedia();
    scheduleAutoSearch();
  });
});

document.addEventListener("click", (ev) => {
  for (const open of mediaEl.querySelectorAll("details[open]")) {
    if (!open.contains(ev.target as Node)) (open as HTMLDetailsElement).open = false;
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  for (const open of mediaEl.querySelectorAll("details[open]")) (open as HTMLDetailsElement).open = false;
});

// Browser-managed downloads report progress by polling; keep the list fresh while busy.
setInterval(() => {
  if (state.jobs.some((j) => !j.ending)) void loadJobs();
}, 1500);

void (async () => {
  const win = await browser.windows.getCurrent();
  state.windowId = win.id ?? -1;
  connectPort();
  renderTopbar();
  await loadPanelState();
  await refreshAll();
})();
