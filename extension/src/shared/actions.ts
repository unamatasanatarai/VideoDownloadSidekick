import type { MediaGroup, MediaVariant, UserSettings } from "./types.js";

/** What the main button (and the keyboard shortcut) does with a media item. */
export type DefaultAction = "download" | "save_as" | "audio" | "copy_url";

export const DEFAULT_ACTIONS: readonly DefaultAction[] = ["download", "save_as", "audio", "copy_url"];

export const ACTION_LABELS: Record<DefaultAction, string> = {
  download: "Download",
  save_as: "Save as…",
  audio: "Audio only",
  copy_url: "Copy link"
};

export type PreferredQuality = "highest" | 2160 | 1440 | 1080 | 720 | 480 | 360;

export const PREFERRED_QUALITIES: readonly PreferredQuality[] = ["highest", 2160, 1440, 1080, 720, 480, 360];

export function isDefaultAction(v: unknown): v is DefaultAction {
  return typeof v === "string" && (DEFAULT_ACTIONS as readonly string[]).includes(v);
}

export function isPreferredQuality(v: unknown): v is PreferredQuality {
  return (PREFERRED_QUALITIES as readonly unknown[]).includes(v);
}

export function hostKey(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** The per-site choice for pageUrl's host (or a parent domain), else the global default. */
export function effectiveAction(
  settings: Pick<UserSettings, "defaultAction" | "defaultActionByHost">,
  pageUrl: string | undefined
): DefaultAction {
  const byHost = settings.defaultActionByHost ?? {};
  let host = hostKey(pageUrl);
  while (host) {
    const a = byHost[host];
    if (isDefaultAction(a)) return a;
    const dot = host.indexOf(".");
    if (dot < 0) break;
    host = host.slice(dot + 1);
  }
  return isDefaultAction(settings.defaultAction) ? settings.defaultAction : "download";
}

/**
 * The variant to offer first: the best one at or below the preferred height (variants are sorted
 * best first). Falls back to the smallest one above it, then to the first variant (audio-only
 * groups, unknown heights).
 */
export function preferredVariant(variants: MediaVariant[], pref: PreferredQuality | undefined): MediaVariant | undefined {
  if (variants.length === 0) return undefined;
  if (!pref || pref === "highest") return variants[0];
  const video = variants.filter((v) => v.hasVideo && typeof v.height === "number" && v.height > 0);
  if (video.length === 0) return variants[0];
  const fitting = video.filter((v) => v.height! <= pref);
  if (fitting.length > 0) return fitting[0];
  return [...video].sort((a, b) => a.height! - b.height!)[0];
}

/** The variant that "Audio only" should download for a group, or undefined to extract from the video. */
export function audioOnlyVariant(g: MediaGroup): MediaVariant | undefined {
  return g.variants.find((v) => !v.hasVideo && v.hasAudio);
}
