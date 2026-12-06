import type { SidekickInfo } from "../shared/types.js";

export const NATIVE_HOST_ID = "videodownload.sidekick";
export const ADDON_PROTOCOL_VERSION = 1;

const INFO_TIMEOUT_MS = 5000;
const RETRY_AFTER_FAILURE_MS = 30_000;

export interface NativeCommand {
  id: string;
  cmd: string;
  [key: string]: unknown;
}

export interface NativeEvent {
  id?: string;
  event?: string;
  ok?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface SidekickStatus {
  connected: boolean;
  info?: SidekickInfo;
  error?: string;
}

export class NativeClient {
  private port: browser.runtime.Port | null = null;
  private info: SidekickInfo | null = null;
  private lastError: string | null = null;
  private lastFailureAt = 0;
  private connecting: Promise<SidekickInfo> | null = null;
  private pending = new Map<string, { resolve: (v: NativeEvent) => void; reject: (e: Error) => void }>();
  private eventListeners = new Set<(ev: NativeEvent) => void>();
  private statusListeners = new Set<(s: SidekickStatus) => void>();

  onEvent(cb: (ev: NativeEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }

  onStatusChange(cb: (s: SidekickStatus) => void): void {
    this.statusListeners.add(cb);
  }

  getStatus(): SidekickStatus {
    return {
      connected: Boolean(this.port && this.info),
      info: this.info ?? undefined,
      error: this.lastError ?? undefined
    };
  }

  private emitStatus(): void {
    const status = this.getStatus();
    for (const cb of this.statusListeners) {
      try {
        cb(status);
      } catch {
        // listener errors must not break the client
      }
    }
  }

  /**
   * Connects (once) and performs the version handshake. Failed attempts are not retried
   * for 30 s unless `force` is set, so UI refreshes never spawn a host process per call.
   */
  connect(force = false): Promise<SidekickInfo> {
    if (this.port && this.info) return Promise.resolve(this.info);
    if (this.connecting) return this.connecting;
    if (!force && this.lastFailureAt && Date.now() - this.lastFailureAt < RETRY_AFTER_FAILURE_MS) {
      return Promise.reject(new Error(this.lastError ?? "Sidekick unavailable"));
    }
    this.connecting = this.doConnect()
      .catch((err: unknown) => {
        this.lastFailureAt = Date.now();
        this.lastError = err instanceof Error ? err.message : String(err);
        this.teardown();
        this.emitStatus();
        throw err instanceof Error ? err : new Error(String(err));
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  private async doConnect(): Promise<SidekickInfo> {
    const hasPerm = await browser.permissions.contains({ permissions: ["nativeMessaging"] });
    if (!hasPerm) throw new Error("Sidekick permission (nativeMessaging) not granted");

    const port = browser.runtime.connectNative(NATIVE_HOST_ID);
    this.port = port;

    port.onMessage.addListener((raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const msg = raw as NativeEvent;
      // Progress/events carry `event` and must not settle the pending command.
      if (msg.event === "tools") {
        // Sidekick finished setting up a tool (e.g. downloaded ffmpeg) after the handshake.
        if (this.info) {
          const tools = msg as unknown as Pick<SidekickInfo, "ffmpeg" | "ffmpegSetup" | "ytdlp">;
          this.info = { ...this.info, ffmpeg: tools.ffmpeg, ffmpegSetup: tools.ffmpegSetup, ytdlp: tools.ytdlp };
          this.emitStatus();
        }
        return;
      }
      if (msg.event) {
        for (const listener of this.eventListeners) listener(msg);
        return;
      }
      if (typeof msg.id === "string") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.ok === false) p.reject(new Error(msg.error || "Sidekick command failed"));
          else p.resolve(msg);
        }
      }
    });

    port.onDisconnect.addListener((p) => {
      const errMsg =
        (p as browser.runtime.Port & { error?: { message?: string } }).error?.message ??
        browser.runtime.lastError?.message ??
        "Sidekick disconnected";
      if (this.port !== port) return;
      this.lastError = errMsg;
      this.lastFailureAt = Date.now();
      this.port = null;
      this.info = null;
      for (const pending of this.pending.values()) pending.reject(new Error(errMsg));
      this.pending.clear();
      this.emitStatus();
    });

    const resp = await this.sendCommand({ id: crypto.randomUUID(), cmd: "info" }, INFO_TIMEOUT_MS);
    const info = resp as unknown as SidekickInfo;
    if (
      typeof info.protocol !== "number" ||
      typeof info.minAddonProtocol !== "number" ||
      info.minAddonProtocol > ADDON_PROTOCOL_VERSION ||
      info.protocol < ADDON_PROTOCOL_VERSION
    ) {
      throw new Error(
        `Incompatible Sidekick protocol (host=${String(info.protocol)}, addon=${ADDON_PROTOCOL_VERSION})`
      );
    }

    this.info = {
      protocol: info.protocol,
      minAddonProtocol: info.minAddonProtocol,
      name: String(info.name ?? ""),
      version: String(info.version ?? ""),
      ffmpeg: info.ffmpeg,
      ffmpegSetup: typeof info.ffmpegSetup === "string" ? info.ffmpegSetup : undefined,
      ytdlp: info.ytdlp,
      target: info.target
    };
    this.lastError = null;
    this.lastFailureAt = 0;
    this.emitStatus();
    return this.info;
  }

  sendCommand(cmd: NativeCommand, timeoutMs?: number): Promise<NativeEvent> {
    const port = this.port;
    if (!port) return Promise.reject(new Error("Sidekick is not connected"));
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = <T>(fn: (v: T) => void) => (v: T) => {
        clearTimeout(timer);
        fn(v);
      };
      this.pending.set(cmd.id, { resolve: settle(resolve), reject: settle(reject) });
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.pending.delete(cmd.id);
          reject(new Error(`Sidekick did not answer "${cmd.cmd}" in time`));
        }, timeoutMs);
      }
      try {
        port.postMessage(cmd);
      } catch (err) {
        this.pending.delete(cmd.id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private teardown(): void {
    const port = this.port;
    this.port = null;
    this.info = null;
    if (port) {
      try {
        port.disconnect();
      } catch {
        // ignore
      }
    }
  }

  disconnect(): void {
    this.teardown();
    this.emitStatus();
  }
}
