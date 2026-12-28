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

/** GitHub's words when a request was refused by a primary or secondary rate limit. */
const RATE_LIMIT_MESSAGE = /rate limit/i;

/**
 * Whether GitHub refused a request because of a rate limit rather than a missing
 * permission. GitHub answers both its primary and its secondary limits with 403 or
 * 429: always 429, or 403 with `retry-after`, `x-ratelimit-remaining: 0` or a
 * message naming the limit. The request was not performed; it can be sent again later.
 */
export function isRateLimited(status: number, headers: Headers, message: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return (
    headers.has("retry-after") ||
    headers.get("x-ratelimit-remaining")?.trim() === "0" ||
    RATE_LIMIT_MESSAGE.test(message)
  );
}

/**
 * A response body's chunks, as they arrive. As soon as the body passes
 * `maxBytes` the stream is cancelled and `tooLarge()` is thrown.
 */
export async function* boundedChunks(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error,
): AsyncGenerator<Buffer, void, undefined> {
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.length;
      if (size > maxBytes) throw tooLarge();
      yield Buffer.from(value.buffer, value.byteOffset, value.length);
    }
  } finally {
    // Also when the consumer stops early; nothing happens once the body has ended.
    await reader.cancel().catch(() => undefined);
  }
}

/** Read a response body into memory, refusing it as soon as it passes `maxBytes`. */
export async function readBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of boundedChunks(body, maxBytes, tooLarge)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
