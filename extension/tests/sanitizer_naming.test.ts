import { describe, expect, it } from "vitest";
import { sanitizeDownloadPath, sanitizeSegment } from "../src/shared/sanitizer.js";
import { formatFilename } from "../src/shared/naming.js";

describe("sanitizer", () => {
  it("handles Windows reserved device names", () => {
    expect(sanitizeSegment("CON")).toBe("_CON");
    expect(sanitizeSegment("nul.mp4")).toBe("_nul.mp4");
    expect(sanitizeSegment("COM1.mkv")).toBe("_COM1.mkv");
  });

  it("strips invalid characters and path traversal", () => {
    expect(sanitizeDownloadPath("../../etc/passwd:test?.mp4")).toBe("etc/passwd_test_.mp4");
    expect(sanitizeSegment("hello   world...")).toBe("hello world");
  });

  it("enforces 200-byte UTF-8 segment limit while preserving extension", () => {
    const longMultiByte = "🎬".repeat(80) + ".mp4";
    const out = sanitizeSegment(longMultiByte);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(200);
    expect(out.endsWith(".mp4")).toBe(true);
  });
});

describe("naming engine", () => {
  it("applies matching smart naming rule and tokens", () => {
    const result = formatFilename(
      {
        title: "My: Demo Video",
        pageUrl: "https://media.example.com/watch/1",
        width: 1920,
        height: 1080,
        ext: "mp4",
        vcodec: "h264",
        acodec: "aac",
        now: new Date("2026-12-05T12:00:00Z")
      },
      [
        {
          id: "1",
          name: "Example",
          enabled: true,
          pattern: "*.example.com",
          isRegex: false,
          template: "{domain}/{date} - {title} [{resolution}].{ext}"
        }
      ],
      true
    );
    expect(result).toBe("media.example.com/2026-12-05 - My_ Demo Video [1080p].mp4");
  });
});
