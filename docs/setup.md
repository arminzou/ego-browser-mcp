# Setup guide

The MCP server talks to a worker on the desktop that has ego lite. Your agent can run on that same desktop or on another machine.

- **Desktop** means the macOS or Windows computer with ego lite.
- **Agent host** means the machine where your MCP client runs, such as a Linux server.

If both are the same machine, skip step 3 and do everything else there.

## Before you start

- On the desktop, install [ego lite](https://github.com/citrolabs/ego-lite) and finish its first-run setup. In a new terminal, `ego-browser nodejs -e "console.log('ready')"` should print `ready`.
- Install Node.js 22 or newer on each machine.
- For a remote agent, make sure the desktop can connect to the agent host with `ssh`. The agent host does not need to reach the desktop.
- Read [Security](#security).

## 1. Build on each machine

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

Leave it running. It prints a `worker_listening` line when it is ready. It listens on `127.0.0.1:47831` and refuses addresses that other machines could reach.

## 3. Open the tunnel for a remote agent

Run this in a second terminal on the desktop.

```bash
ssh -N -o ExitOnForwardFailure=yes -R 127.0.0.1:47831:127.0.0.1:47831 user@agent-host
```

Now port 47831 on the agent host leads to the worker. Leave this running too. It prints nothing while it works.

Keep `GatewayPorts no`, the default, in the agent host's SSH server settings. With `GatewayPorts yes`, the port would be open to the network.

## 4. Configure the MCP client

Many clients use this JSON format. Replace the path with the one on the agent host. On Windows, write it with forward slashes, such as `C:/tools/ego-browser-mcp/dist/bin/mcp-server.js`.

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

To allow uploads, add a folder on the agent host. Repeat the flag for more folders.

```json
"args": [
  "/absolute/path/to/ego-browser-mcp/dist/bin/mcp-server.js",
  "--upload-dir", "/home/you/browser-uploads"
]
```

## 5. Try it

Restart the client and give your agent this task.

> Use ego-browser to open https://example.com, tell me the main heading, show me a screenshot, then close the session.

The page opens on your desktop, in a Space of its own.

## Security

- **The agent shares your logins.** Sessions keep the agent's tabs apart from yours, but not its accounts. On a site where you are signed in, it can read and do what you can. There is no list of allowed sites, and a web page may contain text that tries to mislead the agent. Use your client's approval prompts for actions that matter.
- **The worker does not ask for a password.** Any program or user on the desktop can control the browser through its port. With the tunnel, so can every program and user on the agent host. Do not use it on a machine you share with people you do not trust.
- **Screenshots leave the desktop.** The image goes to the agent, and usually to its model provider, with whatever is on the page. If the agent sets `outputPath`, the file is also saved at that path on the desktop, where it can replace an existing file.
- **Uploads can send files to websites.** `page_upload` is off until you allow a folder with `--upload-dir`. Some sites send a file as soon as it is chosen. An agent that also has a shell can copy other files into an allowed folder, so allow a small folder made for this purpose.

## What has been tested

Creating and closing sessions, opening pages, snapshots, screenshots and scrolling have been tested on a live browser on Windows. Clicking, typing, key presses, uploads, screenshots with `width`, and handing a session to a person and back have only been tested against a simulated browser. Nothing has been tried with a live browser on macOS. Try these yourself before you rely on them.

## Start automatically on Windows

`scripts/start-desktop.ps1` runs the worker and the tunnel, and restarts either one if it stops. `-SshTarget` is required.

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
| `--upload-dir` | none | uploads off | Absolute path of a folder to allow, can be repeated |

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
