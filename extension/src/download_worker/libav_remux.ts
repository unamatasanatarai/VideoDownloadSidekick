/**
 * In-browser remux (stream copy, no re-encoding) with our minimal libav.js build.
 *
 * Merges a downloaded video track and a separate audio track into one file, and moves MPEG-TS
 * (and raw AAC/MP3/AC-3) into MP4/M4A. Inputs are read from OPFS `File`s and the output is
 * written straight into an OPFS sync access handle, so memory stays bounded for large files.
 */
import type { ContainerFormat } from "../shared/types.js";

/** Whether the build copied libav.js to dist/download_worker/libav/libav.mjs (injected by esbuild). */
declare const LIBAV_BUNDLED: boolean;

export interface RemuxTarget {
  /** libav muxer name. */
  format: string;
  /** Extension of the resulting file. */
  ext: string;
}

const TARGETS: Partial<Record<ContainerFormat, RemuxTarget>> = {
  mp4: { format: "mp4", ext: "mp4" },
  m4a: { format: "ipod", ext: "m4a" },
  mkv: { format: "matroska", ext: "mkv" },
  webm: { format: "webm", ext: "webm" }
};

/**
 * Decides whether the downloaded track(s) should be remuxed, and into what.
 * Returns null when the main file already is the requested container and there is no separate
 * audio to merge (e.g. concatenated fMP4), or when the request keeps the original container.
 */
export function planRemux(
  container: ContainerFormat,
  mainExt: string | undefined,
  audioExt: string | undefined
): RemuxTarget | null {
  let target = TARGETS[container];
  if (!target) return null;
  // WebM (VP8/VP9 + Vorbis/Opus) stays WebM: Vorbis cannot go into MP4.
  if (container === "mp4" && mainExt === "webm" && (audioExt === undefined || audioExt === "webm")) {
    target = TARGETS.webm!;
  }
  if (!audioExt && mainExt === target.ext) return null;
  return target;
}

/** Seconds of a libav.js packet's DTS (or PTS), or null when it has none. */
export function packetTime(p: LibavPacket): number | null {
  const pick = (lo?: number, hi?: number): number | null => {
    if (lo === undefined || hi === undefined) return null;
    if (hi === -0x80000000 && lo === 0) return null; // AV_NOPTS_VALUE
    return hi * 0x100000000 + (lo >>> 0);
  };
  const ts = pick(p.dts, p.dtshi) ?? pick(p.pts, p.ptshi);
  if (ts === null || !p.time_base_num || !p.time_base_den) return null;
  return (ts * p.time_base_num) / p.time_base_den;
}

// --- libav.js surface we use -------------------------------------------------

export interface LibavPacket {
  data: Uint8Array;
  pts?: number;
  ptshi?: number;
  dts?: number;
  dtshi?: number;
  time_base_num?: number;
  time_base_den?: number;
  stream_index?: number;
}

interface LibavStream {
  index: number;
  codecpar: number;
  codec_type: number;
  time_base_num: number;
  time_base_den: number;
}

interface LibavInstance {
  EAGAIN: number;
  AVERROR_EOF: number;
  onblockread?: (name: string, pos: number, len: number) => void | Promise<void>;
  onwrite?: (name: string, pos: number, data: Uint8Array) => void;
  mkblockreaderdev(name: string, size: number): Promise<void>;
  ff_block_reader_dev_send(name: string, pos: number, data: Uint8Array | null, opts?: { error?: unknown }): Promise<void>;
  mkwriterdev(name: string): Promise<void>;
  unlink(name: string): Promise<void>;
  ff_init_demuxer_file(name: string): Promise<[number, LibavStream[]]>;
  ff_init_muxer(
    opts: { format_name: string; filename: string; open: boolean; codecpars: boolean },
    streams: [number, number, number][]
  ): Promise<[number, number, number, number[]]>;
  avformat_write_header(oc: number, opts: number): Promise<number>;
  ff_read_frame_multi(
    fmt: number,
    pkt: number,
    opts: { limit: number; unify: boolean }
  ): Promise<[number, Record<number, LibavPacket[]>]>;
  ff_write_multi(oc: number, pkt: number, packets: LibavPacket[], interleave?: boolean): Promise<void>;
  av_write_trailer(oc: number): Promise<number>;
  ff_free_muxer(oc: number, pb: number): Promise<void>;
  avformat_close_input_js(fmt: number): Promise<void>;
  av_packet_alloc(): Promise<number>;
  av_packet_free_js(pkt: number): Promise<void>;
  ff_error?(code: number): Promise<string>;
}

