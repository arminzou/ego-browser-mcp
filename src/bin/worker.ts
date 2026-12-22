#!/usr/bin/env node
import { parseArgs } from "node:util";
import { EgoBrowserCliBackend } from "../backend.js";
import { LoopbackTcpTransportServer } from "../transport.js";
import { DesktopWorker } from "../worker.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 47831;
const DEFAULT_TIMEOUT_MS = 30_000;

function parsePort(raw: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return num;
}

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
      "ego-server-name": { type: "string" },
      "timeout-ms": { type: "string" },
    },
    strict: true,
  });

  const host = values.host ?? process.env["EGO_WORKER_HOST"] ?? DEFAULT_HOST;
  const port = parsePort(values.port ?? process.env["EGO_WORKER_PORT"] ?? String(DEFAULT_PORT));
  const serverName = values["ego-server-name"] ?? process.env["EGO_SERVER_NAME"];
  const timeoutMs = parsePositiveInt(
    values["timeout-ms"] ?? process.env["EGO_MCP_TIMEOUT_MS"] ?? String(DEFAULT_TIMEOUT_MS),
    "timeout-ms",
  );

  const backend = new EgoBrowserCliBackend({
    timeoutMs,
    ...(serverName !== undefined ? { serverName } : {}),
  });
  const worker = new DesktopWorker({ backend });
  const server = new LoopbackTcpTransportServer({
    host,
    port,
    handler: (envelope) => worker.handleEnvelope(envelope),
  });

  const address = await server.listen();
  process.stderr.write(
    `${JSON.stringify({ event: "worker_listening", host: address.host, port: address.port })}\n`,
  );

  const shutdown = async () => {
    await server.close().catch(() => {});
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
}

main().catch((err) => {
  process.stderr.write(
    `${JSON.stringify({ event: "worker_error", message: err instanceof Error ? err.message : String(err) })}\n`,
  );
  process.exit(1);
});
