import { describe, expect, it } from "vitest";
import { effectiveAction, preferredVariant } from "../src/shared/actions.js";
import { applyNameOverride } from "../src/shared/naming.js";
import type { MediaVariant } from "../src/shared/types.js";

const v = (id: string, height?: number, hasVideo = true): MediaVariant => ({
  id,
  extension: "mp4",
  height,
  hasVideo,
  hasAudio: true,
  pipeline: { resolver: "hls", selection: {}, mode: "full", container: "mp4", backend: "auto" },
  sources: [{ url: `https://cdn.example.com/${id}` }]
});

describe("default action", () => {
  const settings = { defaultAction: "download" as const, defaultActionByHost: { "music.example": "audio" as const } };

  it("uses the site's choice, including on subdomains and www", () => {
    expect(effectiveAction(settings, "https://www.music.example/track/1")).toBe("audio");
    expect(effectiveAction(settings, "https://live.music.example/")).toBe("audio");
  });

  it("falls back to the global choice", () => {
    expect(effectiveAction(settings, "https://other.example/")).toBe("download");
    expect(effectiveAction({ defaultAction: "save_as", defaultActionByHost: {} }, undefined)).toBe("save_as");
  });
});

describe("preferred quality", () => {
  const list = [v("2160", 2160), v("1080", 1080), v("720", 720), v("360", 360)];

  it("picks the best at or below the preference", () => {
    expect(preferredVariant(list, 1080)?.id).toBe("1080");
    expect(preferredVariant(list, 1440)?.id).toBe("1080");
    expect(preferredVariant(list, "highest")?.id).toBe("2160");
  });

  it("takes the smallest above it when nothing fits, and the first for audio-only lists", () => {
    expect(preferredVariant([v("2160", 2160), v("1080", 1080)], 480)?.id).toBe("1080");
    expect(preferredVariant([v("a", undefined, false)], 720)?.id).toBe("a");
  });
});

describe("renaming before download", () => {
  it("keeps the folder and the real extension", () => {
    expect(applyNameOverride("Shows/Episode 1.mp4", "My clip")).toBe("Shows/My clip.mp4");
    expect(applyNameOverride("Episode 1.mp4", "My clip.mp4")).toBe("My clip.mp4");
  });

  it("never lets a typed name escape the folder or break the path", () => {
    expect(applyNameOverride("Shows/Episode 1.mp4", "../../etc/passwd")).toBe("Shows/.._.._etc_passwd.mp4");
    expect(applyNameOverride("Episode 1.mp4", "a<b>:c")).not.toMatch(/[<>:]/);
    expect(applyNameOverride("Episode 1.mp4", "   ")).toBe("Episode 1.mp4");
  });
});
