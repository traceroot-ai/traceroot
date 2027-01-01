import { request } from "undici";

/** The abort signal remains the absolute limit, including response body consumption. */
export async function postLoopRun(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  const response = await request(url, {
    method: "POST",
    headers,
    body,
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bodyText =
    response.statusCode < 200 || response.statusCode >= 300
      ? await response.body.text().catch(() => "")
      : await response.body.text();
  return { status: response.statusCode, body: bodyText };
}
