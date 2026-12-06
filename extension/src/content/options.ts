import { PROTOCOL_VERSION, type UserSettings } from "../shared/types.js";
import { getBlacklist, getSettings, getSmartNamingRules, saveSettings } from "../shared/storage.js";
import { ACTION_LABELS, isDefaultAction, isPreferredQuality } from "../shared/actions.js";
import { getSidekickStatus, renderSidekickInstall, versionText, watchSidekick } from "./sidekick_install.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const themeEl = $<HTMLSelectElement>("theme");
const backendEl = $<HTMLSelectElement>("backend");
const containerEl = $<HTMLSelectElement>("defaultContainer");
const minSizeEl = $<HTMLInputElement>("minSizeKb");
const maxDlEl = $<HTMLInputElement>("maxConcurrentDownloads");
const segEl = $<HTMLInputElement>("segmentConcurrency");
const smartEl = $<HTMLInputElement>("smartNamingEnabled");
const saveAsEl = $<HTMLInputElement>("saveAsPrompt");
const privateEl = $<HTMLInputElement>("recordPrivateMedia");
const savedNote = $<HTMLElement>("savedNote");
const actionEl = $<HTMLSelectElement>("defaultAction");
const qualityEl = $<HTMLSelectElement>("preferredQuality");
const sidekickStatus = $<HTMLElement>("sidekickStatus");

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// Known synchronously so the click handler's first await can be permissions.request (user gesture).
let sidekickOn = false;
/** Set while waiting for an enabled but not yet reachable Sidekick (the install may still be running). */
let stopWatching: (() => void) | null = null;

function renderSidekickButton(): void {
  const btn = $("enableSidekickBtn");
  btn.textContent = sidekickOn ? "Turn off" : "Enable Sidekick";
  btn.className = sidekickOn ? "" : "btn-primary";
}

async function sidekickLine(force = false): Promise<void> {
  const s = await getSettings();
  sidekickOn = s.sidekickEnabled;
  renderSidekickButton();
  if (!s.sidekickEnabled) {
    stopWatching?.();
    stopWatching = null;
    sidekickStatus.textContent = "Not enabled";
    return;
  }
  sidekickStatus.textContent = "Checking…";
  const res = await getSidekickStatus(force);
  if (res?.connected) {
    stopWatching?.();
    stopWatching = null;
    const yt = res.info?.ytdlp;
    const ytText = yt?.managed
      ? `yt-dlp ${yt.version ?? ""}`.trim()
      : yt?.installed
        ? "yt-dlp (yours)"
        : "yt-dlp downloads on first use";
    const setup = res.info?.ffmpegSetup;
    const ffText = res.info?.ffmpeg
      ? res.info.ffmpeg.managed
        ? "ffmpeg (built-in)"
        : "ffmpeg (yours)"
      : setup === "installing"
        ? "setting up ffmpeg…"
        : `no ffmpeg${setup?.startsWith("failed:") ? ` (${setup.slice(7).trim()})` : ""}: streams save as separate video and audio`;
    sidekickStatus.textContent = ["Connected", versionText(res.info), ytText, ffText].filter(Boolean).join(" · ");
    if (setup === "installing") setTimeout(() => void sidekickLine(), 3000);
  } else {
    sidekickStatus.textContent = "Not installed or not reachable yet. Run the install command above; this updates by itself.";
    stopWatching ??= watchSidekick((status) => {
      if (status?.connected) void sidekickLine();
    });
  }
}

function renderSiteActions(byHost: UserSettings["defaultActionByHost"]): void {
  const list = $("siteActions");
  const entries = Object.entries(byHost ?? {}).filter(([, a]) => isDefaultAction(a)).sort(([a], [b]) => a.localeCompare(b));
  $("siteActionsField").hidden = entries.length === 0;
  list.replaceChildren(
    ...entries.map(([host, action]) => {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${host} — ${ACTION_LABELS[action]}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.addEventListener("click", async () => {
        const current = (await getSettings()).defaultActionByHost ?? {};
        const next = { ...current };
        delete next[host];
        await saveSettings({ defaultActionByHost: next });
        renderSiteActions(next);
      });
      li.append(label, remove);
      return li;
    })
  );
}

