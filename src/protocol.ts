import { randomUUID } from "node:crypto";
import { z } from "zod";

const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PAGE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export type SessionId = string & { readonly __brand: "SessionId" };
export type PageId = string & { readonly __brand: "PageId" };
export type RequestId = string & { readonly __brand: "RequestId" };

export function isSessionId(value: string): value is SessionId {
  return SESSION_ID_RE.test(value);
}

export function isPageId(value: string): value is PageId {
  return PAGE_ID_RE.test(value);
}

export function isRequestId(value: string): value is RequestId {
  return REQUEST_ID_RE.test(value);
}

export const SessionIdSchema = z.string().refine(isSessionId, {
  message: "Invalid SessionId (expected 1-64 chars: alphanumeric start, then alphanumeric, ., _, -)",
});

export const PageIdSchema = z.string().refine(isPageId, {
  message: "Invalid PageId (expected 1-32 chars: alphanumeric start, then alphanumeric, ., _, -)",
});

export const RequestIdSchema = z.string().refine(isRequestId, {
  message: "Invalid RequestId (expected 1-128 chars: alphanumeric start, then alphanumeric, ., _, :, -)",
});

export function createSessionId(): SessionId {
  const candidate = `s-${randomUUID()}`;
  if (!isSessionId(candidate)) {
    throw new Error(`Generated invalid SessionId: ${candidate}`);
  }
  return candidate;
}

export function createRequestId(): RequestId {
  const candidate = `r-${randomUUID()}`;
  if (!isRequestId(candidate)) {
    throw new Error(`Generated invalid RequestId: ${candidate}`);
  }
  return candidate;
}

export function parseSessionId(raw: unknown): SessionId {
  return SessionIdSchema.parse(raw);
}

export function parsePageId(raw: unknown): PageId {
  return PageIdSchema.parse(raw);
}

export function parseRequestId(raw: unknown): RequestId {
  return RequestIdSchema.parse(raw);
}

export const HttpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must be a valid http:// or https:// URL" },
  );

export const SnapshotScopeSchema = z.enum(["viewport", "full_page", "subtree"]);
export type SnapshotScope = z.infer<typeof SnapshotScopeSchema>;

export const PageSummarySchema = z.strictObject({
  pageId: PageIdSchema,
  url: z.string().min(1).max(2048),
  title: z.string().max(512).optional(),
});
export type PageSummary = z.infer<typeof PageSummarySchema>;

const IsoTimestampSchema = z.string().datetime();
const SessionNameSchema = z.string().trim().min(1).max(120);

export const ActiveSessionStateSchema = z.strictObject({
  kind: z.literal("active"),
  sessionId: SessionIdSchema,
  name: SessionNameSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  activePageId: PageIdSchema.optional(),
  pages: z.array(PageSummarySchema),
});

export const HandoffSessionStateSchema = z.strictObject({
  kind: z.literal("handoff"),
  sessionId: SessionIdSchema,
  name: SessionNameSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  handedOffAt: IsoTimestampSchema,
  reason: z.string().trim().min(1).max(240).optional(),
  activePageId: PageIdSchema.optional(),
  pages: z.array(PageSummarySchema),
});

export const ClosedSessionStateSchema = z.strictObject({
  kind: z.literal("closed"),
  sessionId: SessionIdSchema,
  name: SessionNameSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  closedAt: IsoTimestampSchema,
});

export const SessionStateSchema = z.discriminatedUnion("kind", [
  ActiveSessionStateSchema,
  HandoffSessionStateSchema,
  ClosedSessionStateSchema,
]);
export type ActiveSessionState = z.infer<typeof ActiveSessionStateSchema>;
export type HandoffSessionState = z.infer<typeof HandoffSessionStateSchema>;
export type ClosedSessionState = z.infer<typeof ClosedSessionStateSchema>;
export type SessionState = z.infer<typeof SessionStateSchema>;

export const RpcErrorCodeSchema = z.enum([
  "INVALID_REQUEST",
  "SESSION_NOT_FOUND",
  "PAGE_NOT_FOUND",
  "INVALID_STATE",
  "BACKEND_ERROR",
  "TRANSPORT_ERROR",
  "TIMEOUT",
  "PROTOCOL_ERROR",
]);
export type RpcErrorCode = z.infer<typeof RpcErrorCodeSchema>;

export const RpcErrorSchema = z.strictObject({
  code: RpcErrorCodeSchema,
  message: z.string().min(1).max(2048),
});
export type RpcError = z.infer<typeof RpcErrorSchema>;

export class ProtocolError extends Error {
  readonly code: RpcErrorCode;

  constructor(code: RpcErrorCode, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }

  toRpcError(): RpcError {
    return { code: this.code, message: this.message.slice(0, 2048) };
  }
}

export type SessionTransition =
  | { readonly kind: "handoff"; readonly now: string; readonly reason?: string }
  | { readonly kind: "resume"; readonly now: string; readonly pages: readonly PageSummary[] }
  | { readonly kind: "close"; readonly now: string };

