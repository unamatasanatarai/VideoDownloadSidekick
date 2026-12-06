import { describe, expect, it } from "vitest";
import { MediaRegistry, curateExtractedFormats, type ExtractedVariantInput } from "../src/service/registry.js";

// Trimmed from a real yt-dlp 2026.11.23 extraction of a YouTube video (format id, codecs, protocol).
const f = (
  id: string,
  height: number | undefined,
  ext: string,
  videoCodec: string | undefined,
  audioCodec: string | undefined,
  protocol: string,
  bitrate: number,
  fps?: number
): ExtractedVariantInput => ({
  id,
  extension: ext,
  height,
  width: height ? Math.round((height * 4) / 3) : undefined,
  fps,
  bitrate,
  videoCodec,
  audioCodec,
  hasVideo: Boolean(videoCodec),
  hasAudio: Boolean(audioCodec),
  protocol,
  url: `https://media.example.com/${id}`
});

const YOUTUBE: ExtractedVariantInput[] = [
  f("139-drc", undefined, "m4a", undefined, "mp4a.40.5", "https", 49127),
  f("251-drc", undefined, "webm", undefined, "opus", "https", 107429),
  f("140", undefined, "m4a", undefined, "mp4a.40.2", "https", 129796),
  f("251", undefined, "webm", undefined, "opus", "https", 106064),
  f("269", 144, "mp4", "avc1.4D400B", undefined, "m3u8_native", 139566, 15),
  f("160", 144, "mp4", "avc1.4D400B", undefined, "https", 82513, 15),
  f("602", 144, "mp4", "vp09.00.10.08", undefined, "m3u8_native", 75112, 15),
  f("278", 144, "webm", "vp9", undefined, "https", 78293, 15),
  f("230", 240, "mp4", "avc1.4D400C", undefined, "m3u8_native", 294965, 15),
  f("134", 240, "mp4", "avc1.4D400C", undefined, "https", 136218, 15),
  f("18", 240, "mp4", "avc1.42001E", "mp4a.40.2", "https", 266531, 15),
  f("242", 240, "webm", "vp9", undefined, "https", 123838, 15),
  f("395", 240, "mp4", "av01.0.00M.08", undefined, "https", 94556, 15),
  f("299", 1080, "mp4", "avc1.64002a", undefined, "https", 4_500_000, 60),
  f("137", 1080, "mp4", "avc1.640028", undefined, "https", 3_000_000, 30),
  f("315", 2160, "webm", "vp9", undefined, "https", 20_000_000, 60)
];

describe("yt-dlp quality list", () => {
  it("offers one choice per resolution and frame rate, preferring H.264 and direct files", () => {
    const { videos, muxAudio } = curateExtractedFormats(YOUTUBE);
    expect(videos.map((v) => v.id)).toEqual(["315", "299", "137", "18", "160"]);
    // AAC audio for MP4, never the dynamic-range-compressed duplicate or Opus.
    expect(muxAudio?.id).toBe("140");
  });

  it("builds a clean, labelled group with merged audio", () => {
    const reg = new MediaRegistry();
    const [group] = reg.addExtractedGroup(3, "https://www.youtube.com/watch?v=x", "Clip", 19, undefined, YOUTUBE);
    const v = group!.variants;
    expect(v.map((x) => [x.height ?? "audio", x.fps ?? null])).toEqual([
      [2160, 60],
      [1080, 60],
      [1080, 30],
      [240, 15],
      [144, 15],
      ["audio", null]
    ]);
    const hd = v[1]!;
    expect(hd.pipeline.selection.audio?.url).toBe("https://media.example.com/140");
    expect(hd.pipeline.backend).toBe("sidekick");
    // A format that already has sound needs no merging and downloads directly.
    const muxed = v[3]!;
    expect(muxed.pipeline.selection.audio).toBeUndefined();
    expect(muxed.pipeline.backend).toBe("auto");
    expect(v[5]!.pipeline.mode).toBe("audio_only");

    // yt-dlp downloads them itself, by format id.
    const page = "https://www.youtube.com/watch?v=x";
    expect(hd.pipeline.ytdlp).toEqual({ pageUrl: page, format: "299+140" });
    expect(muxed.pipeline.ytdlp).toEqual({ pageUrl: page, format: "18" });
    expect(v[5]!.pipeline.ytdlp).toEqual({ pageUrl: page, format: "140" });
  });

  it("never passes a format id that could be read as a yt-dlp option or selector", () => {
    const reg = new MediaRegistry();
    const evil = { ...YOUTUBE[10]!, id: "18 --exec rm" };
    const [group] = reg.addExtractedGroup(4, "https://v.example/x", "Clip", 19, undefined, [evil]);
    expect(group!.variants[0]!.pipeline.ytdlp).toBeUndefined();
  });
});