interface LibavModule {
  LibAV(opts: { noworker: boolean; base: string; factory: unknown }): Promise<LibavInstance>;
}

interface LoadedLibav {
  mod: LibavModule;
  /** The emscripten factory, passed to LibAV() so libav.js never loads code from a computed URL. */
  factory: unknown;
}

const AVMEDIA_TYPE_VIDEO = 0;
const AVMEDIA_TYPE_AUDIO = 1;
/** How much is read from OPFS per block-device request (libav itself asks for ~32 KiB). */
const READ_CHUNK = 1 << 20;
/** Packet bytes pulled from one input per demux call. */
const DEMUX_LIMIT = 2 << 20;

export function isLibavBundled(): boolean {
  return typeof LIBAV_BUNDLED === "boolean" && LIBAV_BUNDLED;
}

let modulePromise: Promise<LoadedLibav> | null = null;

function loadModule(): Promise<LoadedLibav> {
  if (!isLibavBundled()) return Promise.reject(new Error("libav.js is not bundled in this build"));
  if (!modulePromise) {
    modulePromise = Promise.all([
      // @ts-expect-error copied into dist by esbuild.config.mjs; not a TypeScript module
      import("./libav/libav.mjs") as Promise<{ default: LibavModule }>,
      // @ts-expect-error copied into dist by esbuild.config.mjs; not a TypeScript module
      import("./libav/libav.wasm.mjs") as Promise<{ default: unknown }>
    ]).then(([m, f]) => ({ mod: m.default, factory: f.default }));
    modulePromise.catch(() => {
      modulePromise = null;
    });
  }
  return modulePromise;
}

// One remux at a time: each holds a wasm heap, and they are CPU-bound anyway.
let queue: Promise<unknown> = Promise.resolve();

export interface RemuxOptions {
  inputs: File[];
  target: RemuxTarget;
  output: FileSystemSyncAccessHandle;
  signal: AbortSignal;
  /** Called with 0..1 as input is consumed. */
  onProgress?: (fraction: number) => void;
}

export function remux(opts: RemuxOptions): Promise<void> {
  const run = queue.then(() => remuxNow(opts));
  queue = run.catch(() => undefined);
  return run;
}

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

async function check(libav: LibavInstance, ret: number, what: string): Promise<void> {
  if (ret >= 0) return;
  const detail = libav.ff_error ? await libav.ff_error(ret).catch(() => String(ret)) : String(ret);
  throw new Error(`${what} failed: ${detail}`);
}

interface Input {
  name: string;
  file: File;
  fmt: number;
  /** Input stream index -> output stream index (only mapped streams are kept). */
  map: Map<number, number>;
  queue: LibavPacket[];
  eof: boolean;
  /** Last known timestamp, used for packets that carry none. */
  lastTime: number;
}

