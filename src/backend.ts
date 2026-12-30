import { spawn } from "node:child_process";
import { z } from "zod";
import {
  MAX_SCREENSHOT_BYTES,
  PageSummarySchema,
  ProtocolError,
  type PageId,
  type PageSummary,
  type SessionId,
  type SnapshotScope,
  type UploadMode,
} from "./protocol.js";

export interface BrowserBackend {
  createSession(input: { sessionId: SessionId; name: string }): Promise<{
    initialPage: PageSummary;
  }>;
  openPage(input: {
    sessionId: SessionId;
    name: string;
    pageId?: PageId | undefined;
    url: string;
  }): Promise<PageSummary>;
  snapshot(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    scope: SnapshotScope;
    root?: string | undefined;
  }): Promise<{ text: string; url?: string | undefined; title?: string | undefined }>;
  click(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    label?: string | undefined;
  }): Promise<{ url?: string | undefined }>;
  type(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    text: string;
  }): Promise<void>;
  press(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    key: string;
  }): Promise<void>;
  scroll(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    deltaX: number;
    deltaY: number;
    label?: string | undefined;
  }): Promise<void>;
  screenshot(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    outputPath?: string | undefined;
    width?: number | undefined;
    top?: number | undefined;
  }): Promise<{
    data: string;
    mimeType: "image/png";
    sizeBytes: number;
    path?: string | undefined;
    pageHeight?: number | undefined;
  }>;
  upload(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    stagedFilePath: string;
    mode: UploadMode;
  }): Promise<void>;
  handoffSession(input: { sessionId: SessionId; name: string }): Promise<void>;
  resumeSession(input: { sessionId: SessionId; name: string }): Promise<{ pages: PageSummary[] }>;
  closeSession(input: { sessionId: SessionId; name: string }): Promise<void>;
}

export interface ScriptRunInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly script: string;
  readonly timeoutMs: number;
}

export interface ScriptRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type ScriptRunner = (input: ScriptRunInput) => Promise<ScriptRunResult>;

export interface EgoBrowserCliBackendOptions {
  readonly command?: string;
  readonly serverName?: string;
  readonly timeoutMs?: number;
  readonly runner?: ScriptRunner;
}

const RESULT_SENTINEL = "__EGO_MCP_RESULT__:";
const SERVER_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 30_000;

const CreateResultSchema = z.strictObject({
  initialPage: PageSummarySchema,
});

const SnapshotResultSchema = z.strictObject({
  text: z.string(),
  url: z.string().optional(),
  title: z.string().optional(),
});

const ClickResultSchema = z.strictObject({
  url: z.string().optional(),
});

const ScreenshotResultSchema = z.strictObject({
  data: z.string().min(1),
  mimeType: z.literal("image/png"),
  sizeBytes: z.number().int().positive().max(MAX_SCREENSHOT_BYTES),
  path: z.string().min(1).optional(),
  pageHeight: z.number().int().nonnegative().optional(),
});

const ResumeResultSchema = z.strictObject({
  pages: z.array(PageSummarySchema),
});

const OkResultSchema = z.strictObject({
  ok: z.literal(true),
});

export function defaultScriptRunner(input: ScriptRunInput): Promise<ScriptRunResult> {
  return new Promise<ScriptRunResult>((resolve, reject) => {
    const child = spawn(input.command, [...input.args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill();
      reject(new ProtocolError("TIMEOUT", `ego-browser command timed out after ${input.timeoutMs}ms`));
    }, input.timeoutMs);
    timer.unref();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(
        new ProtocolError(
          "BACKEND_ERROR",
          `Failed to spawn "${input.command}": ${err.message}. Ensure ego-browser is on PATH or set EGO_BROWSER_BIN.`,
        ),
      );
    });

    child.once("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? -1 });
    });

    child.stdin.end(input.script, "utf8");
  });
}

