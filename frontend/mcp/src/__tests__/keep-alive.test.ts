import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { KEEP_ALIVE_TIMEOUT_MS, listen } from "../app.js";

/** The AWS ALB's default idle timeout, which the server must outlast. */
const LOAD_BALANCER_IDLE_TIMEOUT_MS = 60_000;

/** Longer than Node's default idle close (5 s keep-alive plus a 1 s buffer). */
const IDLE_GAP_MS = 6_500;

const servers: { close: (callback?: () => void) => unknown }[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
});

/** Sends one request on `socket` and resolves with the response's status line. */
function exchange(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = "";
    const onData = (chunk: Buffer) => {
      received += chunk.toString();
      const end = received.indexOf("\r\n\r\n");
      const length = /content-length: (\d+)/i.exec(received);
      if (end !== -1 && length && received.length >= end + 4 + Number(length[1])) {
        socket.off("data", onData);
        resolve(received.split("\r\n")[0]!);
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
  });
}

describe("idle connections", () => {
  it("stay open longer than the load balancer keeps them, on the server listen starts", () => {
    const server = listen({ fetch: () => new Response("ok") }, 0);
    servers.push(server);
    expect((server as Server).keepAliveTimeout).toBe(KEEP_ALIVE_TIMEOUT_MS);
    expect(KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(LOAD_BALANCER_IDLE_TIMEOUT_MS);
  });

  it("can be reused after an idle gap Node's default would have closed", async () => {
    const server = listen({ fetch: () => new Response("ok") }, 0);
    servers.push(server);
    await new Promise<void>((ready) => server.once("listening", () => ready()));
    const { port } = server.address() as AddressInfo;

    // allowHalfOpen: like the load balancer, the client keeps its side open when
    // the server closes, so a closed connection is reused rather than noticed.
    const socket = connect({ port, allowHalfOpen: true });
    await new Promise<void>((connected) => socket.once("connect", () => connected()));
    try {
      expect(await exchange(socket)).toBe("HTTP/1.1 200 OK");
      await new Promise((idle) => setTimeout(idle, IDLE_GAP_MS));
      if (socket.readableEnded) throw new Error("server had closed the connection");
      expect(await exchange(socket)).toBe("HTTP/1.1 200 OK");
    } finally {
      socket.destroy();
    }
  }, 15_000);
});