async function init(): Promise<void> {
  const s = await getSettings();
  actionEl.value = s.defaultAction;
  qualityEl.value = String(s.preferredQuality);
  renderSiteActions(s.defaultActionByHost);
  document.documentElement.setAttribute("data-theme", s.theme);
  themeEl.value = s.theme;
  backendEl.value = s.backend;
  containerEl.value = s.defaultContainer;
  minSizeEl.value = String(Math.round(s.minSizeBytes / 1024));
  maxDlEl.value = String(s.maxConcurrentDownloads);
  segEl.value = String(s.segmentConcurrency);
  smartEl.checked = s.smartNamingEnabled;
  saveAsEl.checked = s.saveAsPrompt;
  privateEl.checked = s.recordPrivateMedia;
  $("sidekickRow").hidden = !(await renderSidekickInstall($("sidekickInstall")));
  await sidekickLine(true);
}

async function persist(): Promise<void> {
  const quality = qualityEl.value === "highest" ? "highest" : Number(qualityEl.value);
  const next = await saveSettings({
    defaultAction: isDefaultAction(actionEl.value) ? actionEl.value : "download",
    preferredQuality: isPreferredQuality(quality) ? quality : 1080,
    theme: themeEl.value as UserSettings["theme"],
    backend: backendEl.value as UserSettings["backend"],
    defaultContainer: containerEl.value as UserSettings["defaultContainer"],
    minSizeBytes: clampInt(minSizeEl.value, 0, 1024 * 1024, 512) * 1024,
    maxConcurrentDownloads: clampInt(maxDlEl.value, 1, 10, 3),
    segmentConcurrency: clampInt(segEl.value, 1, 16, 4),
    smartNamingEnabled: smartEl.checked,
    saveAsPrompt: saveAsEl.checked,
    recordPrivateMedia: privateEl.checked
  });
  document.documentElement.setAttribute("data-theme", next.theme);
  savedNote.textContent = "Saved";
  setTimeout(() => (savedNote.textContent = ""), 1500);
}

// The keyboard shortcut copies links from the background, which needs clipboard access. Asked
// here, synchronously in the change handler, so Firefox sees the user's gesture.
actionEl.addEventListener("change", () => {
  if (actionEl.value === "copy_url") void browser.permissions.request({ permissions: ["clipboardWrite"] }).catch(() => false);
});

for (const el of [actionEl, qualityEl, themeEl, backendEl, containerEl, minSizeEl, maxDlEl, segEl, smartEl, saveAsEl, privateEl]) {
  el.addEventListener("change", () => void persist());
}

$("enableSidekickBtn").addEventListener("click", async () => {
  if (sidekickOn) {
    await saveSettings({ sidekickEnabled: false });
    await sidekickLine();
    return;
  }
  // permissions.request must be the first await of the click handler (user gesture).
  const granted = await browser.permissions.request({ permissions: ["nativeMessaging"] });
  if (granted) {
    await saveSettings({ sidekickEnabled: true });
    await sidekickLine(true);
  }
});

$("openSmartNamingBtn").addEventListener("click", () => {
  void browser.tabs.create({ url: browser.runtime.getURL("content/smartnaming.html") });
});

$("copyDiagnosticsBtn").addEventListener("click", async () => {
  const res = (await browser.runtime.sendMessage({
    v: PROTOCOL_VERSION,
    channel: "content_to_service",
    type: "get_diagnostics"
  })) as { diagnostics?: string } | undefined;
  await navigator.clipboard.writeText(res?.diagnostics ?? "{}");
  savedNote.textContent = "Diagnostics copied (secrets removed)";
});

$("exportSettingsBtn").addEventListener("click", async () => {
  const data = { settings: await getSettings(), smartNamingRules: await getSmartNamingRules(), blacklist: await getBlacklist() };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  try {
    await browser.downloads.download({ url, filename: "videodownloadsidekick-settings.json", saveAs: true });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
});

void init();
