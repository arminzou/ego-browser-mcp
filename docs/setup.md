# Setup guide

This guide connects an agent on one machine to ego lite on your desktop. If both are on the same machine, the [quick start](../README.md#quick-start-on-one-machine) is enough; come back here for [settings](#settings) and [troubleshooting](#troubleshooting).

Two machines are involved:

- **Desktop:** the macOS or Windows computer with ego lite.
- **Agent host:** the machine where your MCP client runs, such as a Linux server.

## Before you start

- On the desktop, install [ego lite](https://github.com/citrolabs/ego-lite) and finish its first-run setup. In a new terminal, `ego-browser nodejs -e "console.log('ready')"` should print `ready`.
- Install Node.js 22 or newer on both machines.
- Make sure the desktop can connect to the agent host with `ssh`. The agent host does not need to reach the desktop.
- Read [Security](../README.md#security). Anyone who can log in to the agent host can use the browser through the tunnel.

## 1. Build on both machines

```bash
git clone https://github.com/arminzou/ego-browser-mcp.git
cd ego-browser-mcp
npm ci
npm run build
```

The npm package named `ego-browser-mcp` is a different project, so do not use `npm install ego-browser-mcp` or `npx`.

## 2. Start the worker on the desktop

```bash
node dist/bin/worker.js
```

Leave it running. It listens on `127.0.0.1:47831` and refuses addresses that other machines could reach.

## 3. Open the tunnel from the desktop

In a second terminal on the desktop:

```bash
ssh -N -o ExitOnForwardFailure=yes -R 127.0.0.1:47831:127.0.0.1:47831 user@agent-host
```

Now port 47831 on the agent host leads to the worker. Leave this running too. It prints nothing while it works.

Keep `GatewayPorts no`, the default, in the agent host's SSH server settings. With `GatewayPorts yes`, the port would be open to the network.

## 4. Configure the MCP client on the agent host

```json
{
  "mcpServers": {
    "ego-browser": {
      "command": "node",
      "args": ["/absolute/path/to/ego-browser-mcp/dist/bin/mcp-server.js"]
    }
  }
}
```

To allow uploads, add a folder on the agent host. Repeat the flag for more folders:

```json
"args": [
  "/absolute/path/to/ego-browser-mcp/dist/bin/mcp-server.js",
  "--upload-dir", "/home/you/browser-uploads"
]
```

## 5. Try it

Restart the client and ask your agent:

> Use ego-browser to open https://example.com, tell me the main heading, show me a screenshot, then close the session.

The page opens on your desktop, in a Space of its own.

## Start automatically on Windows

`scripts/start-desktop.ps1` runs the worker and the tunnel, and restarts either one if it stops. `-SshTarget` is required:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\tools\ego-browser-mcp\scripts\start-desktop.ps1 -SshTarget user@agent-host
```

- SSH must connect without asking for anything, so set up a key and connect once by hand first.
- Keep the project in a folder without spaces in its path.
- To run it at logon, create a task in Task Scheduler that runs only when you are logged on, without highest privileges. ego lite needs your normal desktop session.

| Option | Default | Meaning |
| --- | --- | --- |
| `-SshTarget` | none, required | SSH host to open the tunnel to |
| `-Port` | `47831` | Worker port on the desktop |
| `-RemotePort` | same as `-Port` | Port on the agent host |
| `-HostAddress` | `127.0.0.1` | Worker address |
| `-EgoServerName` | not set | Passed to the worker as `--ego-server-name` |
| `-LogFile` | `%LOCALAPPDATA%\ego-browser-mcp\desktop.log` | Log file |
| `-CheckIntervalSeconds` | `5` | How often to check both processes |

## Settings

A flag wins over its environment variable. An empty environment variable counts as not set. Both programs also accept `--help` and `--version`.

**Worker** (`dist/bin/worker.js`)

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--host` | `EGO_WORKER_HOST` | `127.0.0.1` | `127.0.0.1`, `::1` or `localhost` |
| `--port` | `EGO_WORKER_PORT` | `47831` | `0` picks a free port and prints it |
| `--ego-server-name` | `EGO_SERVER_NAME` | not set | Passed on to `ego-browser` |
| `--timeout-ms` | `EGO_MCP_TIMEOUT_MS` | `30000` | Time limit for each browser command |
| none | `EGO_BROWSER_BIN` | `ego-browser` | Program to run, if it is not on `PATH` |

**MCP server** (`dist/bin/mcp-server.js`)

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--host` | `EGO_MCP_WORKER_HOST` | `127.0.0.1` | `127.0.0.1`, `::1` or `localhost` |
| `--port` | `EGO_MCP_WORKER_PORT` | `47831` | Port of the worker or tunnel |
| `--timeout-ms` | `EGO_MCP_TIMEOUT_MS` | `30000` | Time limit for each request |
| `--upload-dir` | none | uploads off | Absolute path of a folder to allow; repeatable |

## Where files go

- **Screenshots** are returned to the agent. The temporary file on the desktop is deleted, unless the agent sets `outputPath`. Then the file stays at that path on the desktop.
- **Uploads** are copied from the agent host to `ego-mcp-uploads` in the desktop's temporary folder, then given to the page. `session_close` deletes the session's copies. If the worker stops first, they stay until you delete them.

Links that lead out of an allowed upload folder are refused, and so are hidden files and folders such as `.env` and `.git`.

## Troubleshooting

| Message or problem | What to do |
| --- | --- |
| `Failed to connect to worker` | Check that the worker is running. For a remote agent, check that the tunnel is too, and that the ports match. |
| `EADDRINUSE` when the worker starts | Another program, perhaps a second worker, uses the port. Stop it or choose another `--port`. |
| `remote port forwarding failed` from `ssh` | The port is taken on the agent host, often by an old tunnel. Stop that one or choose another port. |
| `Failed to spawn "ego-browser"` | Open a new terminal after installing ego lite, or set `EGO_BROWSER_BIN` to the full path. |
| `SESSION_NOT_FOUND` | The worker was restarted and forgot its sessions. Create a new one. Old tabs may still be open in ego lite. |
| `page_upload is disabled` | Add `--upload-dir` to the MCP client configuration. |
