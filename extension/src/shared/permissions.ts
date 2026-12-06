const ALL_URLS = { origins: ["<all_urls>"] };
// Firefox can record the all-sites grant as "*://*/*" (e.g. when toggled in about:addons), and
// then contains({ origins: ["<all_urls>"] }) stays false even though every web page is allowed.
const ALL_WEB = { origins: ["*://*/*"] };

export async function hasHostAccess(): Promise<boolean> {
  return (await browser.permissions.contains(ALL_URLS)) || (await browser.permissions.contains(ALL_WEB));
}

/** Must be the first await of a click handler, so Firefox still sees the user gesture. */
export function requestHostAccess(): Promise<boolean> {
  return browser.permissions.request(ALL_URLS);
}

export function hasNativeMessaging(): Promise<boolean> {
  return browser.permissions.contains({ permissions: ["nativeMessaging"] });
}

/** Calls fn whenever the add-on's permissions change (prompt, about:addons, another page). */
export function onPermissionsChanged(fn: () => void): void {
  browser.permissions.onAdded.addListener(fn);
  browser.permissions.onRemoved.addListener(fn);
}
