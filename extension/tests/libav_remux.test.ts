import { describe, expect, it } from "vitest";
import { isLibavBundled, packetTime, planRemux } from "../src/download_worker/libav_remux.js";
import { downloadIdFromOpfsName, opfsFilenameForJob } from "../src/download_worker/opfs.js";

describe("planRemux", () => {
  it("merges separate video and audio into MP4", () => {
    expect(planRemux("mp4", "mp4", "m4a")).toEqual({ format: "mp4", ext: "mp4" });
  });

  it("moves MPEG-TS into MP4", () => {
    expect(planRemux("mp4", "ts", undefined)).toEqual({ format: "mp4", ext: "mp4" });
  });

  it("puts raw AAC into M4A with the ipod muxer", () => {
    expect(planRemux("m4a", "aac", undefined)).toEqual({ format: "ipod", ext: "m4a" });
  });

  it("leaves a file that already is the requested container alone", () => {
    expect(planRemux("mp4", "mp4", undefined)).toBeNull();
    expect(planRemux("m4a", "m4a", undefined)).toBeNull();
  });

  it("keeps WebM inputs in WebM", () => {
    expect(planRemux("mp4", "webm", "webm")).toEqual({ format: "webm", ext: "webm" });
    expect(planRemux("mp4", "webm", undefined)).toBeNull();
  });

  it("does nothing when the original container is kept", () => {
    expect(planRemux("keep", "ts", "aac")).toBeNull();
    expect(planRemux("ts", "ts", undefined)).toBeNull();
  });
});

describe("packetTime", () => {
  it("converts DTS to seconds", () => {
    expect(packetTime({ data: new Uint8Array(), dts: 180000, dtshi: 0, time_base_num: 1, time_base_den: 90000 })).toBe(2);
  });

  it("handles timestamps above 32 bits", () => {
    const t = packetTime({ data: new Uint8Array(), dts: 0, dtshi: 1, time_base_num: 1, time_base_den: 1000 });
    expect(t).toBe(0x100000000 / 1000);
  });

  it("treats the low word as unsigned", () => {
    expect(packetTime({ data: new Uint8Array(), dts: -1, dtshi: 0, time_base_num: 1, time_base_den: 1 })).toBe(0xffffffff);
  });

  it("falls back to PTS and returns null without timestamps", () => {
    const nopts = { dts: 0, dtshi: -0x80000000 };
    expect(packetTime({ data: new Uint8Array(), ...nopts, pts: 90, ptshi: 0, time_base_num: 1, time_base_den: 90 })).toBe(1);
    expect(packetTime({ data: new Uint8Array(), ...nopts, pts: 0, ptshi: -0x80000000, time_base_num: 1, time_base_den: 90 })).toBeNull();
  });
});

describe("remux temp file", () => {
  it("belongs to its download", () => {
    expect(opfsFilenameForJob("dl_1", "mux")).toBe("vds_job_dl_1.mux.bin");
    expect(downloadIdFromOpfsName(opfsFilenameForJob("dl_1", "mux"))).toBe("dl_1");
  });

  it("reports libav as missing when the build did not bundle it", () => {
    expect(isLibavBundled()).toBe(false);
  });
});
