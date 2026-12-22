import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HttpUrlSchema,
  ProtocolError,
  SessionIdSchema,
  PageIdSchema,
  createRequestId,
  createSessionId,
  isPageId,
  isSessionId,
  parseRpcRequestEnvelope,
  parseRpcResponseEnvelope,
  parseRpcResult,
  transitionSession,
  type ActiveSessionState,
} from "../src/protocol.js";

describe("protocol IDs and boundaries", () => {
  it("accepts valid branded IDs and rejects unsafe strings", () => {
    const sid = createSessionId();
    const rid = createRequestId();
    assert.equal(isSessionId(sid), true);
    assert.equal(SessionIdSchema.safeParse(sid).success, true);
    assert.equal(isPageId("p1"), true);
    assert.equal(PageIdSchema.safeParse("page_2.a").success, true);
    assert.match(rid, /^r-/);

    for (const bad of ["", "../escape", "has space", "-leading-dash", "a".repeat(65), "semi;colon"]) {
      assert.equal(SessionIdSchema.safeParse(bad).success, false, `expected reject for ${bad}`);
    }
    for (const bad of ["", "p/1", "p 1", "a".repeat(33)]) {
      assert.equal(PageIdSchema.safeParse(bad).success, false, `expected reject for ${bad}`);
    }
  });

  it("allows only http and https URLs", () => {
    assert.equal(HttpUrlSchema.safeParse("https://example.com/path?a=1").success, true);
    assert.equal(HttpUrlSchema.safeParse("http://127.0.0.1:8080").success, true);
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "not-a-url"]) {
      assert.equal(HttpUrlSchema.safeParse(bad).success, false, `expected reject for ${bad}`);
    }
  });

  it("requires root ref when snapshot scope is subtree", () => {
    const missingRoot = () =>
      parseRpcRequestEnvelope({
        kind: "request",
        id: "r-1",
        payload: {
          method: "page.snapshot",
          params: { sessionId: "s-1", pageId: "p1", scope: "subtree" },
        },
      });
    assert.throws(missingRoot, (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_REQUEST");

    const ok = parseRpcRequestEnvelope({
      kind: "request",
      id: "r-2",
      payload: {
        method: "page.snapshot",
        params: { sessionId: "s-1", pageId: "p1", scope: "subtree", root: "@12" },
      },
    });
    assert.equal(ok.payload.method, "page.snapshot");
  });

  it("rejects unknown fields on strict RPC envelopes", () => {
    assert.throws(
      () =>
        parseRpcRequestEnvelope({
          kind: "request",
          id: "r-1",
          payload: { method: "session.create", params: { name: "ok", extra: true } },
        }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_REQUEST",
    );

    assert.throws(
      () => parseRpcResponseEnvelope({ kind: "response", id: "r-1", ok: true, result: {}, extra: 1 }),
      (err: unknown) => err instanceof ProtocolError && err.code === "PROTOCOL_ERROR",
    );
  });

  it("rejects unsafe upload filenames and oversized payloads", () => {
    const ok = parseRpcResult("page.upload", {
      sessionId: "s-1",
      pageId: "p1",
      fileName: "armin-resume.pdf",
      sizeBytes: 1024,
      mode: "input",
    });
    assert.equal(ok.fileName, "armin-resume.pdf");

    for (const bad of ["../secret.pdf", "a/b.pdf", "a\\b.pdf", "CON.pdf", ""]) {
      assert.throws(
        () =>
          parseRpcResult("page.upload", {
            sessionId: "s-1",
            pageId: "p1",
            fileName: bad,
            sizeBytes: 10,
            mode: "input",
          }),
        (err: unknown) => err instanceof ProtocolError && err.code === "PROTOCOL_ERROR",
      );
    }
  });

  it("validates typed RPC results per method", () => {
    const res = parseRpcResult("page.screenshot", {
      sessionId: "s-1",
      pageId: "p1",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
      sizeBytes: 123,
    });
    assert.equal(res.mimeType, "image/png");
    assert.equal(res.data, "iVBORw0KGgo=");

    assert.throws(
      () =>
        parseRpcResult("page.screenshot", {
          sessionId: "s-1",
          pageId: "p1",
          data: "iVBORw0KGgo=",
          mimeType: "image/jpeg",
          sizeBytes: 123,
        }),
      (err: unknown) => err instanceof ProtocolError && err.code === "PROTOCOL_ERROR",
    );

    assert.throws(
      () =>
        parseRpcResult("page.screenshot", {
          sessionId: "s-1",
          pageId: "p1",
          data: "iVBORw0KGgo=",
          mimeType: "image/png",
          sizeBytes: 6 * 1024 * 1024,
        }),
      (err: unknown) => err instanceof ProtocolError && err.code === "PROTOCOL_ERROR",
    );
  });
});

describe("session state machine", () => {
  const baseSession: ActiveSessionState = {
    kind: "active",
    sessionId: createSessionId(),
    name: "test-session",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    activePageId: PageIdSchema.parse("p1"),
    pages: [{ pageId: PageIdSchema.parse("p1"), url: "about:blank" }],
  };

  it("transitions active -> handoff -> active -> closed and keeps close idempotent", () => {
    const handedOff = transitionSession(baseSession, {
      kind: "handoff",
      now: "2026-01-01T00:01:00.000Z",
      reason: "Sign in manually",
    });
    assert.equal(handedOff.kind, "handoff");
    assert.equal(handedOff.reason, "Sign in manually");

    const resumed = transitionSession(handedOff, {
      kind: "resume",
      now: "2026-01-01T00:02:00.000Z",
      pages: [{ pageId: PageIdSchema.parse("p2"), url: "https://example.com" }],
    });
    assert.equal(resumed.kind, "active");
    assert.equal(resumed.activePageId, "p2");

    const closed = transitionSession(resumed, { kind: "close", now: "2026-01-01T00:03:00.000Z" });
    assert.equal(closed.kind, "closed");

    const closedAgain = transitionSession(closed, { kind: "close", now: "2026-01-01T00:04:00.000Z" });
    assert.deepEqual(closedAgain, closed);
  });

  it("rejects illegal transitions", () => {
    assert.throws(
      () => transitionSession(baseSession, { kind: "resume", now: "2026-01-01T00:01:00.000Z", pages: [] }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_STATE",
    );

    const closed = transitionSession(baseSession, { kind: "close", now: "2026-01-01T00:01:00.000Z" });
    assert.throws(
      () => transitionSession(closed, { kind: "handoff", now: "2026-01-01T00:02:00.000Z" }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_STATE",
    );
  });
});
