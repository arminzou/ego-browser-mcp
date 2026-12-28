import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserBackend } from "./backend.js";
import {
  MAX_UPLOAD_BYTES,
  ProtocolError,
  createSessionId,
  isRequestId,
  parseRequestId,
  parseRpcRequestEnvelope,
  transitionSession,
  type ActiveSessionState,
  type PageSummary,
  type RpcRequest,
  type RpcRequestEnvelope,
  type RpcResponseEnvelope,
  type RpcResult,
  type SessionId,
  type SessionState,
} from "./protocol.js";

const UNKNOWN_REQUEST_ID = parseRequestId("unknown");

export interface DesktopWorkerOptions {
  readonly backend: BrowserBackend;
  readonly now?: () => string;
  readonly uploadRootDir?: string;
}

export class DesktopWorker {
  private readonly backend: BrowserBackend;
  private readonly now: () => string;
  private readonly uploadRootDir: string;
  private readonly sessions = new Map<SessionId, SessionState>();
  private readonly queues = new Map<SessionId, Promise<void>>();

  constructor(options: DesktopWorkerOptions) {
    this.backend = options.backend;
    this.now = options.now ?? (() => new Date().toISOString());
    this.uploadRootDir = options.uploadRootDir ?? join(tmpdir(), "ego-mcp-uploads");
  }

  async handleEnvelope(rawEnvelope: unknown): Promise<RpcResponseEnvelope> {
    let envelope: RpcRequestEnvelope;
    try {
      envelope = parseRpcRequestEnvelope(rawEnvelope);
    } catch (err) {
      const id =
        typeof rawEnvelope === "object" &&
        rawEnvelope !== null &&
        "id" in rawEnvelope &&
        typeof rawEnvelope.id === "string" &&
        isRequestId(rawEnvelope.id)
          ? rawEnvelope.id
          : UNKNOWN_REQUEST_ID;
      const rpcError =
        err instanceof ProtocolError
          ? err.toRpcError()
          : { code: "INVALID_REQUEST" as const, message: String(err) };
      return {
        kind: "response",
        id,
        ok: false,
        error: rpcError,
      };
    }

    try {
      const result = await this.dispatch(envelope.payload);
      return {
        kind: "response",
        id: envelope.id,
        ok: true,
        result,
      };
    } catch (err) {
      const rpcError =
        err instanceof ProtocolError
          ? err.toRpcError()
          : { code: "BACKEND_ERROR" as const, message: err instanceof Error ? err.message : String(err) };
      return {
        kind: "response",
        id: envelope.id,
        ok: false,
        error: rpcError,
      };
    }
  }

  private runSerialized<T>(sessionId: SessionId, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(sessionId, tail);
    void tail.finally(() => {
      if (this.queues.get(sessionId) === tail) {
        this.queues.delete(sessionId);
      }
    });
    return run;
  }

