/** Keep network input bounded before rendering; never parse a partial JSON body. */
export async function readBody(response: Response, maxBytes: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!response.body) return { body: "", truncated: false };
  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  const parts: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      const remaining = maxBytes - size;
      parts.push(value.subarray(0, remaining));
      size += Math.min(value.length, remaining);
      if (value.length > remaining) {
        truncated = true;
        void reader.cancel().catch(() => {});
        break;
      }
    }
    const bytes = Buffer.concat(parts);
    // Avoid returning a byte-cut partial character when the stream is capped.
    const body = new TextDecoder().decode(bytes, { stream: truncated });
    return { body, truncated };
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}
