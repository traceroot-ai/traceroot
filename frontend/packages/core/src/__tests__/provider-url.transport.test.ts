import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Dispatcher } from "undici";

const network = vi.hoisted(() => ({
  lookup: vi.fn(),
  dispatch: undefined as
    | ((options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) => boolean)
    | undefined,
}));
vi.mock("node:dns", () => ({ lookup: network.lookup }));
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    Agent: class extends actual.Agent {
      override dispatch(
        options: Dispatcher.DispatchOptions,
        handler: Dispatcher.DispatchHandler,
      ): boolean {
        return network.dispatch
          ? network.dispatch(options, handler)
          : super.dispatch(options, handler);
      }
    },
  };
});

import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
  InvalidProviderUrlError,
  providerFetch,
  withProviderNetworkPolicy,
} from "../provider-url.ts";

let original: Dispatcher;
let fallback: MockAgent;
beforeEach(() => {
  vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "");
  original = getGlobalDispatcher();
  fallback = new MockAgent();
  fallback.disableNetConnect();
  setGlobalDispatcher(fallback);
  network.lookup.mockReset();
  network.dispatch = undefined;
});
afterEach(async () => {
  setGlobalDispatcher(original);
  await fallback.close();
  vi.unstubAllEnvs();
});

function reply(
  handler: Dispatcher.DispatchHandler,
  status: number,
  headers: Record<string, string>,
  body = "",
) {
  const controller: Dispatcher.DispatchController = {
    aborted: false,
    paused: false,
    reason: null,
    abort: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };
  handler.onRequestStart?.(controller, {});
  handler.onResponseStart?.(controller, status, headers, "OK");
  if (body) handler.onResponseData?.(controller, Buffer.from(body));
  handler.onResponseEnd?.(controller, {});
  return true;
}