function extractSentinelJson(stdout: string, stderr = ""): unknown {
  for (const stream of [stdout, stderr]) {
    const lines = stream.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line !== undefined && line.startsWith(RESULT_SENTINEL)) {
        const payload = line.slice(RESULT_SENTINEL.length);
        try {
          return JSON.parse(payload);
        } catch {
          throw new ProtocolError("PROTOCOL_ERROR", "Malformed JSON returned by ego-browser backend");
        }
      }
    }
  }
  throw new ProtocolError("BACKEND_ERROR", "ego-browser script did not emit a structured result");
}

function wrapResultEmit(body: string): string {
  return [
    body,
    `console.log(${JSON.stringify(RESULT_SENTINEL)} + JSON.stringify(__result));`,
  ].join("\n");
}

export class EgoBrowserCliBackend implements BrowserBackend {
  private readonly command: string;
  private readonly serverName: string | undefined;
  private readonly timeoutMs: number;
  private readonly runner: ScriptRunner;

  constructor(options: EgoBrowserCliBackendOptions = {}) {
    this.command = options.command ?? (process.env["EGO_BROWSER_BIN"] || "ego-browser");
    if (options.serverName !== undefined) {
      if (!SERVER_NAME_RE.test(options.serverName)) {
        throw new ProtocolError(
          "INVALID_REQUEST",
          `Invalid ego-browser server name "${options.serverName}"`,
        );
      }
      this.serverName = options.serverName;
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.runner = options.runner ?? defaultScriptRunner;
  }

  private buildArgs(): string[] {
    const args: string[] = [];
    if (this.serverName !== undefined) {
      args.push(`--ego-server-name=${this.serverName}`);
    }
    args.push("nodejs");
    return args;
  }

  private async runScript<T>(script: string, schema: z.ZodType<T>): Promise<T> {
    const result = await this.runner({
      command: this.command,
      args: this.buildArgs(),
      script,
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new ProtocolError("BACKEND_ERROR", `ego-browser failed: ${detail}`);
    }
    const raw = extractSentinelJson(result.stdout, result.stderr);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new ProtocolError(
        "PROTOCOL_ERROR",
        `Unexpected ego-browser backend payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    return parsed.data;
  }

  async createSession(input: { sessionId: SessionId; name: string }): Promise<{ initialPage: PageSummary }> {
    const script = wrapResultEmit(`
const task = await createTaskSpace(${JSON.stringify(input.name)});
const tabs = await task.tabs();
const first = tabs[0];
const label = first?.label ?? "p1";
const url = first?.url ?? "about:blank";
const title = first?.title;
const __result = {
  initialPage: {
    pageId: label,
    url: url || "about:blank",
    ...(title ? { title } : {}),
  },
};
`);
    return this.runScript(script, CreateResultSchema);
  }

  async openPage(input: {
    sessionId: SessionId;
    name: string;
    pageId?: PageId | undefined;
    url: string;
  }): Promise<PageSummary> {
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const requested = ${JSON.stringify(input.pageId ?? null)};
const tabs = await task.tabs();
let page;
let label;
if (requested) {
  const existing = tabs.find((t) => t.label === requested);
  if (existing) {
    page = task.page(existing.label);
    label = existing.label;
  } else {
    page = await task.newPage();
    label = (await task.tabs()).find((t) => t.active)?.label ?? requested;
  }
} else {
  const blank = tabs.find(
    (t) => (t.url === "about:blank" || t.url === "chrome://newtab/") && t.label,
  );
  if (blank && blank.label) {
    page = task.page(blank.label);
    label = blank.label;
  } else {
    page = await task.newPage();
    label = page.label;
  }
}
await page.goto(${JSON.stringify(input.url)});
const refreshed = (await task.tabs()).find((t) => t.label === label);
const __result = {
  pageId: label,
  url: refreshed?.url || ${JSON.stringify(input.url)},
  ...(refreshed?.title ? { title: refreshed.title } : {}),
};
`);
    return this.runScript(script, PageSummarySchema);
  }

  async snapshot(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    scope: SnapshotScope;
    root?: string | undefined;
  }): Promise<{ text: string; url?: string | undefined; title?: string | undefined }> {
    const snapshotOpts =
      input.scope === "subtree" && input.root !== undefined
        ? { scope: "subtree", root: input.root }
        : input.scope === "full_page"
          ? { scope: "full_page" }
          : {};
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
const text = String(await page.snapshot(${JSON.stringify(snapshotOpts)}));
const tab = (await task.tabs()).find((t) => t.label === ${JSON.stringify(input.pageId)});
const __result = {
  text,
  ...(tab?.url ? { url: tab.url } : {}),
  ...(tab?.title ? { title: tab.title } : {}),
};
`);
    return this.runScript(script, SnapshotResultSchema);
  }

  async click(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    label?: string | undefined;
  }): Promise<{ url?: string | undefined }> {
    const clickOpts = input.label !== undefined ? { label: input.label } : undefined;
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
await page.click(${JSON.stringify(input.target)}${clickOpts ? `, ${JSON.stringify(clickOpts)}` : ""});
const tab = (await task.tabs()).find((t) => t.label === ${JSON.stringify(input.pageId)});
const __result = {
  ...(tab?.url ? { url: tab.url } : {}),
};
`);
    return this.runScript(script, ClickResultSchema);
  }

