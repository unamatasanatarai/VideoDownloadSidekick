import { describe, expect, it } from "vitest";
import { parseDashManifest } from "../src/download_worker/dash_parser.js";
import { parseHlsPlaylist } from "../src/download_worker/hls_parser.js";
import { probeDash, probeHls } from "../src/service/manifest_probe.js";
import { MediaRegistry } from "../src/service/registry.js";
import { classifyMediaResponse, isSegmentResponse, pickReplayHeaders } from "../src/service/sniffer.js";
import { MIN_CAPTURE_BYTES, StreamCaptures } from "../src/service/stream_captures.js";
import { downloadIdFromOpfsName, opfsFilenameForJob } from "../src/download_worker/opfs.js";

const MPD = `<MPD type="static" mediaPresentationDuration="PT10S"><Period>
  <AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="900" width="640" height="360"/></AdaptationSet>
  <AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="2" bandwidth="100" codecs="mp4a.40.2"/></AdaptationSet>
</Period></MPD>`;

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,LANGUAGE="en",URI="audio_en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"
360p.m3u8?token=abc
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"
720p.m3u8?token=abc
`;

describe("DASH parser edge cases", () => {
  it("parses self-closing Representations under an AdaptationSet-level SegmentTemplate", () => {
    const mpd = `<MPD type="static" mediaPresentationDuration="PT8S"><Period>
      <AdaptationSet mimeType="video/mp4">
        <SegmentTemplate timescale="1" duration="4" startNumber="0" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
        <Representation id="hd" bandwidth="3000000" width="1280" height="720"/>
        <Representation id="sd" bandwidth="800000" width="640" height="360"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio"><SegmentTemplate timescale="1" duration="4" media="a/$Number$.m4s"/>
        <Representation id="a" bandwidth="128000" codecs="mp4a.40.2"/>
      </AdaptationSet>
    </Period></MPD>`;
    const parsed = parseDashManifest(mpd, "https://cdn.example.com/v/manifest.mpd");
    expect(parsed.representations.map((r) => r.id)).toEqual(["hd", "sd", "a"]);
    const hd = parsed.representations[0]!;
    expect(hd.initUri).toBe("https://cdn.example.com/v/hd/init.mp4");
    // startNumber="0" must not be coerced to 1
    expect(hd.segments.map((s) => s.uri)).toEqual([
      "https://cdn.example.com/v/hd/0.m4s",
      "https://cdn.example.com/v/hd/1.m4s"
    ]);
    expect(parsed.representations[2]?.mimeType).toBe("audio/mp4");
  });

  it("scopes BaseURL to its element and concatenates multi-period representations", () => {
    const mpd = `<MPD type="static"><BaseURL>https://media.example.com/root/</BaseURL>
      <Period duration="PT4S"><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1" width="1" height="1">
        <BaseURL>p1.mp4</BaseURL><SegmentBase indexRange="0-100"/></Representation></AdaptationSet></Period>
      <Period duration="PT4S"><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1" width="1" height="1">
        <BaseURL>p2.mp4</BaseURL><SegmentBase indexRange="0-100"/></Representation></AdaptationSet></Period>
    </MPD>`;
    const parsed = parseDashManifest(mpd, "https://elsewhere.example.com/m.mpd");
    expect(parsed.representations).toHaveLength(1);
    expect(parsed.representations[0]!.segments.map((s) => s.uri)).toEqual([
      "https://media.example.com/root/p1.mp4",
      "https://media.example.com/root/p2.mp4"
    ]);
  });
});

describe("HLS media sequence", () => {
  it("numbers segments from EXT-X-MEDIA-SEQUENCE (AES-128 default IV)", () => {
    const pl = parseHlsPlaylist(`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:41\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n`, "https://x.example/p.m3u8");
    expect(pl.segments.map((s) => s.sequence)).toEqual([41, 42]);
    expect(pl.isLive).toBe(true);
  });
});

describe("manifest probe", () => {
  it("expands an HLS master into qualities with their audio rendition", () => {
    const probe = probeHls(MASTER, "https://cdn.example.com/master.m3u8");
    expect(probe.variants.map((v) => v.height)).toEqual([360, 720]);
    expect(probe.audioTracks[0]?.url).toBe("https://cdn.example.com/audio_en.m3u8");
    expect(probe.variants[1]?.audioTrackId).toBe(probe.audioTracks[0]?.id);
    expect(probe.childUrls).toContain("https://cdn.example.com/720p.m3u8");
  });

  it("lists DASH video representations and audio tracks", () => {
    const mpd = `<MPD type="static" mediaPresentationDuration="PT10S"><Period>
      <AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="900" width="640" height="360"/></AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="2" bandwidth="100" codecs="mp4a.40.2"/></AdaptationSet>
    </Period></MPD>`;
    const probe = probeDash(mpd, "https://cdn.example.com/m.mpd");
    expect(probe.variants).toHaveLength(1);
    expect(probe.variants[0]?.representationId).toBe("1");
    expect(probe.audioTracks).toHaveLength(1);
    expect(probe.durationS).toBe(10);
  });
});

describe("registry dedup", () => {
  const base = { tabId: 7, pageUrl: "https://site.example/watch", isRange: false, hasVideo: true, hasAudio: true, requestHeaders: {} };

  it("drops child playlists and replaces the master with real variants", () => {
    const reg = new MediaRegistry();
    // The player fetches a child playlist before the master has been probed.
    reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/720p.m3u8?token=abc", contentType: "", extension: "mp4", kind: "hls" });
    reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/master.m3u8", contentType: "", extension: "mp4", kind: "hls" });
    expect(reg.getTabGroups(7)).toHaveLength(2);

    const probe = probeHls(MASTER, "https://cdn.example.com/master.m3u8");
    expect(reg.applyManifestProbe(7, "https://cdn.example.com/master.m3u8", probe)).toBe(true);
    const groups = reg.getTabGroups(7);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.variants.map((v) => v.height)).toEqual([720, 360]);
    expect(groups[0]!.variants[0]!.pipeline.selection.audio?.url).toBe("https://cdn.example.com/audio_en.m3u8");

    // Later child detections are ignored.
    const again = reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/360p.m3u8?token=zzz", contentType: "", extension: "mp4", kind: "hls" });
    expect(again).toBeNull();
  });

  it("ignores small progressive hits (segments) on a streaming page and keeps replay headers", () => {
    const reg = new MediaRegistry();
    reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/master.m3u8", contentType: "", extension: "mp4", kind: "hls" });
    const seg = reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/seg1.mp4", contentType: "video/mp4", extension: "mp4", kind: "direct", size: 500_000 });
    expect(seg).toBeNull();

    const file = { ...base, tabId: 8, url: "https://cdn.example.com/movie.mp4", contentType: "video/mp4", extension: "mp4", kind: "direct" as const, size: 50_000_000 };
    reg.addNetworkDetection({ ...file, requestHeaders: { Referer: "https://site.example/watch" } });
    reg.addNetworkDetection({ ...file, requestHeaders: {} }); // page-reported duplicate
    expect(reg.getTabGroups(8)[0]!.variants[0]!.sources[0]!.requestHeaders).toEqual({ Referer: "https://site.example/watch" });
  });

  it("keeps a small file a <video> element plays, whatever order requests arrive in", () => {
    const reg = new MediaRegistry();
    reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/master.m3u8", contentType: "", extension: "mp4", kind: "hls" });
    const clip = { ...base, url: "https://cdn.example.com/clip.mp4", contentType: "video/mp4", extension: "mp4", kind: "direct" as const, size: 1_200_000 };
    expect(reg.addNetworkDetection({ ...clip, fromMediaElement: true })).not.toBeNull();
    // A later stream detection prunes segment-like files, but not the element's own source.
    reg.addNetworkDetection({ ...base, url: "https://cdn.example.com/other.mpd", contentType: "", extension: "mp4", kind: "dash" });
    expect(reg.getTabGroups(7).some((g) => g.variants.some((v) => v.sources[0]!.url.endsWith("clip.mp4")))).toBe(true);
  });

  it("does not re-add the unparsed placeholder when the player re-fetches a probed manifest", () => {
    const reg = new MediaRegistry();
    const mpdUrl = "https://cdn.example.com/stream.mpd";
    reg.addNetworkDetection({ ...base, url: mpdUrl, contentType: "", extension: "mp4", kind: "dash" });
    reg.applyManifestProbe(7, mpdUrl, probeDash(MPD, mpdUrl));
    const before = reg.getTabGroups(7)[0]!.variants.map((v) => v.id);
    const again = reg.addNetworkDetection({ ...base, url: mpdUrl, contentType: "", extension: "mp4", kind: "dash", requestHeaders: { Referer: "https://site.example/new" } });
    expect(again?.isNewVariant).toBe(false);
    const variants = reg.getTabGroups(7)[0]!.variants;
    expect(variants.map((v) => v.id)).toEqual(before);
    expect(variants[0]!.sources[0]!.requestHeaders).toEqual({ Referer: "https://site.example/new" });
  });
});

describe("sniffer", () => {
  it("never keeps secret headers for replay", () => {
    expect(pickReplayHeaders({ Cookie: "a=1", Authorization: "Bearer x", Referer: "https://r.example/", "User-Agent": "UA" })).toEqual({
      Referer: "https://r.example/",
      "User-Agent": "UA"
    });
  });

  it("leaves YouTube MSE chunks to the Sidekick path", () => {
    expect(classifyMediaResponse("https://rr1---sn-x.googlevideo.com/videoplayback?itag=22", "video/mp4", 200, 5_000_000)).toBeNull();
    expect(classifyMediaResponse("https://cdn.example.com/a.mp4", "video/mp4", 200, 5_000_000)?.kind).toBe("direct");
  });

  it("ignores stream segments even when served as video/mp4", () => {
    expect(classifyMediaResponse("https://cdn.example.com/v/seg_12.m4s", "video/mp4", 200, 5_000_000)).toBeNull();
    expect(classifyMediaResponse("https://cdn.example.com/v/seg_12.ts", "video/mp2t", 200, 5_000_000)).toBeNull();
  });

  it("lists a file first seen mid-range, with its full size", () => {
    const url = "https://cdn.example.com/movie.mp4";
    expect(classifyMediaResponse(url, "video/mp4", 206, 1_000_000, "bytes 0-999999/90000000", "bytes=0-")?.size).toBe(90_000_000);
    expect(classifyMediaResponse(url, "video/mp4", 206, 1_000_000, "bytes 5000000-5999999/90000000", "bytes=5000000-")?.size).toBe(90_000_000);
  });

  it("finds media served under generic types and extensionless URLs", () => {
    const big = 5_000_000;
    // Content-Disposition names the file.
    expect(
      classifyMediaResponse("https://cdn.example.com/dl/9f3a", "application/octet-stream", 200, big, undefined, undefined, undefined, {
        contentDisposition: 'attachment; filename="My Clip.MP4"'
      })?.extension
    ).toBe("mp4");
    // The query names it.
    expect(classifyMediaResponse("https://cdn.example.com/get?file=talk.webm", "application/octet-stream", 200, big)?.extension).toBe("webm");
    expect(classifyMediaResponse("https://cdn.example.com/stream?id=7&mime=audio%2Fmp4", "", 200, big)?.hasVideo).toBe(false);
    // A media element loaded it.
    expect(classifyMediaResponse("https://cdn.example.com/v/42", "application/octet-stream", 200, big, undefined, undefined, 0, { fromMediaElement: true })?.kind).toBe("direct");
    // Unknown video/* subtype.
    expect(classifyMediaResponse("https://cdn.example.com/v/42", "video/x-something", 200, big)?.kind).toBe("direct");
    // Nothing says it is media.
    expect(classifyMediaResponse("https://cdn.example.com/v/42", "application/octet-stream", 200, big)).toBeNull();
  });

  it("never lists pages, JSON or images, whatever the URL says", () => {
    expect(classifyMediaResponse("https://example.com/watch/clip.mp4", "text/html", 200, 5_000_000)).toBeNull();
    expect(classifyMediaResponse("https://example.com/api?file=clip.mp4", "application/json", 200, 5_000_000)).toBeNull();
    expect(classifyMediaResponse("https://example.com/thumb?src=clip.mp4", "image/jpeg", 200, 5_000_000)).toBeNull();
  });

  it("knows segments by content type as well as by path", () => {
    expect(isSegmentResponse("https://cdn.example.com/chunk?n=4", "video/MP2T")).toBe(true);
    expect(isSegmentResponse("https://cdn.example.com/chunk?n=4", "video/iso.segment")).toBe(true);
    expect(classifyMediaResponse("https://cdn.example.com/chunk?n=4", "video/mp2t", 200, 5_000_000)).toBeNull();
    expect(isSegmentResponse("https://cdn.example.com/movie.mp4", "video/mp4")).toBe(false);
  });

  it("drops files below the default minimum size", () => {
    expect(classifyMediaResponse("https://cdn.example.com/click.mp3", "audio/mpeg", 200, 200_000)).toBeNull();
    expect(classifyMediaResponse("https://cdn.example.com/song.mp3", "audio/mpeg", 200, 3_000_000)?.kind).toBe("direct");
  });
});

describe("OPFS naming", () => {
  it("maps both tracks back to their download id", () => {
    expect(downloadIdFromOpfsName(opfsFilenameForJob("dl_1"))).toBe("dl_1");
    expect(downloadIdFromOpfsName(opfsFilenameForJob("dl_1", "audio"))).toBe("dl_1");
    expect(downloadIdFromOpfsName("other.bin")).toBeNull();
  });
});

describe("stream captures", () => {
  it("lists recordings past the minimum size and forgets dropped ones", () => {
    const caps = new StreamCaptures();
    const id = "0123456789abcdef";
    caps.update(5, 0, "Show", { captureId: id, size: 1000, tracks: "video/mp4; codecs=avc1" });
    expect(caps.list(5)).toHaveLength(0);
    caps.update(5, 0, "Show", { captureId: id, size: MIN_CAPTURE_BYTES * 4, tracks: "video/mp4|audio/mp4" });
    const [c] = caps.list(5);
    expect(c?.tracks).toEqual(["video/mp4", "audio/mp4"]);
    expect(caps.get(c!.key)?.captureId).toBe(id);
    expect(caps.update(5, 0, "Show", { captureId: id, size: 0 })).toBe(true);
    expect(caps.list(5)).toHaveLength(0);
  });
});
