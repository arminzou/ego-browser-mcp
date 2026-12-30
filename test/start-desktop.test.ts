import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/start-desktop.ps1", import.meta.url));
const POWERSHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const missing = spawnSync(POWERSHELL, ["-NoProfile", "-Command", "exit 0"]).status !== 0;

describe("start-desktop.ps1", { skip: missing ? `${POWERSHELL} is not installed` : false }, () => {
  let root = "";

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "ego-mcp-supervisor-"));
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "dist", "bin"), { recursive: true });
    await copyFile(SCRIPT, join(root, "scripts", "start-desktop.ps1"));
    await writeFile(join(root, "dist", "bin", "worker.js"), "");
  });

  after(() => rm(root, { recursive: true, force: true }));

  /** Runs one supervisor pass that prints the worker and ssh commands instead of starting them. */
  async function supervise(args: string) {
    const driver = join(root, "driver.ps1");
    await writeFile(
      driver,
      `
function Start-Process {
  param($FilePath, $ArgumentList, $WindowStyle, [switch]$PassThru)
  Write-Host "START $($ArgumentList -join ' ')"
  [pscustomobject]@{ Id = 0; HasExited = $true; ExitCode = 0 }
}
function Stop-Process {}
function Start-Sleep { throw 'end of pass' }
& (Join-Path $PSScriptRoot 'scripts/start-desktop.ps1') ${args}
`,
    );
    const result = spawnSync(
      POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", driver],
      { encoding: "utf8", timeout: 60_000, env: { ...process.env, LOCALAPPDATA: root, USERPROFILE: root } },
    );
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      started: result.stdout.split(/\r?\n/).filter((line) => line.startsWith("START ")),
    };
  }

  it("refuses to start anything without an SSH target", async () => {
    for (const args of ["", "-SshTarget ''"]) {
      const { status, output, started } = await supervise(args);
      assert.notEqual(status, 0);
      assert.match(output, /-SshTarget/);
      assert.deepEqual(started, []);
    }
  });

  it("uses the same default port as the worker and MCP server", async () => {
    const { output, started } = await supervise("-SshTarget me@agent-host");
    assert.equal(started.length, 2, output);
    assert.match(started[0] ?? "", /--host 127\.0\.0\.1 --port 47831$/);
    assert.match(started[1] ?? "", /-R 127\.0\.0\.1:47831:127\.0\.0\.1:47831 me@agent-host$/);
  });

  it("keeps explicit ports and server name", async () => {
    const { output, started } = await supervise(
      "-SshTarget me@agent-host -Port 5001 -RemotePort 5002 -EgoServerName work",
    );
    assert.equal(started.length, 2, output);
    assert.match(started[0] ?? "", /--port 5001 --ego-server-name work$/);
    assert.match(started[1] ?? "", /-R 127\.0\.0\.1:5002:127\.0\.0\.1:5001 me@agent-host$/);
  });
});
