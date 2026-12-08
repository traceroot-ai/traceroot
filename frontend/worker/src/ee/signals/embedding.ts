import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import { Agent } from "undici";
import { EMBEDDING_MODEL, EMBEDDING_TIMEOUT_MS, GEMINI_EMBEDDING_MODEL } from "./config.js";
import type { SignalsBackend } from "./backend-client.js";

export interface EmbeddingResult {
  vectors: number[][];
  inputTokens: number;
}

export interface AttributedEmbeddingResult extends EmbeddingResult {
  model: string;
  provider: string;
  isByok: boolean;
}

export type SignalEmbeddingTarget =
  | {
      kind: "openai";
      apiKey: string;
      baseUrl?: string;
      model?: string;
      provider: string;
      isByok: boolean;
    }
  | {
      kind: "gemini";
      apiKey: string;
      baseUrl?: string;
      model?: string;
      provider: string;
      isByok: boolean;
    }
  | {
      kind: "local";
      model?: string;
    };

/** Inputs per request; the API accepts more, this keeps one request small. */
const MAX_BATCH = 100;
/** Retries after the first attempt, for 429 and 5xx only. */
const MAX_RETRIES = 2;

/**
 * Embed texts with an OpenAI / OpenAI-compatible embeddings API, batching and
 * keeping input order. Errors carry the status and the API's message, never the key.
 */
export async function embedTexts(
  texts: string[],
  apiKey: string,
  opts: { baseUrl?: string; model?: string; timeoutMs?: number; dispatcher?: Agent } = {},
): Promise<EmbeddingResult> {
  const vectors: number[][] = [];
  let inputTokens = 0;
  for (let i = 0; i < texts.length; i += MAX_BATCH) {
    const batch = texts.slice(i, i + MAX_BATCH);
    const res = await embedBatch(batch, apiKey, opts);
    vectors.push(...res.vectors);
    inputTokens += res.inputTokens;
  }
  return { vectors, inputTokens };
}

/**
 * Embed texts using the configured Stage A target: OpenAI/OpenAI-compatible API,
 * Google Gemini embeddings API, or the backend's local Sentence Transformer.
 */
export async function embedWithTarget(
  texts: string[],
  target: SignalEmbeddingTarget,
  backend: Pick<SignalsBackend, "embedLocal">,
): Promise<AttributedEmbeddingResult> {
  if (target.kind === "local") {
    if (!backend.embedLocal) {
      throw new Error("local Sentence Transformer embedder is not wired on backend");
    }
    const vectors: number[][] = [];
    let resolvedModel = target.model ?? "sentence-transformers/all-MiniLM-L6-v2";
    for (let i = 0; i < texts.length; i += MAX_BATCH) {
      const batch = texts.slice(i, i + MAX_BATCH);
      const res = await backend.embedLocal(batch, target.model);
      vectors.push(...res.vectors);
      if (res.model) resolvedModel = res.model;
    }
    return {
      vectors,
      inputTokens: 0,
      model: resolvedModel,
      provider: "local",
      isByok: false,
    };
  }
  const dispatcher =
    target.isByok && target.baseUrl
      ? await createPublicEmbeddingDispatcher(target.baseUrl)
      : undefined;
  try {
    if (target.kind === "gemini") {
      const model = target.model ?? GEMINI_EMBEDDING_MODEL;
      const res = await embedGeminiTexts(texts, target.apiKey, {
        baseUrl: target.baseUrl,
        model,
        dispatcher,
      });
      return { ...res, model, provider: target.provider, isByok: target.isByok };
    }
    const model = target.model ?? EMBEDDING_MODEL;
    const res = await embedTexts(texts, target.apiKey, {
      baseUrl: target.baseUrl,
      model,
      dispatcher,
    });
    return { ...res, model, provider: target.provider, isByok: target.isByok };
  } finally {
    if (dispatcher) await dispatcher.close();
  }
}

/** Reject workspace-controlled embedding endpoints that can reach private infrastructure. */
export async function assertPublicEmbeddingBaseUrl(rawUrl: string): Promise<void> {
  await resolvePublicEmbeddingBaseUrl(rawUrl);
}

/** Resolve and validate the endpoint once, then pin that DNS result for fetch. */
export async function createPublicEmbeddingDispatcher(rawUrl: string): Promise<Agent> {
  const { hostname, addresses } = await resolvePublicEmbeddingBaseUrl(rawUrl);
  return new Agent({ connect: { lookup: createPinnedEmbeddingLookup(hostname, addresses) } });
}

export function createPinnedEmbeddingLookup(
  expectedHostname: string,
  addresses: { address: string; family: number }[],
): NonNullable<ConnectionOptions["lookup"]> {
  return (hostname, options, callback) => {
    if (hostname.toLowerCase() !== expectedHostname.toLowerCase()) {
      const error = Object.assign(new Error("unexpected embedding endpoint hostname"), {
        code: "ENOTFOUND",
      });
      callback(error, "", 0);
      return;
    }
    const matches = options.family
      ? addresses.filter((entry) => entry.family === options.family)
      : addresses;
    if (matches.length === 0) {
      const error = Object.assign(new Error("no validated address for requested family"), {
        code: "ENOTFOUND",
      });
      callback(error, "", 0);
      return;
    }
    if (options.all) {
      callback(null, matches);
    } else {
      callback(null, matches[0]!.address, matches[0]!.family);
    }
  };
}

