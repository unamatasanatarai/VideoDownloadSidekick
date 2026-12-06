<div align="center">

<img src="extension/bitmaps/logo-128-color.png" alt="Video Download Sidekick logo" width="96" />

# Video Download Sidekick

**Detect, remux, and download web video directly from your Firefox sidebar—self-contained in the browser, with an optional Sidekick for `yt-dlp` and `ffmpeg`.**

[![Firefox](https://img.shields.io/badge/Firefox-%E2%89%A5%20140.0-FF7139?logo=firefox-browser&logoColor=white)](https://www.mozilla.org/firefox/)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-blue)](#)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](extension/tsconfig.json)
[![Go](https://img.shields.io/badge/Go-Sidekick-00ADD8?logo=go&logoColor=white)](sidekick/go.mod)
[![Docker](https://img.shields.io/badge/Build-Docker-2496ED?logo=docker&logoColor=white)](Dockerfile)
[![License: GPL v2](https://img.shields.io/badge/License-GPL--2.0-green.svg)](LICENSE)

[Download Latest Release](https://github.com/unamatasanatarai/VideoDownloadSidekick/releases/latest) · [Quick Start](#quick-start) · [Optional Sidekick](#optional-sidekick) · [Developer Commands](#developer-commands)

</div>

---

## Why Video Download Sidekick?

Modern web video is rarely a single file. Streams are split across separate audio and video tracks, chunked into HLS or DASH playlists, or gated behind short-lived request headers.

Video Download Sidekick runs quietly in Firefox to turn those fragmented streams into ready-to-save media files—without leaving the tab, without copying network URLs into terminal windows, and without sending your browsing data anywhere. It works completely standalone in the browser, and pairs seamlessly with an optional Go companion (**Sidekick**) whenever you want `yt-dlp` extraction or `ffmpeg` muxing.

---

## Key Capabilities

### Automatic Stream Detection
Passively monitors page media requests and parses progressive files, HLS (`.m3u8`), and DASH (`.mpd`) manifests as you browse, surfacing available resolutions and audio tracks directly in the sidebar.

### In-Browser Remuxing (`libav.js` + OPFS)
Downloads segmented streams into Origin Private File System (OPFS) storage and remuxes separate video and audio tracks into clean files right inside the browser using a minimal WebAssembly `libav.js` build—no external tools required.

### Optional Sidekick
Need `yt-dlp` site extraction (such as YouTube) or full `ffmpeg` merging? Enable the lightweight Go **Sidekick**. It automatically fetches, SHA-256 verifies, and manages `yt-dlp`, `ffmpeg`, and Deno with zero manual setup.

### Smart Naming & Per-Site Defaults
Define wildcard or regex naming rules per domain, sanitize filenames for your OS automatically, and set per-site default actions (`Download`, `Save as…`, `Audio only`, or `Copy link`) and preferred quality (`highest` down to `360p`).

### Preview, Clip, Inspect & Local History
Preview streams, trim clips, inspect stream metadata, pin or blacklist entries, and browse past downloads in a local IndexedDB history view.

### Privacy-First & DRM-Respecting
- **Zero telemetry and no remote code execution.**
- **In-memory header replay:** Session headers (`Cookie`, `Authorization`, etc.) are held strictly in memory for active downloads via `declarativeNetRequest` and redacted in diagnostics.
- **No DRM circumvention:** Streams protected by EME/Widevine/PlayReady or `SAMPLE-AES` are detected and clearly marked as protected, never downloaded.

---

## How It Works

```text
1. Play a video on any page
2. Open the Video Download Sidekick sidebar (Ctrl+Shift+↑ on macOS, Alt+↑ elsewhere)
3. Choose a quality or action (Download, Save as…, Audio only, Clip, Inspect)
4. Save directly via the in-browser WASM pipeline—or route through sidekick for yt-dlp / ffmpeg
```

---

## What Makes It Different

| | In-Browser Pipeline | With Optional Sidekick |
|---|---|---|
| **Setup** | Extension only—no external binaries | One-line macOS installer (or `make sidekick-install`) |
| **Formats** | Progressive, HLS, DASH | Everything in-browser + `yt-dlp` extractors (e.g. YouTube) |
| **Muxing** | Minimal `libav.js` WebAssembly remuxer + OPFS | Full `ffmpeg` + `yt-dlp` + Deno (auto-downloaded & SHA-256 verified) |
| **Auth / Headers** | In-memory `declarativeNetRequest` header replay | Forwarded per-job in memory, never persisted |

---

## Quick Start

### 1. Run the Extension Locally in Firefox

**Prerequisites:** [Docker](https://www.docker.com/) (Docker Desktop or Colima) and **Firefox Desktop (`>= 140.0`)**.

```bash
# Build the toolchain image (first time only)
make docker-build

# Build the extension into ./dist/
make build
```

Load it in Firefox:
1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on...**
3. Select `dist/manifest.json`

The sidebar opens on install. Toggle it anytime with the toolbar button or `Ctrl+Shift+↑` (macOS) / `Alt+↑` (Linux/Windows). After editing code, run `make build` and click **Reload** in `about:debugging`.

---

## Optional Sidekick

The extension works on its own. Install Sidekick on macOS to unlock `yt-dlp` site support and `ffmpeg` merging:

```bash
curl -fsSL https://raw.githubusercontent.com/unamatasanatarai/VideoDownloadSidekick/main/install.sh | sh
```

Then click **Enable Sidekick** in the extension's settings or welcome page to grant the optional `nativeMessaging` permission.

[`install.sh`](install.sh) downloads the release binary for Apple Silicon or Intel, verifies it against `SHA256SUMS`, registers the native messaging host with Firefox, and bootstraps checksum-verified `yt-dlp`, `ffmpeg`, and Deno into `~/Library/Application Support/VideoSidekick/bin`.

**Uninstall:**

```bash
curl -fsSL https://raw.githubusercontent.com/unamatasanatarai/VideoDownloadSidekick/main/install.sh | sh -s -- --uninstall
```

> **Note for developers:** Run `make sidekick-install` to build `sidekick/` locally (requires Go `>= 1.22`) and register your development build. Use `./sidekick/sidekick install -no-tools` to skip downloading external binaries, or set `VDS_IGNORE_SYSTEM_TOOLS=1` to force the built-in tool paths.

---

## Developer Commands

All TypeScript, WebExtension, and Go builds run inside Docker via `make` (without slow bind mounts—sources are sent via `docker build` and artifacts copied out with `docker cp`):

| Command | Description |
|---|---|
| `make help` | Show all available commands and Firefox setup steps |
| `make docker-build` | Build the `vds-dev` Docker image (Node 24, Go, `ffmpeg`, `yt-dlp`, `web-ext`) |
| `make build` | Typecheck and bundle the extension into `./dist/` |
| `make package` | Build a distributable `.zip` in `./web-ext-artifacts/` |
| `make test` | Run Vitest (TypeScript) and `go test` (Go) suites in Docker |
| `make lint` | Validate `./dist/` with `web-ext lint` |
| `make check` | Rebuild Docker image and run typecheck, build, tests, lint, and Go build |
| `make sidekick` | Build the Go Sidekick binary (`./sidekick/sidekick`) |
| `make sidekick-install` | Build and register Sidekick with Firefox |
| `make sidekick-uninstall` | Unregister Sidekick from Firefox |
| `make clean` | Remove `dist/`, `web-ext-artifacts/`, and `sidekick/sidekick` |

---

## Testing & Quality

Run the full verification suite in one command:

```bash
make check
```

This runs:
- **TypeScript type checking:** `tsc --noEmit`
- **Bundling:** `esbuild` (`extension/esbuild.config.mjs`)
- **Unit tests:** `vitest run` (9 suites, 57 tests covering detection, HLS/DASH parsers, retry logic, `libav` remuxing, playlist discovery, actions, registry, and OS-safe naming)
- **Extension validation:** `web-ext lint --source-dir dist`
- **Go tests & build:** `go test -v ./...` and `go build ./cmd/sidekick`

---

## Project Structure

- `extension/` — Firefox Manifest V3 WebExtension (`src/service/`, `src/injected/`, `src/download_worker/`, `src/content/`, `src/shared/`, `tests/`, `vendor/libav/`)
- `sidekick/` — Optional Go Sidekick (`cmd/sidekick/`, `internal/{nm,ffmpeg,ytdlp,picker,installer,tools}/`)
- `tools/libav/` — Reproducible Docker build for the minimal `libav.js` WASM bundle
- `Dockerfile`, `Makefile`, `VERSION`, `.release.sh` — Containerized build, test, and `grel` release pipeline

---

## License

Licensed under the [GNU General Public License v2.0](LICENSE).
