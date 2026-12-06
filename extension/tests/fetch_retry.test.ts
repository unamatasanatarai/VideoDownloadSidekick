import { describe, expect, it } from "vitest";
import { FetchError, fetchBodyWithRetry, fetchWithRetry } from "../src/download_worker/fetch_retry.js";

describe("FetchWithRetry", () => {
  it("fails fast on 404", async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      return new Response("not found", { status: 404 });
    };
    await expect(
      fetchWithRetry("https://cdn.example.com/a.mp4", {}, { fetchFn: mockFetch as typeof fetch })
    ).rejects.toMatchObject({ code: "http_404" });
    expect(calls).toBe(1);
  });

  it("refreshes source URL once on 403", async () => {
    const seen: string[] = [];
    const mockFetch = async (url: RequestInfo | URL) => {
      const s = String(url);
      seen.push(s);
      if (s.includes("old")) return new Response("expired", { status: 403 });
      return new Response("ok", { status: 200 });
    };
    const resp = await fetchWithRetry(
      "https://cdn.example.com/old.mp4",
      {},
      {
        fetchFn: mockFetch as typeof fetch,
        onSourceRefresh: async () => "https://cdn.example.com/fresh.mp4"
      }
    );
    expect(resp.status).toBe(200);
    expect(seen).toEqual([
      "https://cdn.example.com/old.mp4",
      "https://cdn.example.com/fresh.mp4"
    ]);
  });

  it("treats 416 as eof_416 when resuming", async () => {
    const mockFetch = async () => new Response("", { status: 416 });
    await expect(
      fetchWithRetry(
        "https://cdn.example.com/a.mp4",
        {},
        { isRangeResume: true, fetchFn: mockFetch as typeof fetch }
      )
    ).rejects.toBeInstanceOf(FetchError);
  });
});

describe("fetchBodyWithRetry", () => {
  it("refetches a body that stalls mid-stream", async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      if (calls === 1) {
        // Sends one chunk, then never closes.
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([1, 2]));
          }
        });
        return new Response(body, { status: 200 });
      }
      return new Response(new Uint8Array([7, 8, 9]), { status: 200 });
    };
    const body = await fetchBodyWithRetry("https://cdn.example.com/seg1.ts", {}, { fetchFn: mockFetch as typeof fetch }, 3, 50);
    expect(Array.from(body)).toEqual([7, 8, 9]);
    expect(calls).toBe(2);
  });

  it("gives up after the body attempts are used", async () => {
    const mockFetch = async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
    await expect(
      fetchBodyWithRetry("https://cdn.example.com/seg1.ts", {}, { fetchFn: mockFetch as typeof fetch }, 2, 20)
    ).rejects.toBeInstanceOf(FetchError);
  });
});
