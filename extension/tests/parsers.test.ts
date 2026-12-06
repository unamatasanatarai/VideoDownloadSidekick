import { describe, expect, it } from "vitest";
import { parseHlsPlaylist } from "../src/download_worker/hls_parser.js";
import { parseDashManifest } from "../src/download_worker/dash_parser.js";

describe("HLS parser", () => {
  it("parses master playlist variants and audio renditions", () => {
    const m3u8 = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",URI="audio_en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aac"
720p.m3u8`;
    const parsed = parseHlsPlaylist(m3u8, "https://cdn.example.com/master.m3u8");
    expect(parsed.kind).toBe("master");
    expect(parsed.variants).toHaveLength(1);
    expect(parsed.variants[0]?.height).toBe(720);
    expect(parsed.variants[0]?.uri).toBe("https://cdn.example.com/720p.m3u8");
    expect(parsed.renditions[0]?.language).toBe("en");
  });

  it("parses EXT-X-MAP, byte-ranges, AES-128, and detects DRM KEYFORMAT", () => {
    const vod = `#EXTM3U
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="init.mp4",BYTERANGE="512@0"
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1024@512
seg1.m4s
#EXT-X-ENDLIST`;
    const parsed = parseHlsPlaylist(vod, "https://cdn.example.com/720p.m3u8");
    expect(parsed.isProtected).toBe(false);
    expect(parsed.isLive).toBe(false);
    expect(parsed.segments[0]?.mapUri).toBe("https://cdn.example.com/init.mp4");
    expect(parsed.segments[0]?.byteRange).toEqual({ length: 1024, offset: 512 });

    const drm = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:4.0,
seg1.ts`;
    const drmParsed = parseHlsPlaylist(drm, "https://cdn.example.com/drm.m3u8");
    expect(drmParsed.isProtected).toBe(true);
  });
});

describe("DASH parser", () => {
  it("parses SegmentTimeline and detects ContentProtection", () => {
    const mpd = `<MPD type="static" mediaPresentationDuration="PT10S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v1" bandwidth="1500000" width="1280" height="720">
            <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="seg-$Number$.m4s" startNumber="1">
              <SegmentTimeline>
                <S t="0" d="5000" r="1"/>
              </SegmentTimeline>
            </SegmentTemplate>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const parsed = parseDashManifest(mpd, "https://cdn.example.com/manifest.mpd");
    expect(parsed.isProtected).toBe(false);
    expect(parsed.isLive).toBe(false);
    expect(parsed.representations[0]?.initUri).toBe("https://cdn.example.com/init-v1.mp4");
    expect(parsed.representations[0]?.segments).toHaveLength(2);

    const drmMpd = `<MPD type="static"><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet></Period></MPD>`;
    expect(parseDashManifest(drmMpd, "https://cdn.example.com/drm.mpd").isProtected).toBe(true);
  });
});