export function transitionSession(state: SessionState, event: SessionTransition): SessionState {
  switch (event.kind) {
    case "handoff": {
      if (state.kind !== "active") {
        throw new ProtocolError(
          "INVALID_STATE",
          `Cannot hand off session ${state.sessionId} from state "${state.kind}"`,
        );
      }
      const next: HandoffSessionState = {
        kind: "handoff",
        sessionId: state.sessionId,
        name: state.name,
        createdAt: state.createdAt,
        updatedAt: event.now,
        handedOffAt: event.now,
        pages: [...state.pages],
        ...(state.activePageId !== undefined ? { activePageId: state.activePageId } : {}),
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      };
      return next;
    }
    case "resume": {
      if (state.kind !== "handoff") {
        throw new ProtocolError(
          "INVALID_STATE",
          `Cannot resume session ${state.sessionId} from state "${state.kind}"`,
        );
      }
      const nextActivePage =
        state.activePageId !== undefined && event.pages.some((p) => p.pageId === state.activePageId)
          ? state.activePageId
          : event.pages[0]?.pageId;
      const next: ActiveSessionState = {
        kind: "active",
        sessionId: state.sessionId,
        name: state.name,
        createdAt: state.createdAt,
        updatedAt: event.now,
        pages: [...event.pages],
        ...(nextActivePage !== undefined ? { activePageId: nextActivePage } : {}),
      };
      return next;
    }
    case "close": {
      if (state.kind === "closed") {
        return state;
      }
      const next: ClosedSessionState = {
        kind: "closed",
        sessionId: state.sessionId,
        name: state.name,
        createdAt: state.createdAt,
        updatedAt: event.now,
        closedAt: event.now,
      };
      return next;
    }
    default: {
      const _exhaustive: never = event;
      throw new ProtocolError("PROTOCOL_ERROR", `Unhandled transition: ${String(_exhaustive)}`);
    }
  }
}

export const SessionCreateParamsSchema = z.strictObject({
  name: SessionNameSchema.optional(),
});

export const SessionListParamsSchema = z.strictObject({
  includeClosed: z.boolean().optional(),
});

export const SessionHandoffParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  reason: z.string().trim().min(1).max(240).optional(),
});

export const SessionResumeParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
});

export const SessionCloseParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
});

export const PageOpenParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  url: HttpUrlSchema,
  pageId: PageIdSchema.optional(),
});

export const PageSnapshotParamsBaseSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  scope: SnapshotScopeSchema.optional(),
  root: z.string().trim().min(1).max(200).optional(),
});

export const PageSnapshotParamsSchema = PageSnapshotParamsBaseSchema.superRefine((value, ctx) => {
  if (value.scope === "subtree" && value.root === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["root"],
      message: "root ref is required when scope is 'subtree'",
    });
  }
});

export const PageClickParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  target: z.string().trim().min(1).max(500),
  label: z.string().trim().min(1).max(120).optional(),
});

export const PageTypeParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  target: z.string().trim().min(1).max(500),
  text: z.string().max(10_000),
});

export const PagePressParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  key: z.string().trim().min(1).max(64),
});

export const PageScrollParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  deltaX: z.number().finite().min(-50_000).max(50_000).optional(),
  deltaY: z.number().finite().min(-50_000).max(50_000),
  label: z.string().trim().min(1).max(120).optional(),
});

export const PageScreenshotParamsSchema = z
  .strictObject({
    sessionId: SessionIdSchema,
    pageId: PageIdSchema,
    outputPath: z.string().trim().min(1).max(1024).optional(),
    width: z
      .number()
      .int()
      .min(320)
      .max(1920)
      .optional()
      .describe("Lay the page out at this width in CSS pixels for this picture only. 390 is a phone."),
    top: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .optional()
      .describe("With width: where the picture starts, in CSS pixels from the top of the page. Default 0."),
  })
  .superRefine((value, ctx) => {
    if (value.top !== undefined && value.width === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["top"],
        message: "top needs width; without width, use page_scroll",
      });
    }
  });

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const UPLOAD_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,127}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export const UploadFileNameSchema = z
  .string()
  .refine(
    (value) =>
      UPLOAD_FILENAME_RE.test(value) &&
      !value.includes("..") &&
      !WINDOWS_RESERVED_NAME_RE.test(value),
    {
      message: "Invalid fileName (expected safe basename, 1-128 chars, no path separators or '..')",
    },
  );

export const UploadModeSchema = z.enum(["input", "chooser"]);
export type UploadMode = z.infer<typeof UploadModeSchema>;

export const PageUploadParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  target: z.string().trim().min(1).max(512),
  fileName: UploadFileNameSchema,
  data: z.string().min(1).max(Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4),
  mode: UploadModeSchema.optional(),
});

export const PageUploadToolParamsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  target: z.string().trim().min(1).max(512),
  filePath: z.string().trim().min(1).max(1024),
  mode: UploadModeSchema.optional(),
});