async function remuxNow({ inputs, target, output, signal, onProgress }: RemuxOptions): Promise<void> {
  if (signal.aborted) throw abortError();
  const { mod, factory } = await loadModule();
  const libav = await mod.LibAV({ noworker: true, base: new URL("./libav", self.location.href).href, factory });

  const files = new Map<string, File>();
  const opened: Input[] = [];
  const outName = `out.${target.ext}`;
  let writeError: unknown = null;
  let oc = 0;
  let pb = 0;
  let pkt = 0;

  libav.onblockread = async (name, pos, len) => {
    const file = files.get(name);
    if (!file) throw new Error(`Unknown input ${name}`);
    const end = Math.min(file.size, pos + Math.max(len, READ_CHUNK));
    const data = new Uint8Array(await file.slice(pos, end).arrayBuffer());
    await libav.ff_block_reader_dev_send(name, pos, data);
  };
  libav.onwrite = (_name, pos, data) => {
    try {
      let done = 0;
      while (done < data.byteLength) {
        const n = output.write(data.subarray(done), { at: pos + done });
        if (n <= 0) throw new DOMException("Browser storage refused the write", "QuotaExceededError");
        done += n;
      }
    } catch (err) {
      writeError ??= err;
    }
  };

  try {
    output.truncate(0);
    await libav.mkwriterdev(outName);

    // Open every input; with a separate audio file, only video is taken from the first one.
    const selected: [number, number, number][] = [];
    for (const [i, file] of inputs.entries()) {
      const name = `in${i}`;
      files.set(name, file);
      await libav.mkblockreaderdev(name, file.size);
      const [fmt, streams] = await libav.ff_init_demuxer_file(name);
      const input: Input = { name, file, fmt, map: new Map(), queue: [], eof: false, lastTime: 0 };
      opened.push(input);
      const wanted =
        inputs.length > 1 && i === 0
          ? [AVMEDIA_TYPE_VIDEO]
          : inputs.length > 1
            ? [AVMEDIA_TYPE_AUDIO]
            : [AVMEDIA_TYPE_VIDEO, AVMEDIA_TYPE_AUDIO];
      for (const st of streams) {
        if (!wanted.includes(st.codec_type)) continue; // drop data/subtitle streams (e.g. timed ID3)
        input.map.set(st.index, selected.length);
        selected.push([st.codecpar, st.time_base_num, st.time_base_den]);
      }
    }
    if (selected.length === 0) throw new Error("No audio or video streams to remux");

    [oc, , pb] = await libav.ff_init_muxer(
      { format_name: target.format, filename: outName, open: true, codecpars: true },
      selected
    );
    await check(libav, await libav.avformat_write_header(oc, 0), "Writing the header");
    pkt = await libav.av_packet_alloc();

    const total = inputs.reduce((sum, f) => sum + f.size, 0) || 1;
    let consumed = 0;

    const refill = async (input: Input): Promise<void> => {
      while (input.queue.length === 0 && !input.eof) {
        const [ret, packets] = await libav.ff_read_frame_multi(input.fmt, pkt, { limit: DEMUX_LIMIT, unify: true });
        for (const p of packets[0] ?? []) {
          consumed += p.data.byteLength;
          const out = input.map.get(p.stream_index ?? 0);
          if (out === undefined) continue;
          p.stream_index = out;
          input.queue.push(p);
        }
        if (ret === libav.AVERROR_EOF) input.eof = true;
        else if (ret < 0 && ret !== -libav.EAGAIN) await check(libav, ret, "Reading the input");
      }
    };

    // Interleave by timestamp so the muxer never has to buffer one whole track.
    for (;;) {
      if (signal.aborted) throw abortError();
      for (const input of opened) await refill(input);
      const live = opened.filter((i) => i.queue.length > 0);
      if (live.length === 0) break;

      const batch: LibavPacket[] = [];
      while (batch.length < 512) {
        let best: Input | null = null;
        let bestTime = Infinity;
        for (const input of opened) {
          const head = input.queue[0];
          if (!head) {
            if (!input.eof) {
              best = null; // this input must be refilled before we can choose
              break;
            }
            continue;
          }
          const t = packetTime(head) ?? input.lastTime;
          if (t < bestTime) {
            bestTime = t;
            best = input;
          }
        }
        if (!best) break;
        best.lastTime = bestTime;
        batch.push(best.queue.shift()!);
      }
      if (batch.length > 0) await libav.ff_write_multi(oc, pkt, batch);
      if (writeError) throw writeError;
      onProgress?.(Math.min(1, consumed / total));
    }

    await check(libav, await libav.av_write_trailer(oc), "Finishing the file");
    if (writeError) throw writeError;
    output.flush();
  } finally {
    libav.onblockread = undefined;
    libav.onwrite = undefined;
    if (pkt) await libav.av_packet_free_js(pkt).catch(() => {});
    if (oc) await libav.ff_free_muxer(oc, pb).catch(() => {});
    for (const input of opened) await libav.avformat_close_input_js(input.fmt).catch(() => {});
    for (const name of [...files.keys(), outName]) await libav.unlink(name).catch(() => {});
  }
}
