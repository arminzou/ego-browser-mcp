import { createConnection, createServer, type Server, type Socket } from "node:net";
import {
  ProtocolError,
  RpcRequestEnvelopeSchema,
  createRequestId,
  isRequestId,
  parseRpcRequestEnvelope,
  parseRpcResponseEnvelope,
  parseRpcResult,
  type RequestId,
  type RpcMethod,
  type RpcRequest,
  type RpcRequestEnvelope,
  type RpcResponseEnvelope,
  type RpcResultMap,
} from "./protocol.js";

export type RpcRequestOf<M extends RpcMethod> = Extract<RpcRequest, { method: M }>;

export interface RpcTransport {
  request<M extends RpcMethod>(payload: RpcRequestOf<M>): Promise<RpcResultMap[M]>;
  close(): Promise<void>;
}

export type RpcRequestHandler = (envelope: RpcRequestEnvelope) => Promise<RpcResponseEnvelope>;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_LINE_BYTES = 10 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const UNKNOWN_REQUEST_ID: RequestId = (() => {
  const value = "unknown";
  if (!isRequestId(value)) {
    throw new Error("Invalid fallback request ID");
  }
  return value;
})();

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function assertLoopbackHost(host: string): string {
  const normalized = host.trim();
  if (!isLoopbackHost(normalized)) {
    throw new ProtocolError(
      "INVALID_REQUEST",
      `Refusing non-loopback host "${host}". Only 127.0.0.1, ::1, and localhost are allowed; use an SSH tunnel to reach another machine.`,
    );
  }
  return normalized;
}

function recoverRequestId(raw: unknown): RequestId {
  if (typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string") {
    if (isRequestId(raw.id)) {
      return raw.id;
    }
  }
  return UNKNOWN_REQUEST_ID;
}

function validateResponseForMethod<M extends RpcMethod>(
  method: M,
  expectedId: RequestId,
  envelope: RpcResponseEnvelope,
): RpcResultMap[M] {
  if (envelope.id !== expectedId) {
    throw new ProtocolError(
      "PROTOCOL_ERROR",
      `Correlation ID mismatch: expected ${expectedId}, received ${envelope.id}`,
    );
  }
  if (!envelope.ok) {
    throw new ProtocolError(envelope.error.code, envelope.error.message);
  }
  return parseRpcResult(method, envelope.result);
}

export class InMemoryRpcTransport implements RpcTransport {
  private readonly handler: RpcRequestHandler;
  private closed = false;

  constructor(handler: RpcRequestHandler) {
    this.handler = handler;
  }

  async request<M extends RpcMethod>(payload: RpcRequestOf<M>): Promise<RpcResultMap[M]> {
    if (this.closed) {
      throw new ProtocolError("TRANSPORT_ERROR", "Transport is closed");
    }
    const id = createRequestId();
    const requestEnvelope = parseRpcRequestEnvelope({
      kind: "request",
      id,
      payload,
    });
    const rawResponse = await this.handler(requestEnvelope);
    const responseEnvelope = parseRpcResponseEnvelope(rawResponse);
    return validateResponseForMethod(payload.method, id, responseEnvelope);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface PendingCall {
  readonly resolve: (envelope: RpcResponseEnvelope) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface LoopbackTcpClientOptions {
  readonly host?: string;
  readonly port: number;
  readonly timeoutMs?: number;
  readonly maxLineBytes?: number;
}

export class LoopbackTcpTransportClient implements RpcTransport {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly pending = new Map<RequestId, PendingCall>();
  private socket: Socket | null = null;
  private connecting: Promise<Socket> | null = null;
  private buffer = "";
  private closed = false;

  constructor(options: LoopbackTcpClientOptions) {
    this.host = assertLoopbackHost(options.host ?? "127.0.0.1");
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new ProtocolError("INVALID_REQUEST", `Invalid TCP port: ${options.port}`);
    }
    this.port = options.port;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.closed) {
      throw new ProtocolError("TRANSPORT_ERROR", "Transport client is closed");
    }
    if (this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connecting) {
      return this.connecting;
    }

    this.connecting = new Promise<Socket>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      socket.setEncoding("utf8");

      const onInitialError = (err: Error) => {
        socket.removeListener("connect", onConnect);
        this.connecting = null;
        reject(new ProtocolError("TRANSPORT_ERROR", `Failed to connect to worker at ${this.host}:${this.port}: ${err.message}`));
      };

      const onConnect = () => {
        socket.removeListener("error", onInitialError);
        this.socket = socket;
        this.connecting = null;
        this.attachSocketListeners(socket);
        resolve(socket);
      };

      socket.once("error", onInitialError);
      socket.once("connect", onConnect);
    });

