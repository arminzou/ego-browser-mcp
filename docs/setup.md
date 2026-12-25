# Setup (Shape B over Reverse SSH)

Shape B keeps `ego-browser` on your desktop machine and exposes only a loopback TCP socket forwarded over SSH to the host running your MCP client.

## 1. Prerequisites

- Desktop host (Windows or macOS):
  - Node.js >= 22
  - `ego-browser` installed and available on `PATH` (or set `EGO_BROWSER_BIN`)
- Agent host:
  - Node.js >= 22
  - SSH access from the desktop host

Build the package on each host where its binary runs:

```bash
npm install
npm run build
```

## 2. Start the desktop worker (desktop host)

The worker binds strictly to loopback (`127.0.0.1` by default) and refuses non-loopback addresses such as `0.0.0.0` or `::`.

```bash
node dist/bin/worker.js --host 127.0.0.1 --port 47831
```

Optional flags and environment variables:

| Flag | Env var | Default | Notes |
| --- | --- | --- | --- |
| `--host` | `EGO_WORKER_HOST` | `127.0.0.1` | Loopback only (`127.0.0.1`, `::1`, `localhost`) |
| `--port` | `EGO_WORKER_PORT` | `47831` | Local TCP port |
| `--ego-server-name` | `EGO_SERVER_NAME` | unset | Passed as `--ego-server-name=<name>` to `ego-browser` |
| `--timeout-ms` | `EGO_MCP_TIMEOUT_MS` | `30000` | Per-command timeout in ms |
| (env only) | `EGO_BROWSER_BIN` | `ego-browser` | Override CLI binary without hardcoding private paths |

## 3. Forward the loopback socket over reverse SSH (desktop host)

```bash
ssh -N -R 127.0.0.1:47831:127.0.0.1:47831 <user>@<agent-host>
```

Keep `GatewayPorts no` on the SSH server so the forwarded port stays bound to loopback on `<agent-host>`.

### Optional: Windows logon supervisor

On Windows, `scripts/start-desktop.ps1` starts both the worker and reverse SSH tunnel hidden, logs to `%LOCALAPPDATA%\ego-browser-mcp\desktop.log`, and restarts either process with backoff if it exits:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\path\to\ego-browser-mcp\scripts\start-desktop.ps1 -Port 18731 -SshTarget agent
```

Register it as an **interactive, non-elevated** logon scheduled task (`RunLevel Limited`) so `ego-browser` runs inside your desktop session rather than an elevated or Session 0 context.

## 4. Configure the MCP server (agent host)

Point your MCP client at `dist/bin/mcp-server.js` using stdio transport:

```json
{
  "mcpServers": {
    "ego-browser": {
      "command": "node",
      "args": [
        "/path/to/ego-browser-mcp/dist/bin/mcp-server.js",
        "--host", "127.0.0.1",
        "--port", "47831",
        "--upload-dir", "/path/to/uploads"
      ]
    }
  }
}
```

`--upload-dir` takes an absolute path and can be repeated. `page_upload` is disabled when it is not set.

Environment variable equivalents for the other flags: `EGO_MCP_WORKER_HOST`, `EGO_MCP_WORKER_PORT`, `EGO_MCP_TIMEOUT_MS`.

## 5. Verify without touching a live browser

```bash
npm run check
```

This runs TypeScript checking, unit/behavior tests with a fake backend, protocol self-checks, a public-bind refusal check on `dist/bin/worker.js`, and a full 13-tool stdio round-trip against `dist/bin/mcp-server.js`.

## Security notes

- Never expose the worker port on a public interface or disable SSH loopback binding.
- On a multi-user agent host, any local user able to reach `127.0.0.1:47831` can talk to the forwarded worker socket; use a dedicated host/account or add shared-secret authentication before sharing the host.
- `page_screenshot` returns an inline MCP `image` content block (`image/png`, max 5 MiB) and deletes its temporary file on the desktop host unless `outputPath` is set.
- `page_upload` only reads files inside an `--upload-dir`. It resolves symlinks first and rejects hidden files and directories such as `.env` and `.git`. An agent that also has shell access can still copy other files into an allowed directory.
- `page_upload` reads a local file on the agent host (max 5 MiB), stages it in a per-session temp directory on the desktop host, and deletes that directory when `session_close` runs.
- Live `ego-browser` interaction (including `session_handoff` / `session_resume` takeover) should be smoke-tested interactively on the target desktop before relying on it in unattended runs.