  async type(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    text: string;
  }): Promise<void> {
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
await page.fill(${JSON.stringify(input.target)}, ${JSON.stringify(input.text)});
const __result = { ok: true };
`);
    await this.runScript(script, OkResultSchema);
  }

  async press(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    key: string;
  }): Promise<void> {
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
await page.keyboard.press(${JSON.stringify(input.key)});
const __result = { ok: true };
`);
    await this.runScript(script, OkResultSchema);
  }

  async scroll(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    deltaX: number;
    deltaY: number;
    label?: string | undefined;
  }): Promise<void> {
    const wheelOpts = input.label !== undefined ? { label: input.label } : undefined;
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
await page.mouse.wheel(${JSON.stringify(input.deltaX)}, ${JSON.stringify(input.deltaY)}${wheelOpts ? `, ${JSON.stringify(wheelOpts)}` : ""});
const __result = { ok: true };
`);
    await this.runScript(script, OkResultSchema);
  }

  async screenshot(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    outputPath?: string | undefined;
    width?: number | undefined;
    top?: number | undefined;
  }): Promise<{
    data: string;
    mimeType: "image/png";
    sizeBytes: number;
    path?: string | undefined;
    pageHeight?: number | undefined;
  }> {
    if (input.width !== undefined) {
      return this.screenshotAtWidth({ ...input, width: input.width });
    }
    const keepFile = input.outputPath !== undefined;
    const shotOpts =
      input.outputPath !== undefined ? { path: input.outputPath.replaceAll("\\", "/") } : {};
    const script = wrapResultEmit(`
const { readFile, unlink } = await import("node:fs/promises");
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
const savedPath = String(await page.screenshot(${JSON.stringify(shotOpts)}));
const keepFile = ${JSON.stringify(keepFile)};
let bytes;
try {
  bytes = await readFile(savedPath);
} finally {
  if (!keepFile) {
    await unlink(savedPath).catch(() => {});
  }
}
if (bytes.byteLength > ${MAX_SCREENSHOT_BYTES}) {
  throw new Error("Screenshot exceeded ${MAX_SCREENSHOT_BYTES} bytes (" + bytes.byteLength + " bytes)");
}
const __result = {
  data: bytes.toString("base64"),
  mimeType: "image/png",
  sizeBytes: bytes.byteLength,
  ...(keepFile ? { path: savedPath } : {}),
};
`);
    return this.runScript(script, ScreenshotResultSchema);
  }

  /** Lays the page out at another width for one picture, then gives it its own size and place back. */
  private screenshotAtWidth(input: {
    name: string;
    pageId: PageId;
    outputPath?: string | undefined;
    width: number;
    top?: number | undefined;
  }): Promise<z.infer<typeof ScreenshotResultSchema>> {
    const phone = input.width < 700;
    const metrics = {
      width: input.width,
      height: 900,
      deviceScaleFactor: phone ? 2 : 1,
      mobile: phone,
    };
    const script = wrapResultEmit(`
const { writeFile } = await import("node:fs/promises");
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
const outputPath = ${JSON.stringify(input.outputPath?.replaceAll("\\", "/") ?? null)};
const placeBefore = await page.evaluate(() => scrollY);
let bytes;
let pageHeight;
try {
  await page.cdp("Emulation.setDeviceMetricsOverride", ${JSON.stringify(metrics)});
  pageHeight = await page.evaluate(async (top) => {
    const pause = (ms) => new Promise((done) => setTimeout(done, ms));
    await pause(150);
    scrollTo({ top, behavior: "instant" });
    // Pictures that load only when they come into view get up to three seconds.
    for (let waited = 0; waited < 3000; waited += 150) {
      await pause(150);
      const loading = [...document.images].some((image) => {
        const box = image.getBoundingClientRect();
        return !image.complete && box.bottom > 0 && box.top < innerHeight;
      });
      if (!loading) break;
    }
    return document.documentElement.scrollHeight;
  }, ${JSON.stringify(input.top ?? 0)});
  // page.screenshot() would shrink a phone's sharper picture to half its size.
  const { data } = await page.cdp("Page.captureScreenshot", { format: "png" });
  bytes = Buffer.from(data, "base64");
} finally {
  await page.cdp("Emulation.clearDeviceMetricsOverride");
  await page.evaluate((top) => scrollTo({ top, behavior: "instant" }), placeBefore);
}
if (bytes.byteLength > ${MAX_SCREENSHOT_BYTES}) {
  throw new Error("Screenshot exceeded ${MAX_SCREENSHOT_BYTES} bytes (" + bytes.byteLength + " bytes)");
}
if (outputPath !== null) await writeFile(outputPath, bytes);
const __result = {
  data: bytes.toString("base64"),
  mimeType: "image/png",
  sizeBytes: bytes.byteLength,
  pageHeight,
  ...(outputPath !== null ? { path: outputPath } : {}),
};
`);
    return this.runScript(script, ScreenshotResultSchema);
  }

  async upload(input: {
    sessionId: SessionId;
    name: string;
    pageId: PageId;
    target: string;
    stagedFilePath: string;
    mode: UploadMode;
  }): Promise<void> {
    const normalizedPath = input.stagedFilePath.replaceAll("\\", "/");
    const uploadStep =
      input.mode === "chooser"
        ? [
            "const chooserPromise = page.waitForFileChooser({ timeout: 10000 });",
            `await page.click(${JSON.stringify(input.target)});`,
            "const chooser = await chooserPromise;",
            `await chooser.setFiles(${JSON.stringify(normalizedPath)});`,
          ].join("\n")
        : `await page.setInputFiles(${JSON.stringify(input.target)}, [${JSON.stringify(normalizedPath)}]);`;
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
const page = task.page(${JSON.stringify(input.pageId)});
${uploadStep}
const __result = { ok: true };
`);
    await this.runScript(script, OkResultSchema);
  }

  async handoffSession(input: { sessionId: SessionId; name: string }): Promise<void> {
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
await task.handOff();
const __result = { ok: true };
`);
    await this.runScript(script, OkResultSchema);
  }

  async resumeSession(input: { sessionId: SessionId; name: string }): Promise<{ pages: PageSummary[] }> {
    const script = wrapResultEmit(`
const task = await takeOverTaskSpace(${JSON.stringify(input.name)});
const tabs = await task.tabs();
const __result = {
  pages: tabs
    .filter((t) => typeof t.label === "string" && t.label.length > 0)
    .map((t) => ({
      pageId: t.label,
      url: t.url || "about:blank",
      ...(t.title ? { title: t.title } : {}),
    })),
};
`);
    return this.runScript(script, ResumeResultSchema);
  }

  async closeSession(input: { sessionId: SessionId; name: string }): Promise<void> {
    const script = wrapResultEmit(`
const task = await useTaskSpace(${JSON.stringify(input.name)});
await task.finish({ keep: [] });
const __result = { ok: true };
`);
    await this.runScript(script, OkResultSchema);
  }
}
