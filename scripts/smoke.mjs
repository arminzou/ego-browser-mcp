import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DesktopWorker,
  HttpUrlSchema,
  LoopbackTcpTransportServer,
  ProtocolError,
  assertLoopbackHost,
  createSessionId,
  isPageId,
  isSessionId,
  parsePageId,
  parseRpcRequestEnvelope,
  transitionSession,
} from "../dist/index.js";

function createSmokeBackend() {
  const sessions = new Map();
  return {
    async createSession({ sessionId, name }) {
      const initialPage = { pageId: parsePageId("p1"), url: "about:blank", title: "New Tab" };
      sessions.set(sessionId, { name, pages: new Map([[initialPage.pageId, initialPage]]), next: 2 });
      return { initialPage };
    },
    async openPage({ sessionId, url, pageId }) {
      const s = sessions.get(sessionId);
      const id = pageId ?? parsePageId(`p${s.next++}`);
      const page = { pageId: id, url, title: `Smoke ${url}` };
      s.pages.set(id, page);
      return page;
    },
    async snapshot({ sessionId, pageId, scope }) {
      const page = sessions.get(sessionId).pages.get(pageId);
      return { text: `[smoke ${scope}] ${page.url}`, url: page.url, title: page.title };
    },
    async click({ sessionId, pageId }) {
      return { url: sessions.get(sessionId).pages.get(pageId).url };
    },
    async type() {},
    async press() {},
    async scroll() {},
    async screenshot({ outputPath }) {
      const data =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      return {
        data,
        mimeType: "image/png",
        sizeBytes: Buffer.from(data, "base64").byteLength,
        ...(outputPath !== undefined ? { path: outputPath } : {}),
      };
    },
    async upload() {},
    async handoffSession() {},
    async resumeSession({ sessionId }) {
      return { pages: [...sessions.get(sessionId).pages.values()] };
    },
    async closeSession() {},
  };
}

function runProtocolSelfCheck() {
  assert.equal(isSessionId("s-ok_1.a"), true);
  assert.equal(isSessionId("../bad"), false);
  assert.equal(isPageId("p1"), true);
  assert.equal(isPageId("p/1"), false);
  assert.equal(HttpUrlSchema.safeParse("https://example.com").success, true);
  assert.equal(HttpUrlSchema.safeParse("file:///etc/passwd").success, false);

  assert.throws(
    () =>
      parseRpcRequestEnvelope({
        kind: "request",
        id: "r-1",
        payload: { method: "page.snapshot", params: { sessionId: "s-1", pageId: "p1", scope: "subtree" } },
      }),
    (err) => err instanceof ProtocolError && err.code === "INVALID_REQUEST",
  );

  assert.throws(
    () =>
      parseRpcRequestEnvelope({
        kind: "request",
        id: "r-2",
        payload: { method: "session.create", params: { name: "x", unexpected: true } },
      }),
    (err) => err instanceof ProtocolError && err.code === "INVALID_REQUEST",
  );

  const closed = transitionSession(
    {
      kind: "active",
      sessionId: createSessionId(),
      name: "self-check",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      pages: [],
    },
    { kind: "close", now: "2026-01-01T00:01:00.000Z" },
  );
  assert.throws(
    () => transitionSession(closed, { kind: "handoff", now: "2026-01-01T00:02:00.000Z" }),
    (err) => err instanceof ProtocolError && err.code === "INVALID_STATE",
  );

  assert.throws(
    () => assertLoopbackHost("0.0.0.0"),
    (err) => err instanceof ProtocolError && err.code === "INVALID_REQUEST",
  );
}

async function verifyWorkerRefusesPublicBind() {
  const workerBin = fileURLToPath(new URL("../dist/bin/worker.js", import.meta.url));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerBin, "--host", "0.0.0.0", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(result.code, 0, "worker must refuse public bind 0.0.0.0");
  assert.match(result.stderr, /non-loopback/i);
}

async function runExecutableMcpSmoke() {
  const worker = new DesktopWorker({ backend: createSmokeBackend() });
  const rpcServer = new LoopbackTcpTransportServer({
    host: "127.0.0.1",
    port: 0,
    handler: (envelope) => worker.handleEnvelope(envelope),
  });
  const { port } = await rpcServer.listen();

  const mcpBin = fileURLToPath(new URL("../dist/bin/mcp-server.js", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin, "--host", "127.0.0.1", "--port", String(port)],
  });
  const client = new Client({ name: "ego-browser-mcp-smoke", version: "0.1.0" });

  await client.connect(transport);
  try {
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 13);

    const created = await client.callTool({ name: "session_create", arguments: { name: "smoke" } });
    assert.notEqual(created.isError, true);
    const sessionId = created.structuredContent.session.sessionId;

    const listRes = await client.callTool({ name: "session_list", arguments: {} });
    assert.equal(listRes.structuredContent.sessions.length, 1);

    const opened = await client.callTool({
      name: "page_open",
      arguments: { sessionId, url: "https://example.com" },
    });
    const pageId = opened.structuredContent.page.pageId;

    const snap = await client.callTool({
      name: "page_snapshot",
      arguments: { sessionId, pageId, scope: "viewport" },
    });
    assert.match(snap.structuredContent.text, /example\.com/);

    assert.notEqual(
      (await client.callTool({ name: "page_click", arguments: { sessionId, pageId, target: "@1" } })).isError,
      true,
    );
    assert.notEqual(
      (
        await client.callTool({
          name: "page_type",
          arguments: { sessionId, pageId, target: "@2", text: "smoke" },
        })
      ).isError,
      true,
    );
    assert.notEqual(
      (await client.callTool({ name: "page_press", arguments: { sessionId, pageId, key: "Enter" } })).isError,
      true,
    );
    assert.notEqual(
      (await client.callTool({ name: "page_scroll", arguments: { sessionId, pageId, deltaY: 250 } })).isError,
      true,
    );
    const shot = await client.callTool({ name: "page_screenshot", arguments: { sessionId, pageId } });
    assert.equal(shot.content[0].type, "image");
    assert.equal(shot.content[0].mimeType, "image/png");
    assert.ok(shot.content[0].data.length > 0);
    assert.equal(shot.structuredContent.mimeType, "image/png");

    const handedOff = await client.callTool({
      name: "session_handoff",
      arguments: { sessionId, reason: "smoke handoff" },
    });
    assert.equal(handedOff.structuredContent.session.kind, "handoff");

    const resumed = await client.callTool({ name: "session_resume", arguments: { sessionId } });
    assert.equal(resumed.structuredContent.session.kind, "active");

    const closed = await client.callTool({ name: "session_close", arguments: { sessionId } });
    assert.equal(closed.structuredContent.session.kind, "closed");

    const afterClose = await client.callTool({
      name: "page_click",
      arguments: { sessionId, pageId, target: "@1" },
    });
    assert.equal(afterClose.isError, true);

    const invalidUrl = await client.callTool({
      name: "page_open",
      arguments: { sessionId, url: "javascript:alert(1)" },
    });
    assert.equal(invalidUrl.isError, true);

    return { port, toolCount: tools.tools.length, sessionId, pageId };
  } finally {
    await client.close();
    await rpcServer.close();
  }
}

runProtocolSelfCheck();
await verifyWorkerRefusesPublicBind();
const summary = await runExecutableMcpSmoke();
console.log(JSON.stringify({ ok: true, checks: ["protocol_self_check", "worker_loopback_guard", "mcp_stdio_roundtrip"], ...summary }));
