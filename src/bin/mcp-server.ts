#!/usr/bin/env node
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../mcp-server.js";
import { LoopbackTcpTransportClient } from "../transport.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 47831;
const DEFAULT_TIMEOUT_MS = 30_000;

function parsePositiveInt(raw: string, label: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  return num;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      host: { type: "string" },
      port: { type: "string" },
      "timeout-ms": { type: "string" },
      "upload-dir": { type: "string", multiple: true },
    },
    strict: true,
  });

  const host = values.host ?? process.env["EGO_MCP_WORKER_HOST"] ?? DEFAULT_HOST;
  const port = parsePositiveInt(
    values.port ?? process.env["EGO_MCP_WORKER_PORT"] ?? String(DEFAULT_PORT),
    "port",
  );
  const timeoutMs = parsePositiveInt(
    values["timeout-ms"] ?? process.env["EGO_MCP_TIMEOUT_MS"] ?? String(DEFAULT_TIMEOUT_MS),
    "timeout-ms",
  );

  const uploadDirs = values["upload-dir"] ?? [];
  for (const dir of uploadDirs) {
    if (!isAbsolute(dir)) {
      throw new Error(`--upload-dir must be an absolute path: ${dir}`);
    }
  }

  const rpcTransport = new LoopbackTcpTransportClient({ host, port, timeoutMs });
  const server = createMcpServer({ transport: rpcTransport, uploadDirs });
  const stdio = new StdioServerTransport();

  const shutdown = async () => {
    await server.close().catch(() => {});
    await rpcTransport.close().catch(() => {});
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  await server.connect(stdio);
  process.stderr.write(
    `${JSON.stringify({ event: "mcp_server_ready", workerHost: host, workerPort: port })}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({ event: "mcp_server_error", message: err instanceof Error ? err.message : String(err) })}\n`,
  );
  process.exit(1);
});
