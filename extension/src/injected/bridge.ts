import { PROTOCOL_VERSION, type FromServiceToInjected } from "../shared/types.js";
import { validateInjectedMessage } from "../shared/validators.js";

(() => {
  const HANDSHAKE_EVENT = "vds:handshake:v1";
  const HELLO_EVENT = "vds:hello:v1";
  const MSG_SOURCE = "vds_main_untrusted";

  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

  // Firefox: objects created in a content script are not readable by page scripts, so the
  // nonce travels as a primitive string. The MAIN script may run before or after this one,
  // hence the two-way handshake: announce now, and answer its hello.
  const sendNonce = () => window.dispatchEvent(new CustomEvent(HANDSHAKE_EVENT, { detail: nonce }));
  window.addEventListener(HELLO_EVENT, sendNonce);
  sendNonce();

  function collectDomMetadata(): Record<string, unknown> {
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute("content") ?? undefined;
    const videos = Array.from(document.querySelectorAll("video"));
    const video = videos.find((v) => !v.paused) ?? videos[0];
    const poster = video?.getAttribute("poster") ?? undefined;
    let thumbnailUrl: string | undefined;
    for (const candidate of [poster, ogImage]) {
      if (!candidate) continue;
      try {
        const abs = new URL(candidate, location.href).toString();
        if (/^https?:/i.test(abs)) {
          thumbnailUrl = abs;
          break;
        }
      } catch {
        // ignore
      }
    }
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute("content") ?? undefined;
    const meta: Record<string, unknown> = {
      title: (window.top === window ? document.title : undefined) || ogTitle || undefined,
      thumbnailUrl,
      duration: video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined,
      width: video?.videoWidth || undefined,
      height: video?.videoHeight || undefined,
      isPlaying: video ? !video.paused : undefined
    };
    for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k];
    return meta;
  }

  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== window || !ev.data || typeof ev.data !== "object") return;
    const data = ev.data as { source?: unknown; nonce?: unknown; payload?: unknown };
    if (data.source !== MSG_SOURCE || data.nonce !== nonce) return;
    if (!data.payload || typeof data.payload !== "object") return;

    // Copy only primitive fields out of the (untrusted) page object.
    const raw = data.payload as Record<string, unknown>;
    const pagePayload: Record<string, unknown> = {};
    for (const key of ["kind", "url", "contentType", "duration", "width", "height", "isPlaying", "opaqueMseOnly", "captureId", "size", "tracks", "truncated"]) {
      const value = raw[key];
      if (value !== undefined && value !== null && typeof value !== "object" && typeof value !== "function") {
        pagePayload[key] = value;
      }
    }
    if (pagePayload.kind === "mse_event") return; // informational only, nothing to download

    const validated = validateInjectedMessage({
      v: PROTOCOL_VERSION,
      channel: "injected_to_service",
      // Recorder status is sent every few seconds: skip the DOM walk for it.
      payload: pagePayload.kind === "mse_capture" ? pagePayload : { ...collectDomMetadata(), ...pagePayload }
    });
    if (validated) {
      browser.runtime.sendMessage(validated).catch(() => {
        // Event page may be waking up; ignore transient errors
      });
    }
  });

  // Service -> injected: source refresh probes (expired signed URLs).
  browser.runtime.onMessage.addListener((msg: unknown) => {
    if (!msg || typeof msg !== "object") return undefined;
    const m = msg as FromServiceToInjected;
    if (m.v !== PROTOCOL_VERSION || m.channel !== "service_to_injected") return undefined;
    if (m.type === "mse_save") {
      if (typeof m.captureId !== "string" || !/^[0-9a-f]{16}$/.test(m.captureId)) return undefined;
      const name = typeof m.filenameBase === "string" ? m.filenameBase.replace(/\|/g, "_") : "stream";
      window.dispatchEvent(new CustomEvent("vds:mse-save:v1", { detail: `${nonce}|${m.captureId}|${name}` }));
      return Promise.resolve({ ok: true });
    }
    if (m.type !== "probe_refresh") return undefined;

    const candidates: string[] = [];
    document.querySelectorAll("video, audio, source").forEach((el) => {
      const src = (el as HTMLMediaElement).currentSrc || el.getAttribute("src");
      if (!src) return;
      try {
        const abs = new URL(src, location.href).toString();
        if (/^https?:/i.test(abs) && !candidates.includes(abs)) candidates.push(abs);
      } catch {
        // ignore
      }
    });
    if (candidates.length === 0) return undefined; // let another frame answer
    // Prefer a candidate on the same path as the expired URL.
    if (m.targetUrl) {
      const path = (() => {
        try {
          return new URL(m.targetUrl!).pathname;
        } catch {
          return "";
        }
      })();
      candidates.sort((a, b) => Number(new URL(b).pathname === path) - Number(new URL(a).pathname === path));
    }
    return Promise.resolve({ candidates, metadata: collectDomMetadata() });
  });
})();
