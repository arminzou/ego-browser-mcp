import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  MAX_UPLOAD_BYTES,
  PageClickParamsSchema,
  PageOpenParamsSchema,
  PagePressParamsSchema,
  PageScreenshotParamsSchema,
  PageScrollParamsSchema,
  PageSnapshotParamsSchema,
  PageTypeParamsSchema,
  PageUploadToolParamsSchema,
  ProtocolError,
  SessionCloseParamsSchema,
  SessionCreateParamsSchema,
  SessionHandoffParamsSchema,
  SessionListParamsSchema,
  SessionResumeParamsSchema,
  UploadFileNameSchema,
  type RpcMethod,
  type RpcResultMap,
} from "./protocol.js";
import type { RpcRequestOf, RpcTransport } from "./transport.js";
import { VERSION } from "./version.js";

export interface CreateMcpServerOptions {
  readonly transport: RpcTransport;
  /** Directories page_upload may read from. Uploads are disabled when empty. */
  readonly uploadDirs?: readonly string[];
  readonly name?: string;
  readonly version?: string;
}

function toSuccessResult<M extends RpcMethod>(data: RpcResultMap[M]): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function toErrorResult(err: unknown): CallToolResult {
  const error =
    err instanceof ProtocolError
      ? err.toRpcError()
      : { code: "BACKEND_ERROR" as const, message: err instanceof Error ? err.message : String(err) };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }],
  };
}

async function forward<M extends RpcMethod>(
  transport: RpcTransport,
  payload: RpcRequestOf<M>,
): Promise<CallToolResult> {
  try {
    const result = await transport.request(payload);
    return toSuccessResult(result);
  } catch (err) {
    return toErrorResult(err);
  }
}

async function resolveUploadPath(filePath: string, uploadDirs: readonly string[]): Promise<string> {
  if (uploadDirs.length === 0) {
    throw new ProtocolError("INVALID_REQUEST", "page_upload is disabled: start the MCP server with --upload-dir");
  }
  const realFile = await realpath(filePath);
  for (const dir of uploadDirs) {
    const root = await realpath(dir).catch(() => undefined);
    if (root === undefined) {
      continue;
    }
    const rel = relative(root, realFile);
    // A leading dot covers both ".." escapes and hidden entries such as .env and .git.
    if (rel !== "" && !isAbsolute(rel) && !rel.split(sep).some((part) => part.startsWith("."))) {
      return realFile;
    }
  }
  throw new ProtocolError(
    "INVALID_REQUEST",
    `Upload path must be a non-hidden file inside: ${uploadDirs.join(", ")}`,
  );
}

