import esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const watch = process.argv.includes("--watch");
const distDir = resolve("dist");

if (existsSync(distDir)) {
  for (const entry of readdirSync(distDir)) {
    rmSync(resolve(distDir, entry), { recursive: true, force: true });
  }
} else {
  mkdirSync(distDir, { recursive: true });
}

// Our minimal libav.js build (tools/libav/build.sh), loaded lazily by the download worker for remuxing.
const libavDir = "vendor/libav";
const libavFiles = existsSync(libavDir)
  ? readdirSync(libavDir).filter((f) => /\.(mjs|wasm|md)$/.test(f))
  : [];
const libavFrontend = libavFiles.find((f) => /^libav-.*\.mjs$/.test(f) && !f.includes(".wasm.")) ?? null;
const libavFactory = libavFiles.find((f) => /^libav-.*\.wasm\.mjs$/.test(f)) ?? null;
if (libavFrontend && !libavFactory) throw new Error("vendor/libav has no .wasm.mjs factory next to " + libavFrontend);

// We always hand LibAV() the factory we imported ourselves (libav_remux.ts), so the frontend's own
// loader (dynamic import/require/importScripts/<script> of a computed URL) is dead code. Cutting it
// keeps unvetted dynamic loading out of the add-on, which is also what `web-ext lint` flags.
const LIBAV_LOADER_START = 'if(mode==="worker"){}else if(useES6){return import(toImport)';
const LIBAV_LOADER_END = "document.body.appendChild(scr)})).then((function(){return libav.factories[toImport]=LibAVFactory}))}";
function stripLibavLoader(src) {
  const start = src.indexOf(LIBAV_LOADER_START);
  const end = src.indexOf(LIBAV_LOADER_END, start);
  if (start < 0 || end < 0 || src.indexOf(LIBAV_LOADER_START, start + 1) >= 0) {
    throw new Error("libav.js loader not found where expected: update stripLibavLoader in esbuild.config.mjs for this libav.js version");
  }
  return (
    src.slice(0, start) +
    'if(mode==="worker"){}else{return Promise.reject(new Error("libav.js: pass opts.factory"))}' +
    src.slice(end + LIBAV_LOADER_END.length)
  );
}
if (!libavFrontend) console.warn("vendor/libav is missing: in-browser remux is disabled (run tools/libav/build.sh from the repository root)");

function copyStaticAssets() {
  const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
  if (existsSync("../VERSION")) {
    const version = readFileSync("../VERSION", "utf8").trim();
    if (version) manifest.version = version;
  }
  writeFileSync(resolve(distDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  cpSync("_locales", resolve(distDir, "_locales"), { recursive: true });
  cpSync("bitmaps", resolve(distDir, "bitmaps"), { recursive: true });
  cpSync("src/content", resolve(distDir, "content"), {
    recursive: true,
    filter: (src) => !src.endsWith(".ts")
  });
  if (libavFrontend) {
    mkdirSync(resolve(distDir, "download_worker/libav"), { recursive: true });
    // Fixed names let the worker import both with literal paths. The factory finds its .wasm.wasm
    // next to itself (import.meta.url), so that file keeps its versioned name.
    for (const f of libavFiles) {
      if (f === libavFrontend || f === libavFactory) continue;
      cpSync(resolve(libavDir, f), resolve(distDir, "download_worker/libav", f));
    }
    writeFileSync(
      resolve(distDir, "download_worker/libav/libav.mjs"),
      stripLibavLoader(readFileSync(resolve(libavDir, libavFrontend), "utf8"))
    );
    cpSync(resolve(libavDir, libavFactory), resolve(distDir, "download_worker/libav/libav.wasm.mjs"));
  }
}

const moduleEntryPoints = {
  "service/main": "src/service/main.ts",
  "download_worker/runner": "src/download_worker/runner.ts",
  "download_worker/worker": "src/download_worker/worker.ts",
  "content/panel": "src/content/panel.ts",
  "content/history": "src/content/history.ts",
  "content/details": "src/content/details.ts",
  "content/smartnaming": "src/content/smartnaming.ts",
  "content/options": "src/content/options.ts",
  "content/onboarding": "src/content/onboarding.ts"
};

// Content scripts registered via scripting.registerContentScripts run as classic scripts.
const classicEntryPoints = {
  "injected/main_untrusted": "src/injected/main_untrusted.ts",
  "injected/bridge": "src/injected/bridge.ts"
};

const common = {
  outdir: distDir,
  bundle: true,
  target: ["firefox140"],
  sourcemap: false,
  minify: false,
  logLevel: "info",
  define: { LIBAV_BUNDLED: JSON.stringify(Boolean(libavFrontend)) },
  external: ["./libav/libav.mjs", "./libav/libav.wasm.mjs"]
};

const contexts = [
  await esbuild.context({ ...common, entryPoints: moduleEntryPoints, format: "esm", splitting: false }),
  await esbuild.context({ ...common, entryPoints: classicEntryPoints, format: "iife" })
];

copyStaticAssets();

if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
  console.log("Watching for changes...");
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
}
