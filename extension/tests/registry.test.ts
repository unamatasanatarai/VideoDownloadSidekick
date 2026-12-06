import { describe, expect, it } from "vitest";
import { MediaRegistry, rankMediaGroups } from "../src/service/registry.js";
import type { MediaGroup } from "../src/shared/types.js";

function makeGroup(overrides: Partial<MediaGroup>): MediaGroup {
  return {
    id: "g",
    tabId: 1,
    pageUrl: "https://example.com",
    pageTitle: "Example",
    title: "Video",
    variants: [],
    audioTracks: [],
    subtitles: [],
    detectedAt: 1000,
    ...overrides
  };
}

describe("MediaRegistry ranking", () => {
  it("prioritizes playing media, then longest duration, then largest size, then newest", () => {
    const gShort = makeGroup({ id: "short", duration: 30, detectedAt: 5000 });
    const gLong = makeGroup({ id: "long", duration: 120, detectedAt: 2000 });
    const gPlaying = makeGroup({ id: "playing", isPlaying: true, duration: 10, detectedAt: 1000 });

    const ranked = rankMediaGroups([gShort, gLong, gPlaying]);
    expect(ranked.map((g) => g.id)).toEqual(["playing", "long", "short"]);
  });
});

describe("MediaRegistry page metadata", () => {
  it("does not rename media found on earlier pages of the same tab", () => {
    const reg = new MediaRegistry();
    const page1 = "https://www.youtube.com/watch?v=one";
    const page2 = "https://www.youtube.com/watch?v=two";
    const page3 = "https://www.youtube.com/watch?v=three";
    reg.addExtractedGroup(1, page1, "Video One", 600, undefined, []);
    reg.addExtractedGroup(1, page2, "Video Two", 300, undefined, []);

    // The tab moves on to a third video; its title arrives as page metadata.
    reg.updatePageMetadata(1, page3, { title: "Video Three - YouTube", isPlaying: true });
    reg.updatePageMetadata(1, `${page2}#t=10`, { isPlaying: false });

    const byPage = new Map(reg.getTabGroups(1).map((g) => [g.pageUrl, g]));
    expect(byPage.get(page1)?.title).toBe("Video One");
    expect(byPage.get(page2)?.title).toBe("Video Two");
    expect(byPage.get(page2)?.isPlaying).toBe(false);
  });
});
