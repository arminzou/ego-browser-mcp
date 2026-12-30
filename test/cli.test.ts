import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MCP = fileURLToPath(new URL("../src/bin/mcp-server.js", import.meta.url));
const WORKER = fileURLToPath(new URL("../src/bin/worker.js", import.meta.url));
const MCP_ENV = ["EGO_MCP_WORKER_HOST", "EGO_MCP_WORKER_PORT", "EGO_MCP_TIMEOUT_MS"];
const WORKER_ENV = ["EGO_WORKER_HOST", "EGO_WORKER_PORT", "EGO_SERVER_NAME", "EGO_MCP_TIMEOUT_MS"];

/** Starts a CLI with none of the developer's own EGO_* settings. */
function start(bin: string, args: readonly string[], env: Record<string, string> = {}) {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("EGO_"));
  const child = spawn(process.execPath, [bin, ...args], {
    env: { ...Object.fromEntries(inherited), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output.stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output.stderr += chunk));
  return { child, output };
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, "close");
  }
}

async function runToExit(bin: string, args: readonly string[], env?: Record<string, string>) {
  const { child, output } = start(bin, args, env);
  const timer = setTimeout(() => child.kill(), 10_000);
  const [code] = (await once(child, "close")) as [number | null];
  clearTimeout(timer);
  return { code, ...output };
}

/** Returns the first status line on stderr: ready, listening, or error. */
async function firstEvent(bin: string, args: readonly string[], env?: Record<string, string>) {
  const { child, output } = start(bin, args, env);
  try {
    while (!output.stderr.includes("\n")) {
      await once(child.stderr, "data", { signal: AbortSignal.timeout(10_000) });
    }
    assert.equal(output.stdout, "");
    return JSON.parse(output.stderr.split("\n")[0] ?? "") as Record<string, unknown>;
  } finally {
    await stop(child);
  }
}

async function packageVersion(): Promise<string> {
  const text = await readFile(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(text) as { version: string }).version;
}

describe("command line", () => {
  for (const [name, bin, env] of [
    ["ego-browser-mcp", MCP, MCP_ENV],
    ["ego-browser-worker", WORKER, WORKER_ENV],
  ] as const) {
    // Settings that would stop a real start show that --help and --version never get that far.
    const broken = Object.fromEntries(env.map((variable) => [variable, "not valid!"]));

    it(`${name} --help and -h describe every setting and exit`, async () => {
      for (const flag of ["--help", "-h"]) {
        const result = await runToExit(bin, [flag], broken);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.ok(result.stdout.startsWith(`Usage: ${name} `));
        for (const variable of env) {
          assert.ok(result.stdout.includes(variable), variable);
        }
      }
    });

    it(`${name} --version prints the package version and exits`, async () => {
      const result = await runToExit(bin, ["--version"], broken);
      assert.deepEqual(result, { code: 0, stdout: `${await packageVersion()}\n`, stderr: "" });
    });

    it(`${name} still rejects unknown flags and invalid values`, async () => {
      for (const args of [
        ["--nope"],
        ["--port", "abc"],
        ["--port", "65536"],
        ["--timeout-ms", "0"],
        ["--host", "0.0.0.0"],
      ]) {
        const result = await runToExit(bin, args);
        assert.equal(result.code, 1, args.join(" "));
        assert.equal(result.stdout, "");
      }
    });
  }

  it("treats an empty environment variable as unset in the MCP server", async () => {
    for (const variable of MCP_ENV) {
      assert.deepEqual(
        await firstEvent(MCP, [], { [variable]: "" }),
        { event: "mcp_server_ready", workerHost: "127.0.0.1", workerPort: 47831 },
        variable,
      );
    }
  });

  it("treats an empty environment variable as unset in the worker", async () => {
    for (const variable of WORKER_ENV.filter((name) => name !== "EGO_WORKER_PORT")) {
      const event = await firstEvent(WORKER, ["--port", "0"], { [variable]: "" });
      assert.equal(event["event"], "worker_listening", `${variable}: ${JSON.stringify(event)}`);
    }
    // Port 47831 may be taken on this machine. The error then names it too.
    assert.match(JSON.stringify(await firstEvent(WORKER, [], { EGO_WORKER_PORT: "" })), /47831/);
  });

  it("lets the worker pick a free port with port 0, which the MCP server refuses", async () => {
    for (const [args, env] of [
      [["--port", "0"], {}],
      [[], { EGO_WORKER_PORT: "0" }],
    ] as const) {
      const event = await firstEvent(WORKER, args, env);
      assert.equal(event["event"], "worker_listening");
      assert.ok(Number(event["port"]) > 0);
      assert.notEqual(event["port"], 47831);
    }
    assert.equal((await firstEvent(MCP, ["--port", "0"]))["event"], "mcp_server_error");
  });

  it("writes only MCP messages to stdout and reports the package version", async () => {
    const { child, output } = start(MCP, []);
    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test-client", version: "0.0.1" },
          },
        })}\n`,
      );
      while (!output.stdout.includes("\n")) {
        await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
      }
      const lines = output.stdout.trim().split("\n");
      assert.equal(lines.length, 1);
      const reply = JSON.parse(lines[0] ?? "") as { id: number; result: { serverInfo: { version: string } } };
      assert.equal(reply.id, 1);
      assert.equal(reply.result.serverInfo.version, await packageVersion());
    } finally {
      await stop(child);
    }
  });
});
