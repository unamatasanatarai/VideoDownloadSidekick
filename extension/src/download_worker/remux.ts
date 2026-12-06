import type { PipelineSpec } from "../shared/types.js";

export type TransformTier = "direct" | "concat" | "js_remux" | "wasm" | "sidekick";

export function selectTransformTier(pipeline: PipelineSpec, hasInitSegment = false): TransformTier {
  if (pipeline.backend === "sidekick" || pipeline.resolver === "sidekick_ytdlp") {
    return "sidekick";
  }
  if (pipeline.mode === "clip") {
    return pipeline.backend === "wasm" ? "wasm" : "sidekick";
  }
  if (pipeline.resolver === "direct" && pipeline.container === "keep") {
    return "direct";
  }
  if (pipeline.resolver === "hls" && pipeline.container === "ts" && !hasInitSegment) {
    return "concat";
  }
  if ((pipeline.resolver === "dash" || hasInitSegment) && pipeline.container === "mp4") {
    return "concat";
  }
  if (pipeline.resolver === "hls" && pipeline.container === "mp4") {
    return "js_remux";
  }
  return "wasm";
}

/**
 * Decrypts an HLS AES-128-CBC segment using WebCrypto.
 */
export async function decryptAes128Cbc(
  ciphertext: ArrayBuffer,
  rawKey: ArrayBuffer,
  ivBytes?: Uint8Array,
  segmentSequence = 0
): Promise<Uint8Array> {
  const iv = new Uint8Array(16);
  if (ivBytes && ivBytes.length === 16) {
    iv.set(ivBytes);
  } else {
    // Default HLS IV is the big-endian media sequence number
    const view = new DataView(iv.buffer);
    view.setUint32(12, segmentSequence >>> 0, false);
  }

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );

  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, ciphertext);
  return new Uint8Array(plain);
}
