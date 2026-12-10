/**
 * The GitHub HTTP basics every host-side repair read uses: the request headers
 * and a size-bounded body reader. The token travels only in these headers, on
 * the host; it never reaches a sandbox.
 */

export const GITHUB_API = "https://api.github.com";

/** Headers for a GitHub REST call made with a host-side installation token. */
export function githubHeaders(
  token: string,
  accept = "application/vnd.github+json",
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "traceroot-repair",
  };
}

/**
 * Read a response body into memory, refusing it as soon as it passes
 * `maxBytes`: the stream is cancelled and `tooLarge()` is thrown, so an
 * oversized answer never sits in memory whole.
 */
export async function readBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.length));
  }
  return Buffer.concat(chunks, size);
}
