/**
 * How users get SideKick: a one-line Terminal command (macOS only; SideKick is not
 * signed, and files fetched with curl are not quarantined, so macOS runs it without a prompt).
 * Shared by the welcome page and the settings page.
 */
import { PROTOCOL_VERSION, type SideKickInfo } from "../shared/types.js";

export const SIDEKICK_INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/unamatasanatarai/VideoDownloadSidekick/main/install.sh | sh";

export interface SideKickStatus {
  connected: boolean;
  info?: Partial<SideKickInfo>;
  error?: string;
}

export async function isMac(): Promise<boolean> {
  return (await browser.runtime.getPlatformInfo()).os === "mac";
}

/** Fills `box` with the install command and a Copy button, or a note that SideKick is macOS-only. */
export async function renderSideKickInstall(box: HTMLElement): Promise<boolean> {
  if (!(await isMac())) {
    const note = document.createElement("p");
    note.textContent = "SideKick is available for macOS only.";
    box.replaceChildren(note);
    return false;
  }
  const intro = document.createElement("p");
  intro.textContent = "Paste this into Terminal (Applications → Utilities). It installs or updates SideKick:";
  const cmd = document.createElement("code");
  cmd.className = "install-command";
  cmd.textContent = SIDEKICK_INSTALL_COMMAND;
  const copy = document.createElement("button");
  copy.type = "button";
  copy.textContent = "Copy";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(SIDEKICK_INSTALL_COMMAND);
      copy.textContent = "Copied";
    } catch {
      // Clipboard refused: select the command so ⌘C works.
      const range = document.createRange();
      range.selectNodeContents(cmd);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
      copy.textContent = "Press ⌘C";
    }
    setTimeout(() => (copy.textContent = "Copy"), 2000);
  });
  const row = document.createElement("div");
  row.className = "install-row";
  row.append(cmd, copy);
  box.replaceChildren(intro, row);
  return true;
}

export async function getSideKickStatus(force: boolean): Promise<SideKickStatus | undefined> {
  return (await browser.runtime
    .sendMessage({ v: PROTOCOL_VERSION, channel: "content_to_service", type: "get_sidekick_status", force })
    .catch(() => undefined)) as SideKickStatus | undefined;
}

/**
 * Checks every few seconds until SideKick answers (the user may still be running the install
 * command), calling `onStatus` each time. Returns a function that stops the checks.
 */
export function watchSideKick(onStatus: (s: SideKickStatus | undefined) => void, intervalMs = 3000): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async (): Promise<void> => {
    const status = await getSideKickStatus(true);
    if (stopped) return;
    onStatus(status);
    if (!status?.connected) timer = setTimeout(() => void tick(), intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function versionText(info: Partial<SideKickInfo> | undefined): string {
  const v = info?.version;
  return !v ? "" : /^\d/.test(v) ? `v${v}` : v;
}
