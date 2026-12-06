import { getSettings, saveSettings } from "../shared/storage.js";
import { hasHostAccess, hasNativeMessaging, onPermissionsChanged, requestHostAccess } from "../shared/permissions.js";
import { renderSidekickInstall, versionText, watchSidekick } from "./sidekick_install.js";

const ABOUT_ADDONS_HINT = "You can also allow it in about:addons → Video Download Sidekick → Permissions.";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function init(): Promise<void> {
  const s = await getSettings();
  document.documentElement.setAttribute("data-theme", s.theme);

  const mac = await renderSidekickInstall(document.getElementById("sidekickInstall")!);
  document.getElementById("sidekickRow")!.hidden = !mac;

  const hostBtn = document.getElementById("hostBtn") as HTMLButtonElement;
  const hostStatus = document.getElementById("hostStatus")!;
  const grantBtn = document.getElementById("grantBtn") as HTMLButtonElement;
  const grantStatus = document.getElementById("grantStatus")!;

  function showHost(granted: boolean, message = ""): void {
    hostBtn.disabled = granted;
    hostBtn.textContent = granted ? "Access to websites allowed" : "Allow access to websites";
    hostBtn.classList.toggle("btn-primary", !granted);
    hostStatus.textContent = message;
    hostStatus.classList.toggle("is-error", message !== "");
  }

  function showSidekick(enabled: boolean, message = ""): void {
    grantBtn.disabled = enabled;
    grantBtn.textContent = enabled ? "Sidekick enabled" : "Enable Sidekick";
    grantStatus.textContent = message;
    grantStatus.classList.toggle("is-error", message !== "");
    if (enabled) startWatching();
  }

  // Once enabled, keep checking until Sidekick answers: the install command may still be running.
  let stopWatching: (() => void) | null = null;
  function startWatching(): void {
    if (stopWatching || !mac) return;
    stopWatching = watchSidekick((status) => {
      grantStatus.classList.remove("is-error");
      grantStatus.textContent = status?.connected
        ? `Connected ${versionText(status.info)}`.trim()
        : "Waiting for Sidekick… run the command above in Terminal";
    });
  }

  async function refresh(): Promise<void> {
    showHost(await hasHostAccess().catch(() => false));
    const settings = await getSettings();
    showSidekick(settings.sidekickEnabled && (await hasNativeMessaging().catch(() => false)));
  }

  hostBtn.addEventListener("click", async () => {
    try {
      const ok = await requestHostAccess();
      showHost(ok, ok ? "" : `Not granted. ${ABOUT_ADDONS_HINT}`);
    } catch (e) {
      console.error("host permission request failed", e);
      showHost(false, `Request failed: ${errorText(e)}. ${ABOUT_ADDONS_HINT}`);
    }
  });

  grantBtn.addEventListener("click", async () => {
    try {
      const granted = await browser.permissions.request({ permissions: ["nativeMessaging"] });
      if (granted) {
        await saveSettings({ sidekickEnabled: true });
        showSidekick(true);
      } else {
        showSidekick(false, "Not granted");
      }
    } catch (e) {
      console.error("nativeMessaging permission request failed", e);
      showSidekick(false, `Request failed: ${errorText(e)}`);
    }
  });

  onPermissionsChanged(() => void refresh());
  await refresh();
}

void init();
