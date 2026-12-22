import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProtocolError, createSessionId, parsePageId } from "../src/protocol.js";
import { InMemoryRpcTransport } from "../src/transport.js";
import { DesktopWorker } from "../src/worker.js";
import { FakeBrowserBackend } from "./fake-backend.js";

describe("DesktopWorker", () => {
  it("runs the full session and page lifecycle through the transport boundary", async () => {
    const backend = new FakeBrowserBackend();
    const worker = new DesktopWorker({ backend });
    const transport = new InMemoryRpcTransport((env) => worker.handleEnvelope(env));

    const { session } = await transport.request({
      method: "session.create",
      params: { name: "demo" },
    });
    assert.equal(session.kind, "active");
    const sid = session.sessionId;

    const opened = await transport.request({
      method: "page.open",
      params: { sessionId: sid, url: "https://example.com" },
    });
    const pageId = opened.page.pageId;
    assert.equal(opened.page.url, "https://example.com");

    const snap = await transport.request({
      method: "page.snapshot",
      params: { sessionId: sid, pageId, scope: "viewport" },
    });
    assert.match(snap.text, /https:\/\/example\.com/);

    await transport.request({
      method: "page.click",
      params: { sessionId: sid, pageId, target: "@1", label: "click link" },
    });
    await transport.request({
      method: "page.type",
      params: { sessionId: sid, pageId, target: "@2", text: "hello" },
    });
    await transport.request({
      method: "page.press",
      params: { sessionId: sid, pageId, key: "Enter" },
    });
    await transport.request({
      method: "page.scroll",
      params: { sessionId: sid, pageId, deltaY: 400 },
    });
    const shot = await transport.request({
      method: "page.screenshot",
      params: { sessionId: sid, pageId },
    });
    assert.equal(shot.mimeType, "image/png");

    const handedOff = await transport.request({
      method: "session.handoff",
      params: { sessionId: sid, reason: "MFA prompt" },
    });
    assert.equal(handedOff.session.kind, "handoff");

    await assert.rejects(
      () => transport.request({ method: "page.click", params: { sessionId: sid, pageId, target: "@1" } }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_STATE",
    );

    const resumed = await transport.request({
      method: "session.resume",
      params: { sessionId: sid },
    });
    assert.equal(resumed.session.kind, "active");

    const closed1 = await transport.request({ method: "session.close", params: { sessionId: sid } });
    const closed2 = await transport.request({ method: "session.close", params: { sessionId: sid } });
    assert.equal(closed1.session.kind, "closed");
    assert.deepEqual(closed2.session, closed1.session);
    assert.equal(backend.events.filter((e) => e === `close:${sid}`).length, 1);

    const activeList = await transport.request({ method: "session.list", params: {} });
    assert.equal(activeList.sessions.length, 0);
    const fullList = await transport.request({ method: "session.list", params: { includeClosed: true } });
    assert.equal(fullList.sessions.length, 1);
  });

  it("serializes concurrent actions within one session and allows parallelism across sessions", async () => {
    const backend = new FakeBrowserBackend();
    const order: string[] = [];
    let releaseFirstClick!: () => void;
    const firstClickGate = new Promise<void>((resolve) => {
      releaseFirstClick = resolve;
    });

    backend.onAction = async (event) => {
      order.push(`start:${event}`);
      if (event.endsWith(":@slow")) {
        await firstClickGate;
      }
      order.push(`end:${event}`);
    };

    const worker = new DesktopWorker({ backend });
    const transport = new InMemoryRpcTransport((env) => worker.handleEnvelope(env));

    const { session: s1 } = await transport.request({ method: "session.create", params: { name: "one" } });
    const { session: s2 } = await transport.request({ method: "session.create", params: { name: "two" } });
    const p1 = parsePageId("p1");
    order.length = 0;

    const slowClick = transport.request({
      method: "page.click",
      params: { sessionId: s1.sessionId, pageId: p1, target: "@slow" },
    });
    const queuedType = transport.request({
      method: "page.type",
      params: { sessionId: s1.sessionId, pageId: p1, target: "@2", text: "after" },
    });
    const otherSessionClick = transport.request({
      method: "page.click",
      params: { sessionId: s2.sessionId, pageId: p1, target: "@other" },
    });

    await otherSessionClick;
    assert.ok(order.includes(`end:click:${s2.sessionId}:p1:@other`));
    assert.ok(!order.includes(`start:type:${s1.sessionId}:p1:@2:after`));

    releaseFirstClick();
    await Promise.all([slowClick, queuedType]);

    const slowEnd = order.indexOf(`end:click:${s1.sessionId}:p1:@slow`);
    const typeStart = order.indexOf(`start:type:${s1.sessionId}:p1:@2:after`);
    assert.ok(slowEnd !== -1 && typeStart > slowEnd);
  });

  it("returns SESSION_NOT_FOUND for unknown session IDs", async () => {
    const worker = new DesktopWorker({ backend: new FakeBrowserBackend() });
    const transport = new InMemoryRpcTransport((env) => worker.handleEnvelope(env));

    await assert.rejects(
      () => transport.request({ method: "session.close", params: { sessionId: createSessionId() } }),
      (err: unknown) => err instanceof ProtocolError && err.code === "SESSION_NOT_FOUND",
    );
  });
});
