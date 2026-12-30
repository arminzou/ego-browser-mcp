import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const server = createMcpServer({ transport: rpcTransport, uploadDirs: [tmpdir()] });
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
        "page_upload",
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

      const phoneShot = await client.callTool({
        name: "page_screenshot",
        arguments: { sessionId, pageId, width: 390, top: 5 },
      });
      assert.equal((phoneShot.structuredContent as { pageHeight: number }).pageHeight, 3905);
      for (const bad of [{ width: 100 }, { width: 390.5 }, { width: 5000 }, { top: 800 }]) {
        const refused = await client.callTool({
          name: "page_screenshot",
          arguments: { sessionId, pageId, ...bad },
        });
        assert.equal(refused.isError, true, JSON.stringify(bad));
      }

      const tmpDir = await mkdtemp(join(tmpdir(), "ego-mcp-test-"));
      const localFile = join(tmpDir, "report.pdf");
      await writeFile(localFile, "%PDF-1.4 test");
      try {
        const uploaded = await client.callTool({
          name: "page_upload",
          arguments: { sessionId, pageId, target: "input[type=file]", filePath: localFile },
        });
        assert.notEqual(uploaded.isError, true);
        assert.equal((uploaded.structuredContent as { fileName: string }).fileName, "report.pdf");
        const stagedPath = backend.uploadedPaths[0];
        assert.ok(stagedPath);
        assert.equal(await readFile(stagedPath, "utf8"), "%PDF-1.4 test");
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }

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
      const stagedPath = backend.uploadedPaths[0];
      assert.ok(stagedPath);
      await assert.rejects(() => access(stagedPath));
    } finally {
      await client.close();
      await server.close();
      await rpcTransport.close();
    }
  });

  it("uploads only non-hidden files inside the allowed directories", async () => {
    const base = await mkdtemp(join(tmpdir(), "ego-mcp-allow-"));
    const first = join(base, "first");
    const second = join(base, "second");
    const outside = join(base, "first-evil");
    const hidden = join(first, ".git");
    for (const dir of [first, second, outside, hidden]) {
      await mkdir(dir);
      await writeFile(join(dir, "a.txt"), "x");
    }
    await symlink(outside, join(first, "escape"), "junction");
    await symlink(hidden, join(first, "unhide"), "junction");
    await symlink(second, join(first, "allowed"), "junction");

    const upload = async (uploadDirs: string[], filePath: string) => {
      const backend = new FakeBrowserBackend();
      const worker = new DesktopWorker({ backend, uploadRootDir: join(base, "staging") });
      const rpcTransport = new InMemoryRpcTransport((env) => worker.handleEnvelope(env));
      const server = createMcpServer({ transport: rpcTransport, uploadDirs });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test-client", version: "0.0.1" });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      try {
        const created = await client.callTool({ name: "session_create", arguments: {} });
        const { sessionId } = (created.structuredContent as { session: { sessionId: string } }).session;
        const res = await client.callTool({
          name: "page_upload",
          arguments: { sessionId, pageId: "p1", target: "input", filePath },
        });
        assert.equal(backend.uploadedPaths.length, res.isError === true ? 0 : 1);
        return res.isError !== true;
      } finally {
        await client.close();
        await server.close();
        await rpcTransport.close();
      }
    };

    try {
      const dirs = [join(base, "missing"), first, second];
      assert.equal(await upload(dirs, join(first, "a.txt")), true);
      assert.equal(await upload(dirs, join(second, "a.txt")), true);
      assert.equal(await upload(dirs, join(first, "allowed", "a.txt")), true);
      for (const bad of [
        join(outside, "a.txt"),
        `${first}/../first-evil/a.txt`,
        join(first, "escape", "a.txt"),
        join(hidden, "a.txt"),
        join(first, "unhide", "a.txt"),
      ]) {
        assert.equal(await upload(dirs, bad), false, bad);
      }
      assert.equal(await upload([], join(first, "a.txt")), false);
    } finally {
      await rm(base, { recursive: true, force: true });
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