async function resolvePublicEmbeddingBaseUrl(
  rawUrl: string,
): Promise<{ hostname: string; addresses: { address: string; family: number }[] }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("BYOK embedding base URL must be a valid public HTTP(S) URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    !url.hostname ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost") ||
    url.hostname.endsWith(".local")
  ) {
    throw new Error("BYOK embedding base URL must use a public HTTP(S) host");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("BYOK embedding base URL resolved to a non-public address");
  }
  return { hostname, addresses };
}

function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b! >= 64 && b! <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0 && c === 113) ||
      a! >= 224
    );
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return isPublicAddress(lower.slice(7));
  return !(
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb") ||
    lower.startsWith("ff")
  );
}

export async function embedGeminiTexts(
  texts: string[],
  apiKey: string,
  opts: { baseUrl?: string; model?: string; timeoutMs?: number; dispatcher?: Agent } = {},
): Promise<EmbeddingResult> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_BATCH) {
    const batch = texts.slice(i, i + MAX_BATCH);
    const res = await embedGeminiBatch(batch, apiKey, opts);
    vectors.push(...res.vectors);
  }
  return { vectors, inputTokens: 0 };
}

async function fetchWithRetries(
  url: string,
  init: RequestInit,
  model: string,
  timeoutMs: number,
  dispatcher?: Agent,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        ...init,
        dispatcher,
        redirect: "error",
        signal: controller.signal,
      } as RequestInit & { dispatcher?: Agent });
      text = await response.text();
    } catch (err) {
      throw new Error(
        controller.signal.aborted
          ? `embedding request timed out (model=${model})`
          : `embedding request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) return text;
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_RETRIES) {
      throw new Error(`embedding request returned ${response.status}: ${errorDetail(text)}`);
    }
    await new Promise((r) => setTimeout(r, 1_000 * 2 ** attempt));
  }
}

async function embedBatch(
  input: string[],
  apiKey: string,
  opts: { baseUrl?: string; model?: string; timeoutMs?: number; dispatcher?: Agent },
): Promise<EmbeddingResult> {
  const model = opts.model ?? EMBEDDING_MODEL;
  const url = `${(opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "")}/embeddings`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const text = await fetchWithRetries(
    url,
    { method: "POST", headers, body: JSON.stringify({ model, input }) },
    model,
    opts.timeoutMs ?? EMBEDDING_TIMEOUT_MS,
    opts.dispatcher,
  );
  return parseEmbeddings(text, input.length);
}

async function embedGeminiBatch(
  input: string[],
  apiKey: string,
  opts: { baseUrl?: string; model?: string; timeoutMs?: number; dispatcher?: Agent },
): Promise<EmbeddingResult> {
  const model = (opts.model ?? GEMINI_EMBEDDING_MODEL).replace(/^models\//, "");
  const root = (opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta")
    .replace(/\/v1alpha\/?$/, "/v1beta")
    .replace(/\/+$/, "");
  const url = `${root}/models/${encodeURIComponent(model)}:batchEmbedContents`;
  const requests = input.map((text) => ({
    model: `models/${model}`,
    content: { parts: [{ text }] },
  }));
  const text = await fetchWithRetries(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ requests }),
    },
    model,
    opts.timeoutMs ?? EMBEDDING_TIMEOUT_MS,
    opts.dispatcher,
  );
  const parsed = JSON.parse(text) as { embeddings?: { values?: unknown }[] };
  const rows = parsed.embeddings ?? [];
  if (rows.length !== input.length) {
    throw new Error(`embedding response has ${rows.length} vectors for ${input.length} inputs`);
  }
  const vectors = rows.map((row, idx) => {
    if (!Array.isArray(row.values) || row.values.some((x) => typeof x !== "number")) {
      throw new Error(`embedding ${idx} is not a number array`);
    }
    return row.values as number[];
  });
  return { vectors, inputTokens: 0 };
}

function parseEmbeddings(text: string, expected: number): EmbeddingResult {
  const parsed = JSON.parse(text) as {
    data?: { index?: number; embedding?: unknown }[];
    usage?: { prompt_tokens?: number };
  };
  const rows = parsed.data ?? [];
  if (rows.length !== expected) {
    throw new Error(`embedding response has ${rows.length} vectors for ${expected} inputs`);
  }
  const vectors: number[][] = new Array(expected);
  rows.forEach((row, i) => {
    const index = typeof row.index === "number" ? row.index : i;
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expected ||
      vectors[index] !== undefined
    ) {
      throw new Error(`embedding response has a missing or repeated index ${index}`);
    }
    if (!Array.isArray(row.embedding) || row.embedding.some((x) => typeof x !== "number")) {
      throw new Error(`embedding ${index} is not a number array`);
    }
    vectors[index] = row.embedding as number[];
  });
  return { vectors, inputTokens: parsed.usage?.prompt_tokens ?? 0 };
}

function errorDetail(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } };
    if (parsed.error?.message) return parsed.error.message.slice(0, 200);
  } catch {
    // not JSON
  }
  return text.slice(0, 200);
}
