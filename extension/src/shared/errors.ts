import type { ErrorCode } from "./types.js";

export interface ErrorGuidance {
  i18nKey: string;
  fallbackMessage: string;
  remedy: string;
}

export const ERROR_GUIDANCE: Record<ErrorCode, ErrorGuidance> = {
  network: {
    i18nKey: "errNetwork",
    fallbackMessage: "Network error while fetching media.",
    remedy: "Check your internet connection and click Retry."
  },
  http_404: {
    i18nKey: "errHttp404",
    fallbackMessage: "Media resource was not found (HTTP 404).",
    remedy: "Re-open the source page to obtain fresh media links."
  },
  source_expired: {
    i18nKey: "errSourceExpired",
    fallbackMessage: "Signed media URL expired (403/410) and could not be refreshed.",
    remedy: "Reload the source page and start the download again."
  },
  protected: {
    i18nKey: "errProtected",
    fallbackMessage: "DRM-protected media cannot be downloaded.",
    remedy: "This stream uses DRM (EME/Widevine/PlayReady) and is unsupported."
  },
  disk_space: {
    i18nKey: "errDiskSpace",
    fallbackMessage: "Insufficient disk space in browser storage.",
    remedy: "Free disk space or enable the native sidekick for direct-to-disk streaming."
  },
  unsupported: {
    i18nKey: "errUnsupported",
    fallbackMessage: "This stream format or codec requires the native sidekick.",
    remedy: "Install and enable the native sidekick to transcode or extract this media."
  },
  sidekick_unavailable: {
    i18nKey: "errSideKickUnavailable",
    fallbackMessage: "SideKick is unavailable or incompatible.",
    remedy: "Install or update videodownload.sidekick, or switch backend to Auto/WASM."
  },
  invalid_request: {
    i18nKey: "errUnknown",
    fallbackMessage: "Invalid download specification.",
    remedy: "Try re-selecting the media variant."
  },
  unknown: {
    i18nKey: "errUnknown",
    fallbackMessage: "Download failed unexpectedly.",
    remedy: "Inspect diagnostics and retry."
  }
};

export function getLocalizedError(code: ErrorCode): { message: string; remedy: string } {
  const entry = ERROR_GUIDANCE[code] ?? ERROR_GUIDANCE.unknown;
  let message = entry.fallbackMessage;
  try {
    if (typeof browser !== "undefined" && browser.i18n?.getMessage) {
      const translated = browser.i18n.getMessage(entry.i18nKey);
      if (translated) message = translated;
    }
  } catch {
    // Fallback to English string outside extension runtime (e.g. Vitest).
  }
  return { message, remedy: entry.remedy };
}
