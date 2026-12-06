import { describe, expect, it } from "vitest";
import { PlaylistDiscovery, isPlaylistCandidate } from "../src/service/playlist_discovery.js";
import { fetchManifest, manifestKindOf } from "../src/service/manifest_probe.js";
import { isSegmentUrl } from "../src/service/sniffer.js";

const HLS = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg0.ts\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST\n";

describe("playlist discovery", () => {
  it("only keeps GET responses that could hide a playlist", () => {
    expect(isPlaylistCandidate("GET", "text/plain; charset=utf-8", 900)).toBe(true);
    expect(isPlaylistCandidate("GET", "", undefined)).toBe(true);
    expect(isPlaylistCandidate("GET", "application/octet-stream", 4000)).toBe(true);
    expect(isPlaylistCandidate("POST", "text/plain", 900)).toBe(false);
    expect(isPlaylistCandidate("GET", "text/html", 900)).toBe(false);
    expect(isPlaylistCandidate("GET", "image/png", 900)).toBe(false);
    expect(isPlaylistCandidate("GET", "text/plain", 50_000_000)).toBe(false);
  });

  it("checks same-host candidates first, newest first, once each, with a cooldown", () => {
    const d = new PlaylistDiscovery();
    d.note(1, "https://other.example/config", {});
    d.note(1, "https://cdn.example/a", {});
    d.note(1, "https://cdn.example/b", {});
    const first = d.take(1, "https://cdn.example/v/seg0.ts", 100_000).map((c) => c.url);
    expect(first).toEqual(["https://cdn.example/b", "https://cdn.example/a", "https://other.example/config"]);
    expect(d.take(1, "https://cdn.example/v/seg1.ts", 105_000)).toEqual([]); // cooling down
    d.note(1, "https://cdn.example/c", {});
    expect(d.take(1, "https://cdn.example/v/seg2.ts", 120_000).map((c) => c.url)).toEqual(["https://cdn.example/c"]);
  });

  it("recognizes segments and playlists by content, whatever the URL", async () => {
    expect(isSegmentUrl("https://cdn.example/v/seg12.ts?x=1")).toBe(true);
    expect(isSegmentUrl("https://cdn.example/v/movie.mp4")).toBe(false);
    expect(manifestKindOf("\n#EXTM3U\n")).toBe("hls");
    expect(manifestKindOf('<?xml version="1.0"?><MPD type="static">')).toBe("dash");
    expect(manifestKindOf("{\"ok\":true}")).toBeNull();

    const fakeFetch = (async () => new Response(HLS, { status: 200, headers: { "content-type": "text/plain" } })) as typeof fetch;
    const found = await fetchManifest("https://cdn.example/api/source?id=7", "auto", fakeFetch);
    expect(found?.kind).toBe("hls");
    expect(found?.probe.durationS).toBe(12);
  });
});
