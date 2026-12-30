#!/usr/bin/env node
import { parseArgs } from "node:util";
import { EgoBrowserCliBackend } from "../backend.js";
import { LoopbackTcpTransportServer } from "../transport.js";
import { VERSION } from "../version.js";
import { DesktopWorker } from "../worker.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 47831;
const DEFAULT_TIMEOUT_MS = 30_000;

const HELP = `Usage: ego-browser-worker [options]

Runs on the desktop that has ego lite and controls it with the ego-browser command.
Accepts connections from this machine only.

Options:
  --host <address>          Address to listen on, loopback only (default ${DEFAULT_HOST})
                            Environment: EGO_WORKER_HOST
  --port <number>           Port to listen on (default ${DEFAULT_PORT}); 0 picks a free one
                            Environment: EGO_WORKER_PORT
  --ego-server-name <name>  Passed to ego-browser as --ego-server-name
                            Environment: EGO_SERVER_NAME
  --timeout-ms <ms>         Time limit for each ego-browser command (default ${DEFAULT_TIMEOUT_MS})
                            Environment: EGO_MCP_TIMEOUT_MS
  -h, --help                Show this help
  --version                 Show the version

The environment variable EGO_BROWSER_BIN sets the ego-browser program to run
(default: ego-browser on PATH).
`;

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
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  // `||` on environment variables: MCP clients and shells often pass an unset one as "".
  const host = values.host ?? (process.env["EGO_WORKER_HOST"] || DEFAULT_HOST);
  const port = parsePort(values.port ?? (process.env["EGO_WORKER_PORT"] || String(DEFAULT_PORT)));
  const serverName = values["ego-server-name"] ?? (process.env["EGO_SERVER_NAME"] || undefined);
  const timeoutMs = parsePositiveInt(
    values["timeout-ms"] ?? (process.env["EGO_MCP_TIMEOUT_MS"] || String(DEFAULT_TIMEOUT_MS)),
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