    return this.connecting;
  }

  private attachSocketListeners(socket: Socket): void {
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer, "utf8") > this.maxLineBytes && !this.buffer.includes("\n")) {
        this.failAllPending(new ProtocolError("PROTOCOL_ERROR", "Response frame exceeded maximum line size"));
        socket.destroy();
        return;
      }
      let newlineIdx = this.buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx);
        this.buffer = this.buffer.slice(newlineIdx + 1);
        this.handleLine(line);
        newlineIdx = this.buffer.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      this.failAllPending(new ProtocolError("TRANSPORT_ERROR", `Worker connection error: ${err.message}`));
    });

    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
      }
      this.buffer = "";
      this.failAllPending(new ProtocolError("TRANSPORT_ERROR", "Worker connection closed"));
    });
  }

  private handleLine(line: string): void {
    if (line.trim().length === 0) {
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    let envelope: RpcResponseEnvelope;
    try {
      envelope = parseRpcResponseEnvelope(raw);
    } catch {
      return;
    }
    const call = this.pending.get(envelope.id);
    if (!call) {
      return;
    }
    this.pending.delete(envelope.id);
    clearTimeout(call.timer);
    call.resolve(envelope);
  }

  private failAllPending(error: ProtocolError): void {
    for (const [id, call] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.reject(error);
    }
  }

  async request<M extends RpcMethod>(payload: RpcRequestOf<M>): Promise<RpcResultMap[M]> {
    const id = createRequestId();
    const requestEnvelope = parseRpcRequestEnvelope({
      kind: "request",
      id,
      payload,
    });
    const socket = await this.ensureConnected();

    const responseEnvelope = await new Promise<RpcResponseEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProtocolError("TIMEOUT", `Timed out waiting for worker response (${payload.method})`));
      }, this.timeoutMs);
      timer.unref();

      this.pending.set(id, { resolve, reject, timer });

      socket.write(`${JSON.stringify(requestEnvelope)}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new ProtocolError("TRANSPORT_ERROR", `Failed to write RPC request: ${err.message}`));
        }
      });
    });

    return validateResponseForMethod(payload.method, id, responseEnvelope);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAllPending(new ProtocolError("TRANSPORT_ERROR", "Transport client closed"));
    const socket = this.socket;
    this.socket = null;
    if (!socket || socket.destroyed) {
      return;
    }
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.end();
    });
  }
}

export interface LoopbackTcpServerOptions {
  readonly host?: string;
  readonly port: number;
  readonly handler: RpcRequestHandler;
  readonly maxLineBytes?: number;
}

export class LoopbackTcpTransportServer {
  private readonly host: string;
  private readonly port: number;
  private readonly handler: RpcRequestHandler;
  private readonly maxLineBytes: number;
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;

  constructor(options: LoopbackTcpServerOptions) {
    this.host = assertLoopbackHost(options.host ?? "127.0.0.1");
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
      throw new ProtocolError("INVALID_REQUEST", `Invalid TCP port: ${options.port}`);
    }
    this.port = options.port;
    this.handler = options.handler;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  async listen(): Promise<{ host: string; port: number }> {
    if (this.server) {
      throw new ProtocolError("INVALID_STATE", "Transport server is already listening");
    }

    const server = createServer((socket) => this.handleSocket(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new ProtocolError("TRANSPORT_ERROR", "Unexpected server address format");
    }
    return { host: address.address, port: address.port };
  }

  private handleSocket(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > this.maxLineBytes && !buffer.includes("\n")) {
        const errorEnvelope: RpcResponseEnvelope = {
          kind: "response",
          id: UNKNOWN_REQUEST_ID,
          ok: false,
          error: { code: "PROTOCOL_ERROR", message: "Request frame exceeded maximum line size" },
        };
        socket.write(`${JSON.stringify(errorEnvelope)}\n`);
        socket.destroy();
        return;
      }

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        void this.handleLine(socket, line);
        newlineIdx = buffer.indexOf("\n");
      }
    });

    socket.on("close", () => {
      this.sockets.delete(socket);
    });

    socket.on("error", () => {
      this.sockets.delete(socket);
    });
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    if (line.trim().length === 0) {
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.writeEnvelope(socket, {
        kind: "response",
        id: UNKNOWN_REQUEST_ID,
        ok: false,
        error: { code: "INVALID_REQUEST", message: "Malformed JSON frame" },
      });
      return;
    }

    const parsed = RpcRequestEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      this.writeEnvelope(socket, {
        kind: "response",
        id: recoverRequestId(raw),
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: parsed.error.issues.map((i) => i.message).join("; ").slice(0, 2048),
        },
      });
      return;
    }

    try {
      const response = await this.handler(parsed.data);
      this.writeEnvelope(socket, response);
    } catch (err) {
      const rpcError =
        err instanceof ProtocolError
          ? err.toRpcError()
          : { code: "BACKEND_ERROR" as const, message: err instanceof Error ? err.message : String(err) };
      this.writeEnvelope(socket, {
        kind: "response",
        id: parsed.data.id,
        ok: false,
        error: rpcError,
      });
    }
  }

  private writeEnvelope(socket: Socket, envelope: RpcResponseEnvelope): void {
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(envelope)}\n`);
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}