export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const { transport, uploadDirs = [] } = options;
  const server = new McpServer({
    name: options.name ?? "ego-browser-mcp",
    version: options.version ?? VERSION,
  });

  server.registerTool(
    "session_create",
    {
      title: "Create browser session",
      description: "Create a new ego-browser task space session owned by the desktop worker.",
      inputSchema: SessionCreateParamsSchema,
    },
    async (args) => {
      const parsed = SessionCreateParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "session.create", params: parsed.data });
    },
  );

  server.registerTool(
    "session_list",
    {
      title: "List browser sessions",
      description: "List sessions tracked by the desktop worker (active and handoff by default).",
      inputSchema: SessionListParamsSchema,
    },
    async (args) => {
      const parsed = SessionListParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "session.list", params: parsed.data });
    },
  );

  server.registerTool(
    "session_handoff",
    {
      title: "Hand off browser session",
      description:
        "Pause agent control and hand the session to the human user (e.g. login, MFA, CAPTCHA). Live desktop takeover is not yet end-to-end verified.",
      inputSchema: SessionHandoffParamsSchema,
    },
    async (args) => {
      const parsed = SessionHandoffParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "session.handoff", params: parsed.data });
    },
  );

  server.registerTool(
    "session_resume",
    {
      title: "Resume browser session",
      description:
        "Take back control of a handed-off session and refresh its open page list. Live desktop takeover is not yet end-to-end verified.",
      inputSchema: SessionResumeParamsSchema,
    },
    async (args) => {
      const parsed = SessionResumeParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "session.resume", params: parsed.data });
    },
  );

  server.registerTool(
    "session_close",
    {
      title: "Close browser session",
      description: "Finish and close a browser session on the desktop worker. Idempotent on already-closed sessions.",
      inputSchema: SessionCloseParamsSchema,
    },
    async (args) => {
      const parsed = SessionCloseParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "session.close", params: parsed.data });
    },
  );

  server.registerTool(
    "page_open",
    {
      title: "Open URL in page",
      description: "Navigate an existing page or open a new page to an http/https URL within a session.",
      inputSchema: PageOpenParamsSchema,
    },
    async (args) => {
      const parsed = PageOpenParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "page.open", params: parsed.data });
    },
  );

  server.registerTool(
    "page_snapshot",
    {
      title: "Snapshot page",
      description: "Capture an accessibility/text snapshot of a page (viewport, full_page, or subtree with root ref).",
      inputSchema: PageSnapshotParamsSchema,
    },
    async (args) => {
      const parsed = PageSnapshotParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "page.snapshot", params: parsed.data });
    },
  );

  server.registerTool(
    "page_click",
    {
      title: "Click element",
      description: "Click a single matching ref or selector on a page.",
      inputSchema: PageClickParamsSchema,
    },
    async (args) => {
      const parsed = PageClickParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "page.click", params: parsed.data });
    },
  );

  server.registerTool(
    "page_type",
    {
      title: "Type into element",
      description: "Fill an input element matching a ref or selector with text.",
      inputSchema: PageTypeParamsSchema,
    },
    async (args) => {
      const parsed = PageTypeParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "page.type", params: parsed.data });
    },
  );

  server.registerTool(
    "page_press",
    {
      title: "Press key",
      description: "Press a keyboard key or shortcut combination on the active page.",
      inputSchema: PagePressParamsSchema,
    },
    async (args) => {
      const parsed = PagePressParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "page.press", params: parsed.data });
    },
  );

  server.registerTool(
    "page_scroll",
    {
      title: "Scroll page",
      description: "Scroll the page by mouse wheel deltas (CSS pixels).",
      inputSchema: PageScrollParamsSchema,
    },
    async (args) => {
      const parsed = PageScrollParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      return forward(transport, { method: "page.scroll", params: parsed.data });
    },
  );

  server.registerTool(
    "page_screenshot",
    {
      title: "Screenshot page",
      description:
        "Capture a PNG screenshot of a page and return it as an MCP image block. To see another layout, such as a phone's, pass width: the picture is 900 CSS pixels high and starts at top, the result reports pageHeight, and the page goes back to its own size.",
      inputSchema: PageScreenshotParamsSchema,
    },
    async (args) => {
      const parsed = PageScreenshotParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      try {
        const result = await transport.request({ method: "page.screenshot", params: parsed.data });
        const metadata = {
          sessionId: result.sessionId,
          pageId: result.pageId,
          mimeType: result.mimeType,
          sizeBytes: result.sizeBytes,
          ...(result.path !== undefined ? { path: result.path } : {}),
          ...(result.pageHeight !== undefined ? { pageHeight: result.pageHeight } : {}),
        };
        return {
          content: [
            { type: "image", data: result.data, mimeType: result.mimeType },
            { type: "text", text: JSON.stringify(metadata, null, 2) },
          ],
          structuredContent: metadata,
        };
      } catch (err) {
        return toErrorResult(err);
      }
    },
  );

  server.registerTool(
    "page_upload",
    {
      title: "Upload file to page",
      description:
        "Read a file from an allowed upload directory on the agent host (max 5 MiB), transfer it to the desktop worker's session temp directory, and attach it to a file input (mode='input') or file chooser button (mode='chooser').",
      inputSchema: PageUploadToolParamsSchema,
    },
    async (args) => {
      const parsed = PageUploadToolParamsSchema.safeParse(args);
      if (!parsed.success) {
        return toErrorResult(new ProtocolError("INVALID_REQUEST", parsed.error.message));
      }
      const { sessionId, pageId, target, filePath, mode } = parsed.data;
      try {
        const realFile = await resolveUploadPath(filePath, uploadDirs);
        const info = await stat(realFile);
        if (!info.isFile()) {
          return toErrorResult(new ProtocolError("INVALID_REQUEST", `Not a regular file: ${filePath}`));
        }
        if (info.size === 0 || info.size > MAX_UPLOAD_BYTES) {
          return toErrorResult(
            new ProtocolError(
              "INVALID_REQUEST",
              `Upload file size must be between 1 and ${MAX_UPLOAD_BYTES} bytes (got ${info.size})`,
            ),
          );
        }
        const rawName = basename(filePath);
        const parsedName = UploadFileNameSchema.safeParse(rawName);
        if (!parsedName.success) {
          return toErrorResult(
            new ProtocolError("INVALID_REQUEST", `Unsafe upload filename "${rawName}"`),
          );
        }
        const bytes = await readFile(realFile);
        return forward(transport, {
          method: "page.upload",
          params: {
            sessionId,
            pageId,
            target,
            fileName: parsedName.data,
            data: bytes.toString("base64"),
            ...(mode !== undefined ? { mode } : {}),
          },
        });
      } catch (err) {
        if (err instanceof ProtocolError) {
          return toErrorResult(err);
        }
        return toErrorResult(
          new ProtocolError(
            "INVALID_REQUEST",
            `Cannot read upload file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    },
  );

  return server;
}
