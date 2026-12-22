import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { describe, it } from "node:test";
import { ProtocolError, createSessionId, parsePageId } from "../src/protocol.js";
import {
  LoopbackTcpTransportClient,
  LoopbackTcpTransportServer,
  assertLoopbackHost,
} from "../src/transport.js";

describe("loopback host guard", () => {
  it("allows loopback addresses and rejects public interfaces", () => {
    assert.equal(assertLoopbackHost("127.0.0.1"), "127.0.0.1");
    assert.equal(assertLoopbackHost("::1"), "::1");
    assert.equal(assertLoopbackHost("localhost"), "localhost");

    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com"]) {
      assert.throws(
        () => assertLoopbackHost(host),
        (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_REQUEST",
      );
    }
  });
});

describe("LoopbackTcpTransport", () => {
  it("correlates concurrent out-of-order responses over loopback TCP", async () => {
    const sid = createSessionId();
    const pageId = parsePageId("p1");
    const server = new LoopbackTcpTransportServer({
      host: "127.0.0.1",
      port: 0,
      handler: async (envelope) => {
        if (envelope.payload.method === "page.snapshot") {
          const delay = envelope.payload.params.scope === "full_page" ? 40 : 5;
          await new Promise((r) => setTimeout(r, delay));
          return {
            kind: "response",
            id: envelope.id,
            ok: true,
            result: {
              sessionId: sid,
              pageId,
              scope: envelope.payload.params.scope ?? "viewport",
              text: delay === 40 ? "slow" : "fast",
            },
          };
        }
        return {
          kind: "response",
          id: envelope.id,
          ok: false,
          error: { code: "INVALID_REQUEST", message: "unexpected" },
        };
      },
    });

    const { port } = await server.listen();
    const client = new LoopbackTcpTransportClient({ host: "127.0.0.1", port, timeoutMs: 2_000 });

    try {
      const [slow, fast] = await Promise.all([
        client.request({ method: "page.snapshot", params: { sessionId: sid, pageId, scope: "full_page" } }),
        client.request({ method: "page.snapshot", params: { sessionId: sid, pageId, scope: "viewport" } }),
      ]);
      assert.equal(slow.text, "slow");
      assert.equal(fast.text, "fast");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("times out when the worker never replies", async () => {
    const server = new LoopbackTcpTransportServer({
      host: "127.0.0.1",
      port: 0,
      handler: async () => new Promise(() => {}),
    });

    const { port } = await server.listen();
    const client = new LoopbackTcpTransportClient({ host: "127.0.0.1", port, timeoutMs: 50 });

    try {
      await assert.rejects(
        () => client.request({ method: "session.list", params: {} }),
        (err: unknown) => err instanceof ProtocolError && err.code === "TIMEOUT",
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("returns structured error responses for malformed JSON frames without crashing", async () => {
    const server = new LoopbackTcpTransportServer({
      host: "127.0.0.1",
      port: 0,
      handler: async (envelope) => ({
        kind: "response",
        id: envelope.id,
        ok: true,
        result: { sessions: [] },
      }),
    });

    const { port } = await server.listen();
    const client = new LoopbackTcpTransportClient({ host: "127.0.0.1", port });

    try {
      const rawReply = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.setEncoding("utf8");
        socket.once("error", reject);
        socket.on("data", (chunk: string) => {
          const line = chunk.trim();
          if (line.length > 0) {
            socket.end();
            resolve(line);
          }
        });
        socket.write("not json\n");
      });

      const parsed = JSON.parse(rawReply) as { ok: boolean; error: { code: string } };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.error.code, "INVALID_REQUEST");

      const listRes = await client.request({ method: "session.list", params: {} });
      assert.deepEqual(listRes.sessions, []);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