  private requireSession(sessionId: SessionId): SessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new ProtocolError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }
    return session;
  }

  private requireActive(sessionId: SessionId): ActiveSessionState {
    const session = this.requireSession(sessionId);
    if (session.kind !== "active") {
      throw new ProtocolError(
        "INVALID_STATE",
        `Session ${sessionId} is "${session.kind}" and cannot run page actions`,
      );
    }
    return session;
  }

  private upsertPage(session: ActiveSessionState, page: PageSummary, timestamp: string): ActiveSessionState {
    const existingIdx = session.pages.findIndex((p) => p.pageId === page.pageId);
    const pages = [...session.pages];
    if (existingIdx === -1) {
      pages.push(page);
    } else {
      pages[existingIdx] = page;
    }
    return {
      ...session,
      updatedAt: timestamp,
      activePageId: page.pageId,
      pages,
    };
  }

  private async dispatch(request: RpcRequest): Promise<RpcResult> {
    switch (request.method) {
      case "session.create": {
        const sessionId = createSessionId();
        const name = request.params.name ?? `ego-${sessionId.slice(2, 10)}`;
        const createdAt = this.now();
        const { initialPage } = await this.backend.createSession({ sessionId, name });
        const session: ActiveSessionState = {
          kind: "active",
          sessionId,
          name,
          createdAt,
          updatedAt: createdAt,
          activePageId: initialPage.pageId,
          pages: [initialPage],
        };
        this.sessions.set(sessionId, session);
        return { session };
      }

      case "session.list": {
        const includeClosed = request.params.includeClosed ?? false;
        const sessions = [...this.sessions.values()].filter(
          (session) => includeClosed || session.kind !== "closed",
        );
        return { sessions };
      }

      case "session.handoff": {
        const { sessionId, reason } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          await this.backend.handoffSession({ sessionId, name: current.name });
          const next = transitionSession(current, {
            kind: "handoff",
            now: this.now(),
            ...(reason !== undefined ? { reason } : {}),
          });
          this.sessions.set(sessionId, next);
          return { session: next };
        });
      }

      case "session.resume": {
        const { sessionId } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireSession(sessionId);
          if (current.kind !== "handoff") {
            throw new ProtocolError(
              "INVALID_STATE",
              `Cannot resume session ${sessionId} from state "${current.kind}"`,
            );
          }
          const { pages } = await this.backend.resumeSession({ sessionId, name: current.name });
          const next = transitionSession(current, {
            kind: "resume",
            now: this.now(),
            pages,
          });
          this.sessions.set(sessionId, next);
          return { session: next };
        });
      }

      case "session.close": {
        const { sessionId } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireSession(sessionId);
          if (current.kind === "closed") {
            return { session: current };
          }
          await this.backend.closeSession({ sessionId, name: current.name });
          await rm(join(this.uploadRootDir, sessionId), { recursive: true, force: true }).catch(() => {});
          const next = transitionSession(current, {
            kind: "close",
            now: this.now(),
          });
          this.sessions.set(sessionId, next);
          return { session: next };
        });
      }

      case "page.open": {
        const { sessionId, url, pageId } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          const page = await this.backend.openPage({
            sessionId,
            name: current.name,
            url,
            ...(pageId !== undefined ? { pageId } : {}),
          });
          this.sessions.set(sessionId, this.upsertPage(current, page, this.now()));
          return { sessionId, page };
        });
      }

      case "page.snapshot": {
        const { sessionId, pageId, scope = "viewport", root } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          const snap = await this.backend.snapshot({
            sessionId,
            name: current.name,
            pageId,
            scope,
            ...(root !== undefined ? { root } : {}),
          });
          return {
            sessionId,
            pageId,
            scope,
            text: snap.text,
            ...(snap.url !== undefined ? { url: snap.url } : {}),
            ...(snap.title !== undefined ? { title: snap.title } : {}),
          };
        });
      }

      case "page.click": {
        const { sessionId, pageId, target, label } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          const clickRes = await this.backend.click({
            sessionId,
            name: current.name,
            pageId,
            target,
            ...(label !== undefined ? { label } : {}),
          });
          if (clickRes.url !== undefined) {
            const existing = current.pages.find((p) => p.pageId === pageId);
            if (existing) {
              this.sessions.set(
                sessionId,
                this.upsertPage(current, { ...existing, url: clickRes.url }, this.now()),
              );
            }
          }
          return {
            sessionId,
            pageId,
            target,
            ...(clickRes.url !== undefined ? { url: clickRes.url } : {}),
          };
        });
      }

      case "page.type": {
        const { sessionId, pageId, target, text } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          await this.backend.type({ sessionId, name: current.name, pageId, target, text });
          return { sessionId, pageId, ok: true as const };
        });
      }

      case "page.press": {
        const { sessionId, pageId, key } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          await this.backend.press({ sessionId, name: current.name, pageId, key });
          return { sessionId, pageId, ok: true as const };
        });
      }

      case "page.scroll": {
        const { sessionId, pageId, deltaX = 0, deltaY, label } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          await this.backend.scroll({
            sessionId,
            name: current.name,
            pageId,
            deltaX,
            deltaY,
            ...(label !== undefined ? { label } : {}),
          });
          return { sessionId, pageId, ok: true as const };
        });
      }

      case "page.screenshot": {
        const { sessionId, pageId, outputPath, width, top } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          const shot = await this.backend.screenshot({
            sessionId,
            name: current.name,
            pageId,
            ...(outputPath !== undefined ? { outputPath } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(top !== undefined ? { top } : {}),
          });
          return {
            sessionId,
            pageId,
            data: shot.data,
            mimeType: shot.mimeType,
            sizeBytes: shot.sizeBytes,
            ...(shot.path !== undefined ? { path: shot.path } : {}),
            ...(shot.pageHeight !== undefined ? { pageHeight: shot.pageHeight } : {}),
          };
        });
      }

      case "page.upload": {
        const { sessionId, pageId, target, fileName, data, mode = "input" } = request.params;
        return this.runSerialized(sessionId, async () => {
          const current = this.requireActive(sessionId);
          const bytes = Buffer.from(data, "base64");
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
            throw new ProtocolError(
              "INVALID_REQUEST",
              `Upload size must be between 1 and ${MAX_UPLOAD_BYTES} bytes (got ${bytes.byteLength})`,
            );
          }
          const stageDir = join(this.uploadRootDir, sessionId, randomUUID());
          const stagedFilePath = join(stageDir, fileName);
          await mkdir(stageDir, { recursive: true });
          await writeFile(stagedFilePath, bytes);
          await this.backend.upload({
            sessionId,
            name: current.name,
            pageId,
            target,
            stagedFilePath,
            mode,
          });
          return {
            sessionId,
            pageId,
            fileName,
            sizeBytes: bytes.byteLength,
            mode,
          };
        });
      }

      default: {
        const _exhaustive: never = request;
        throw new ProtocolError("PROTOCOL_ERROR", `Unhandled RPC method: ${String(_exhaustive)}`);
      }
    }
  }
}
