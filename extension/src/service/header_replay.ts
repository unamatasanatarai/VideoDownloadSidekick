// Replays a page's identity headers (Referer, Origin) on the extension's own fetches through
// declarativeNetRequest session rules: fetch() cannot set Referer/Origin itself, and many CDNs
// refuse requests without them. Secrets (Cookie, Authorization) are never set here.

type HeaderAction = browser.declarativeNetRequest._RuleActionRequestHeaders;
type SessionRule = browser.declarativeNetRequest.Rule;

/** Rule ids at or above this are short-lived probe rules; job rules use lower ids. */
export const TEMP_RULE_BASE_ID = 1_000_000;
const TEMP_RULE_TIMEOUT_MS = 30_000;

function header(headers: Record<string, string> | undefined, name: string): string | undefined {
  return Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
}

export function replayHeaderActions(headers: Record<string, string> | undefined): HeaderAction[] {
  const actions: HeaderAction[] = [];
  const referer = header(headers, "referer");
  const origin = header(headers, "origin");
  if (referer) actions.push({ header: "Referer", operation: "set", value: referer });
  if (origin) actions.push({ header: "Origin", operation: "set", value: origin });
  return actions;
}

export function hostsOf(urls: Iterable<string | undefined>): string[] {
  const hosts = new Set<string>();
  for (const url of urls) {
    if (!url) continue;
    try {
      const h = new URL(url).hostname;
      if (h) hosts.add(h);
    } catch {
      // not a URL
    }
  }
  return [...hosts];
}

export function buildReplayRule(id: number, actions: HeaderAction[], domains: string[], tabIds: number[]): SessionRule {
  return {
    id,
    priority: 1,
    action: { type: "modifyHeaders", requestHeaders: actions },
    condition: { tabIds, requestDomains: domains, resourceTypes: ["xmlhttprequest", "media", "other"] }
  };
}

let nextTempRuleId = TEMP_RULE_BASE_ID;

/**
 * Runs fn (a fetch made by the background page, tabId -1) with headers replayed to url's host,
 * then removes the rule. Without replayable headers fn just runs.
 */
export async function withReplayHeaders<T>(
  url: string,
  headers: Record<string, string> | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const actions = replayHeaderActions(headers);
  const domains = hostsOf([url]);
  if (actions.length === 0 || domains.length === 0) return fn();
  const id = nextTempRuleId++;
  let installed = false;
  try {
    await browser.declarativeNetRequest.updateSessionRules({ addRules: [buildReplayRule(id, actions, domains, [-1])] });
    installed = true;
  } catch {
    // DNR unavailable: try without the headers
  }
  // Safety net in case fn never settles.
  const timer = installed
    ? setTimeout(() => void browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {}), TEMP_RULE_TIMEOUT_MS)
    : undefined;
  try {
    return await fn();
  } finally {
    if (installed) {
      clearTimeout(timer);
      await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
    }
  }
}
