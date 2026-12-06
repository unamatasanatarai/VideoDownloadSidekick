import type { SmartNamingRule } from "./types.js";
import { sanitizeDownloadPath, sanitizeSegment } from "./sanitizer.js";

export interface NamingContext {
  title?: string;
  pageUrl: string;
  width?: number;
  height?: number;
  ext: string;
  vcodec?: string;
  acodec?: string;
  lang?: string;
  index?: number;
  now?: Date;
}

const MAX_REGEX_INPUT_LEN = 512;
const MAX_REGEX_PATTERN_LEN = 256;

function safeDomain(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname.replace(/^www\./i, "") || "unknown";
  } catch {
    return "unknown";
  }
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern
    .slice(0, MAX_REGEX_PATTERN_LEN)
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function matchRule(rule: SmartNamingRule, pageUrl: string): boolean {
  if (!rule.enabled || !rule.pattern) return false;
  const target = pageUrl.slice(0, MAX_REGEX_INPUT_LEN);
  try {
    if (rule.isRegex) {
      if (rule.pattern.length > MAX_REGEX_PATTERN_LEN) return false;
      const re = new RegExp(rule.pattern, "i");
      return re.test(target);
    }
    const domain = safeDomain(pageUrl);
    return wildcardToRegex(rule.pattern).test(domain) || wildcardToRegex(rule.pattern).test(target);
  } catch {
    return false;
  }
}

function applySafeReplace(value: string, pattern?: string, replacement = ""): string {
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LEN) return value;
  try {
    const bounded = value.slice(0, MAX_REGEX_INPUT_LEN);
    const re = new RegExp(pattern, "g");
    return bounded.replace(re, replacement);
  } catch {
    return value;
  }
}

export function formatFilename(ctx: NamingContext, rules: SmartNamingRule[] = [], smartNamingEnabled = true): string {
  const now = ctx.now ?? new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timestampStr = String(Math.floor(now.getTime() / 1000));
  const resolution = ctx.height ? `${ctx.height}p` : ctx.width ? `${ctx.width}w` : "unknown";

  const matchedRule = smartNamingEnabled
    ? rules.find((r) => matchRule(r, ctx.pageUrl))
    : undefined;

  let title = (ctx.title || "video").trim();
  if (matchedRule?.replacePattern) {
    title = applySafeReplace(title, matchedRule.replacePattern, matchedRule.replaceWith ?? "");
  }

  const tokens: Record<string, string> = {
    title: sanitizeSegment(title, "video"),
    domain: sanitizeSegment(safeDomain(ctx.pageUrl), "site"),
    resolution: sanitizeSegment(resolution, "unknown"),
    width: String(ctx.width ?? 0),
    height: String(ctx.height ?? 0),
    ext: sanitizeSegment(ctx.ext.replace(/^\./, ""), "mp4"),
    vcodec: sanitizeSegment(ctx.vcodec ?? "unknown", "unknown"),
    acodec: sanitizeSegment(ctx.acodec ?? "unknown", "unknown"),
    lang: sanitizeSegment(ctx.lang ?? "und", "und"),
    date: dateStr,
    timestamp: timestampStr,
    index: String(ctx.index ?? 1)
  };

  const template = matchedRule?.template || "{title}.{ext}";
  const rendered = template.replace(/\{([a-z]+)\}/gi, (_, key: string) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(tokens, k) ? (tokens[k] ?? "") : "";
  });

  return sanitizeDownloadPath(rendered, tokens.ext);
}

/**
 * Replaces the file name in computed ("folder/Name.mp4") with the user's edit, keeping the folder
 * and the real extension (a typed extension is dropped: the container decides it).
 */
export function applyNameOverride(computed: string, userName: string | undefined): string {
  if (!userName || !userName.trim()) return computed;
  const slash = computed.lastIndexOf("/");
  const dir = slash >= 0 ? computed.slice(0, slash + 1) : "";
  const file = computed.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const ext = dot > 0 ? file.slice(dot) : "";
  let base = userName.trim().replace(/[\\/]/g, "_");
  if (ext && base.toLowerCase().endsWith(ext.toLowerCase())) base = base.slice(0, -ext.length);
  return dir + sanitizeSegment(base + ext, `video${ext}`);
}