describe("Node SDK provider transport", () => {
  it("blocks private DNS from a custom SDK endpoint before TCP", async () => {
    vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "https://127.0.0.1");
    network.lookup.mockImplementation((_host, _options, callback) =>
      callback(null, [{ address: "127.0.0.1", family: 4 }]),
    );
    await expect(
      withProviderNetworkPolicy(() => fetch("https://custom-provider.example/v1/models")),
    ).rejects.toMatchObject({ cause: expect.any(InvalidProviderUrlError) });
    expect(network.lookup).toHaveBeenCalledWith(
      "custom-provider.example",
      { all: true },
      expect.any(Function),
    );
  });

  it("uses an authorized IP socket without granting redirects or later requests extra access", async () => {
    const allowedRequest = vi.fn();
    const deniedRequest = vi.fn();
    const denied = createServer((_request, response) => {
      deniedRequest();
      response.end("must not be reached");
    });
    const allowed = createServer((request, response) => {
      allowedRequest(request.headers.authorization);
      if (request.url === "/redirect") {
        response.writeHead(307, {
          location: `http://127.0.0.1:${(denied.address() as AddressInfo).port}/secret`,
        });
      }
      response.end("model response");
    });
    try {
      await Promise.all(
        [allowed, denied].map(
          (server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        ),
      );
      const origin = `http://127.0.0.1:${(allowed.address() as AddressInfo).port}`;
      vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", origin);
      const headers = { Authorization: "Bearer SENTINEL" };
      expect(await (await providerFetch(`${origin}/models`, { headers })).text()).toBe(
        "model response",
      );
      expect(
        await (
          await withProviderNetworkPolicy(() => fetch(`${origin}/models`, { headers }))
        ).text(),
      ).toBe("model response");
      await expect(
        withProviderNetworkPolicy(() => fetch(`${origin}/redirect`, { headers })),
      ).rejects.toMatchObject({ cause: expect.any(InvalidProviderUrlError) });
      expect(deniedRequest).not.toHaveBeenCalled();
      vi.stubEnv("PROVIDER_ALLOWED_PRIVATE_ENDPOINTS", "");
      await expect(
        withProviderNetworkPolicy(() => fetch(`${origin}/models`, { headers })),
      ).rejects.toMatchObject({ cause: expect.any(InvalidProviderUrlError) });
      expect(allowedRequest.mock.calls).toEqual([
        ["Bearer SENTINEL"],
        ["Bearer SENTINEL"],
        ["Bearer SENTINEL"],
      ]);
      expect(network.lookup).not.toHaveBeenCalled();
    } finally {
      await Promise.all(
        [allowed, denied].map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
              server.closeAllConnections();
            }),
        ),
      );
    }
  });

  it("guards actual pi-ai OpenAI SDK lazy setup and fetch", async () => {
    const nativeFetch = globalThis.fetch;
    const transportErrors: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      try {
        return await nativeFetch(...args);
      } catch (error) {
        transportErrors.push(error);
        throw error;
      }
    });
    try {
      network.lookup.mockImplementation((_host, _options, callback) =>
        callback(null, [{ address: "10.0.0.1", family: 4 }]),
      );
      const { streamSimple } = await import("@earendil-works/pi-ai/compat");
      const stream = withProviderNetworkPolicy(() =>
        streamSimple(
          {
            id: "custom-model",
            name: "custom-model",
            provider: "openai",
            api: "openai-completions",
            baseUrl: "https://actual-sdk.example/v1",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 1024,
          },
          { messages: [{ role: "user", content: "test", timestamp: 1 }] },
          { apiKey: "test-key", maxRetries: 0 },
        ),
      );
      expect((await stream.result()).stopReason).toBe("error");
      // pi-ai reduces SDK failures to an error message, so inspect the unchanged
      // native fetch rejection to prove this was the policy, not another SDK error.
      expect(transportErrors).toEqual([
        expect.objectContaining({ cause: expect.any(InvalidProviderUrlError) }),
      ]);
      expect(network.lookup).toHaveBeenCalledWith(
        "actual-sdk.example",
        { all: true },
        expect.any(Function),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("keeps concurrent internal requests on the existing dispatcher outside the model scope", async () => {
    fallback.get("https://agent.internal").intercept({ path: "/health" }).reply(200, "healthy");
    network.lookup.mockImplementation((_host, _options, callback) =>
      callback(null, [{ address: "10.0.0.1", family: 4 }]),
    );
    const modelRequest = withProviderNetworkPolicy(async () => {
      await Promise.resolve();
      return fetch("https://private-provider.example/v1/models");
    });
    const [model, internal] = await Promise.allSettled([
      modelRequest,
      fetch("https://agent.internal/health").then((response) => response.text()),
    ]);
    expect(model).toMatchObject({
      status: "rejected",
      reason: { cause: expect.any(InvalidProviderUrlError) },
    });
    expect(internal).toEqual({ status: "fulfilled", value: "healthy" });
    expect(network.lookup).toHaveBeenCalledTimes(1);
  });

  it("initializes idempotently and handles a replacement dispatcher", async () => {
    withProviderNetworkPolicy(() => undefined);
    const installed = getGlobalDispatcher();
    withProviderNetworkPolicy(() => undefined);
    expect(getGlobalDispatcher()).toBe(installed);
    setGlobalDispatcher(fallback);
    withProviderNetworkPolicy(() => undefined);
    expect(getGlobalDispatcher()).not.toBe(fallback);
    fallback.get("https://agent.internal").intercept({ path: "/health" }).reply(200, "healthy");
    expect(await (await fetch("https://agent.internal/health")).text()).toBe("healthy");
  });

  it("keeps lazy SDK setup in scope after the stream factory returns", async () => {
    network.lookup.mockImplementation((_host, _options, callback) =>
      callback(null, [{ address: "10.0.0.1", family: 4 }]),
    );
    // pi-ai's lazy stream starts async setup immediately and returns an event stream synchronously.
    const stream = withProviderNetworkPolicy(() => ({
      result: Promise.resolve().then(() => fetch("https://lazy-provider.example/models")),
    }));
    await expect(stream.result).rejects.toMatchObject({
      cause: expect.any(InvalidProviderUrlError),
    });
  });

  it("preserves a successful custom public response and streaming body", async () => {
    network.dispatch = (_options, handler) =>
      reply(handler, 200, { "content-type": "application/json" }, '{"data":[]}');
    const response = await withProviderNetworkPolicy(() =>
      fetch("https://custom.example:8443/v1/models?region=eu"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [] });
  });

  it.each(["http://127.0.0.1:3000/secret", "https://[::ffff:169.254.169.254]/secret"])(
    "rejects a native public redirect to a private IP before dispatch (%s)",
    async (location) => {
      const dispatch = vi.fn((_options, handler) => reply(handler, 307, { location }));
      network.dispatch = dispatch;
      await expect(
        withProviderNetworkPolicy(() => fetch("https://redirect.example/models")),
      ).rejects.toMatchObject({ cause: expect.any(InvalidProviderUrlError) });
      expect(dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it("checks DNS again when a public redirect targets a private hostname", async () => {
    network.dispatch = (_options, handler) => {
      network.dispatch = undefined;
      return reply(handler, 307, { location: "https://private-redirect.example/secret" });
    };
    network.lookup.mockImplementation((_host, _options, callback) =>
      callback(null, [{ address: "10.0.0.1", family: 4 }]),
    );
    await expect(
      withProviderNetworkPolicy(() => fetch("https://public-redirect.example/models")),
    ).rejects.toMatchObject({ cause: expect.any(InvalidProviderUrlError) });
    expect(network.lookup).toHaveBeenCalledWith(
      "private-redirect.example",
      { all: true },
      expect.any(Function),
    );
  });

  it("preserves native public-to-public redirect behavior", async () => {
    const origins: string[] = [];
    network.dispatch = (options, handler) => {
      origins.push(String(options.origin));
      return origins.length === 1
        ? reply(handler, 307, { location: "https://second-public.example/result?region=eu" })
        : reply(handler, 200, {}, "model-result");
    };
    const response = await withProviderNetworkPolicy(() =>
      fetch("https://first-public.example/models"),
    );
    expect(await response.text()).toBe("model-result");
    expect(origins).toEqual(["https://first-public.example", "https://second-public.example"]);
  });
});
