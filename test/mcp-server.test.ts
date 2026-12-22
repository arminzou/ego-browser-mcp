import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp-server.js";
import { InMemoryRpcTransport } from "../src/transport.js";
import { DesktopWorker } from "../src/worker.js";
import { FakeBrowserBackend } from "./fake-backend.js";

describe("MCP server tool round-trip", () => {
  it("lists all tools and runs the full lifecycle through the MCP SDK", async () => {
    const backend = new FakeBrowserBackend();
    const worker = new DesktopWorker({ backend });
    const rpcTransport = new InMemoryRpcTransport((env) => worker.handleEnvelope(env));
    const server = createMcpServer({ transport: rpcTransport });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "page_click",
        "page_open",
        "page_press",
        "page_screenshot",
        "page_scroll",
        "page_snapshot",
        "page_type",
        "session_close",
        "session_create",
        "session_handoff",
        "session_list",
        "session_resume",
      ]);

      const created = await client.callTool({ name: "session_create", arguments: { name: "mcp-test" } });
      assert.notEqual(created.isError, true);
      const sessionId = (created.structuredContent as { session: { sessionId: string } }).session.sessionId;

      const listRes = await client.callTool({ name: "session_list", arguments: {} });
      assert.equal((listRes.structuredContent as { sessions: unknown[] }).sessions.length, 1);

      const opened = await client.callTool({
        name: "page_open",
        arguments: { sessionId, url: "https://example.com" },
      });
      const pageId = (opened.structuredContent as { page: { pageId: string } }).page.pageId;

      const snap = await client.callTool({
        name: "page_snapshot",
        arguments: { sessionId, pageId, scope: "viewport" },
      });
      assert.notEqual(snap.isError, true);
      assert.match((snap.structuredContent as { text: string }).text, /example\.com/);

      assert.notEqual(
        (await client.callTool({ name: "page_click", arguments: { sessionId, pageId, target: "@1" } })).isError,
        true,
      );
      assert.notEqual(
        (
          await client.callTool({
            name: "page_type",
            arguments: { sessionId, pageId, target: "@2", text: "hi" },
          })
        ).isError,
        true,
      );
      assert.notEqual(
        (await client.callTool({ name: "page_press", arguments: { sessionId, pageId, key: "Enter" } })).isError,
        true,
      );
      assert.notEqual(
        (await client.callTool({ name: "page_scroll", arguments: { sessionId, pageId, deltaY: 300 } })).isError,
        true,
      );

      const shot = await client.callTool({
        name: "page_screenshot",
        arguments: { sessionId, pageId },
      });
      assert.notEqual(shot.isError, true);
      const shotContent = shot.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
      assert.equal(shotContent[0]?.type, "image");
      assert.equal(shotContent[0]?.mimeType, "image/png");
      assert.ok((shotContent[0]?.data ?? "").length > 0);
      assert.equal(shotContent[1]?.type, "text");
      assert.ok(!(shotContent[1]?.text ?? "").includes(shotContent[0]?.data ?? ""));
      assert.equal((shot.structuredContent as { mimeType: string }).mimeType, "image/png");

      const handoff = await client.callTool({
        name: "session_handoff",
        arguments: { sessionId, reason: "captcha" },
      });
      assert.equal((handoff.structuredContent as { session: { kind: string } }).session.kind, "handoff");

      const blockedClick = await client.callTool({
        name: "page_click",
        arguments: { sessionId, pageId, target: "@1" },
      });
      assert.equal(blockedClick.isError, true);

      const resume = await client.callTool({ name: "session_resume", arguments: { sessionId } });
      assert.equal((resume.structuredContent as { session: { kind: string } }).session.kind, "active");

      const closed = await client.callTool({ name: "session_close", arguments: { sessionId } });
      assert.equal((closed.structuredContent as { session: { kind: string } }).session.kind, "closed");
    } finally {
      await client.close();
      await server.close();
      await rpcTransport.close();
    }
  });

  it("rejects invalid MCP tool arguments at the server boundary", async () => {
    const worker = new DesktopWorker({ backend: new FakeBrowserBackend() });
    const rpcTransport = new InMemoryRpcTransport((env) => worker.handleEnvelope(env));
    const server = createMcpServer({ transport: rpcTransport });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const badUrl = await client.callTool({
        name: "page_open",
        arguments: { sessionId: "s-valid", url: "file:///etc/passwd" },
      });
      assert.equal(badUrl.isError, true);

      const missingRoot = await client.callTool({
        name: "page_snapshot",
        arguments: { sessionId: "s-valid", pageId: "p1", scope: "subtree" },
      });
      assert.equal(missingRoot.isError, true);
    } finally {
      await client.close();
      await server.close();
      await rpcTransport.close();
    }
  });
});