export const RpcRequestSchema = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("session.create"), params: SessionCreateParamsSchema }),
  z.strictObject({ method: z.literal("session.list"), params: SessionListParamsSchema }),
  z.strictObject({ method: z.literal("session.handoff"), params: SessionHandoffParamsSchema }),
  z.strictObject({ method: z.literal("session.resume"), params: SessionResumeParamsSchema }),
  z.strictObject({ method: z.literal("session.close"), params: SessionCloseParamsSchema }),
  z.strictObject({ method: z.literal("page.open"), params: PageOpenParamsSchema }),
  z.strictObject({ method: z.literal("page.snapshot"), params: PageSnapshotParamsSchema }),
  z.strictObject({ method: z.literal("page.click"), params: PageClickParamsSchema }),
  z.strictObject({ method: z.literal("page.type"), params: PageTypeParamsSchema }),
  z.strictObject({ method: z.literal("page.press"), params: PagePressParamsSchema }),
  z.strictObject({ method: z.literal("page.scroll"), params: PageScrollParamsSchema }),
  z.strictObject({ method: z.literal("page.screenshot"), params: PageScreenshotParamsSchema }),
  z.strictObject({ method: z.literal("page.upload"), params: PageUploadParamsSchema }),
]);
export type RpcRequest = z.infer<typeof RpcRequestSchema>;
export type RpcMethod = RpcRequest["method"];

export const SessionResultSchema = z.strictObject({
  session: SessionStateSchema,
});

export const SessionListResultSchema = z.strictObject({
  sessions: z.array(SessionStateSchema),
});

export const PageOpenResultSchema = z.strictObject({
  sessionId: SessionIdSchema,
  page: PageSummarySchema,
});

export const PageSnapshotResultSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  scope: SnapshotScopeSchema,
  text: z.string(),
  url: z.string().optional(),
  title: z.string().optional(),
});

export const PageClickResultSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  target: z.string(),
  url: z.string().optional(),
});

export const PageActionOkResultSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  ok: z.literal(true),
});

export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

export const PageUploadResultSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  fileName: UploadFileNameSchema,
  sizeBytes: z.number().int().positive().max(MAX_UPLOAD_BYTES),
  mode: UploadModeSchema,
});

export const PageScreenshotResultSchema = z.strictObject({
  sessionId: SessionIdSchema,
  pageId: PageIdSchema,
  data: z.string().min(1),
  mimeType: z.literal("image/png"),
  sizeBytes: z.number().int().positive().max(MAX_SCREENSHOT_BYTES),
  path: z.string().min(1).optional(),
  pageHeight: z.number().int().nonnegative().optional(),
});

export const RpcResultSchemas = {
  "session.create": SessionResultSchema,
  "session.list": SessionListResultSchema,
  "session.handoff": SessionResultSchema,
  "session.resume": SessionResultSchema,
  "session.close": SessionResultSchema,
  "page.open": PageOpenResultSchema,
  "page.snapshot": PageSnapshotResultSchema,
  "page.click": PageClickResultSchema,
  "page.type": PageActionOkResultSchema,
  "page.press": PageActionOkResultSchema,
  "page.scroll": PageActionOkResultSchema,
  "page.screenshot": PageScreenshotResultSchema,
  "page.upload": PageUploadResultSchema,
} as const;

export type RpcResultMap = {
  [M in keyof typeof RpcResultSchemas]: z.infer<(typeof RpcResultSchemas)[M]>;
};
export type RpcResult = RpcResultMap[RpcMethod];

export const RpcRequestEnvelopeSchema = z.strictObject({
  kind: z.literal("request"),
  id: RequestIdSchema,
  payload: RpcRequestSchema,
});
export type RpcRequestEnvelope = z.infer<typeof RpcRequestEnvelopeSchema>;

export const RpcSuccessEnvelopeSchema = z.strictObject({
  kind: z.literal("response"),
  id: RequestIdSchema,
  ok: z.literal(true),
  result: z.unknown(),
});

export const RpcFailureEnvelopeSchema = z.strictObject({
  kind: z.literal("response"),
  id: RequestIdSchema,
  ok: z.literal(false),
  error: RpcErrorSchema,
});

export const RpcResponseEnvelopeSchema = z.discriminatedUnion("ok", [
  RpcSuccessEnvelopeSchema,
  RpcFailureEnvelopeSchema,
]);
export type RpcResponseEnvelope = z.infer<typeof RpcResponseEnvelopeSchema>;

export function parseRpcRequestEnvelope(raw: unknown): RpcRequestEnvelope {
  const parsed = RpcRequestEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError("INVALID_REQUEST", parsed.error.issues.map((i) => i.message).join("; "));
  }
  return parsed.data;
}

export function parseRpcResponseEnvelope(raw: unknown): RpcResponseEnvelope {
  const parsed = RpcResponseEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError("PROTOCOL_ERROR", parsed.error.issues.map((i) => i.message).join("; "));
  }
  return parsed.data;
}

export function parseRpcResult<M extends RpcMethod>(method: M, raw: unknown): RpcResultMap[M] {
  const schema = RpcResultSchemas[method];
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError(
      "PROTOCOL_ERROR",
      `Invalid result for ${method}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return parsed.data as RpcResultMap[M];
}
