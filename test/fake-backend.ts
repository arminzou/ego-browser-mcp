import type { BrowserBackend } from "../src/backend.js";
import {
  ProtocolError,
  parsePageId,
  type PageId,
  type PageSummary,
  type SessionId,
  type SnapshotScope,
  type UploadMode,
} from "../src/protocol.js";

const FAKE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

interface FakeSession {
  readonly name: string;
  readonly pages: Map<PageId, PageSummary>;
  nextPageNum: number;
  handedOff: boolean;
  closed: boolean;
}

export class FakeBrowserBackend implements BrowserBackend {
  readonly sessions = new Map<SessionId, FakeSession>();
  readonly events: string[] = [];
  readonly uploadedPaths: string[] = [];
  onAction?: (name: string) => Promise<void>;

  private requireSession(sessionId: SessionId): FakeSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new ProtocolError("SESSION_NOT_FOUND", `Fake session not found: ${sessionId}`);
    }
    return session;
  }

  private async record(name: string): Promise<void> {
    this.events.push(name);
    if (this.onAction) {
      await this.onAction(name);
    }
  }

  async createSession(input: { sessionId: SessionId; name: string }): Promise<{ initialPage: PageSummary }> {
    await this.record(`create:${input.sessionId}`);
    const p1 = parsePageId("p1");
    const initialPage: PageSummary = { pageId: p1, url: "about:blank", title: "New Tab" };
    this.sessions.set(input.sessionId, {
      name: input.name,
      pages: new Map([[p1, initialPage]]),
      nextPageNum: 2,
      handedOff: false,
      closed: false,
    });
    return { initialPage };
  }

  async openPage(input: {
    sessionId: SessionId;
    name: string;
    pageId?: PageId;
    url: string;
  }): Promise<PageSummary> {
    await this.record(`open:${input.sessionId}:${input.url}`);
    const session = this.requireSession(input.sessionId);
    const pageId = input.pageId ?? parsePageId(`p${session.nextPageNum++}`);
    const page: PageSummary = { pageId, url: input.url, title: `Title for ${input.url}` };
    session.pages.set(pageId, page);
    return page;
  }

  async snapshot(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    scope: SnapshotScope;
    root?: string;
  }): Promise<{ text: string; url?: string; title?: string }> {
    await this.record(`snapshot:${input.sessionId}:${input.pageId}:${input.scope}`);
    const session = this.requireSession(input.sessionId);
    const page = session.pages.get(input.pageId);
    if (!page) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
    const suffix = input.root ? ` root=${input.root}` : "";
    return {
      text: `[snapshot ${input.scope}${suffix}] ${page.url}`,
      url: page.url,
      ...(page.title !== undefined ? { title: page.title } : {}),
    };
  }

  async click(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    label?: string;
  }): Promise<{ url?: string }> {
    await this.record(`click:${input.sessionId}:${input.pageId}:${input.target}`);
    const session = this.requireSession(input.sessionId);
    const page = session.pages.get(input.pageId);
    if (!page) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
    return { url: page.url };
  }

  async type(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    text: string;
  }): Promise<void> {
    await this.record(`type:${input.sessionId}:${input.pageId}:${input.target}:${input.text}`);
    const session = this.requireSession(input.sessionId);
    if (!session.pages.has(input.pageId)) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
  }

  async press(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    key: string;
  }): Promise<void> {
    await this.record(`press:${input.sessionId}:${input.pageId}:${input.key}`);
    const session = this.requireSession(input.sessionId);
    if (!session.pages.has(input.pageId)) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
  }

  async scroll(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    deltaX: number;
    deltaY: number;
    label?: string;
  }): Promise<void> {
    await this.record(`scroll:${input.sessionId}:${input.pageId}:${input.deltaX},${input.deltaY}`);
    const session = this.requireSession(input.sessionId);
    if (!session.pages.has(input.pageId)) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
  }

  async screenshot(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    outputPath?: string;
    width?: number;
    top?: number;
  }): Promise<{
    data: string;
    mimeType: "image/png";
    sizeBytes: number;
    path?: string | undefined;
    pageHeight?: number | undefined;
  }> {
    await this.record(`screenshot:${input.sessionId}:${input.pageId}`);
    const session = this.requireSession(input.sessionId);
    if (!session.pages.has(input.pageId)) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
    return {
      data: FAKE_PNG_BASE64,
      mimeType: "image/png",
      sizeBytes: Buffer.from(FAKE_PNG_BASE64, "base64").byteLength,
      ...(input.outputPath !== undefined ? { path: input.outputPath } : {}),
      // Echoes the request, so tests see that both values arrive.
      ...(input.width !== undefined ? { pageHeight: input.width * 10 + (input.top ?? 0) } : {}),
    };
  }

  async upload(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    stagedFilePath: string;
    mode: UploadMode;
  }): Promise<void> {
    await this.record(`upload:${input.sessionId}:${input.pageId}:${input.mode}:${input.target}`);
    const session = this.requireSession(input.sessionId);
    if (!session.pages.has(input.pageId)) {
      throw new ProtocolError("PAGE_NOT_FOUND", `Page ${input.pageId} not found`);
    }
    this.uploadedPaths.push(input.stagedFilePath);
  }

  async handoffSession(input: { sessionId: SessionId; name: string }): Promise<void> {
    await this.record(`handoff:${input.sessionId}`);
    this.requireSession(input.sessionId).handedOff = true;
  }

  async resumeSession(input: { sessionId: SessionId; name: string }): Promise<{ pages: PageSummary[] }> {
    await this.record(`resume:${input.sessionId}`);
    const session = this.requireSession(input.sessionId);
    session.handedOff = false;
    return { pages: [...session.pages.values()] };
  }

  async closeSession(input: { sessionId: SessionId; name: string }): Promise<void> {
    await this.record(`close:${input.sessionId}`);
    this.requireSession(input.sessionId).closed = true;
  }
}
