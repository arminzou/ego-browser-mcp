# ego-browser-mcp

Let an AI agent use the [ego lite](https://github.com/citrolabs/ego-lite) browser on your desktop, even when the agent runs on another machine.

ego lite is a browser that people and agents share. Its `ego-browser` command controls it, but only on the computer where it is installed. This project puts that command behind an [MCP](https://modelcontextprotocol.io) server, so an MCP client can open pages, read them, click, type and take screenshots.

Use it when:

- **Your agent runs on a remote server** and needs the browser on your desktop. The connection goes through an SSH tunnel that your desktop opens.
- **Your agent runs on the same desktop** and you want browser tools over MCP. No SSH is needed.

This is an independent project. ego lite is a separate download, and you must install it first.

> **Before you start:** the agent works in your real browser, with the accounts you are signed in to. Read [Security](#security).

## How it works

```text
Agent's machine                          Your desktop
MCP client -> ego-browser-mcp  -------->  ego-browser-worker -> ego-browser -> ego lite
                                  |
              same machine, or an SSH tunnel
```

You keep `ego-browser-worker` running on the desktop. Your MCP client starts `ego-browser-mcp` by itself.

## Quick start on one machine

You need:

- macOS or Windows with [ego lite](https://github.com/citrolabs/ego-lite) installed and its first-run setup finished, so that `ego-browser` works in a new terminal
- Node.js 22 or newer
- Git

**1. Build from source.** Do not install `ego-browser-mcp` from npm: the package with that name there is a different project.

```bash
git clone https://github.com/arminzou/ego-browser-mcp.git
cd ego-browser-mcp
npm ci
npm run build
```

**2. Start the worker** and leave it running:

```bash
node dist/bin/worker.js
```

It prints `{"event":"worker_listening","host":"127.0.0.1","port":47831}`.

**3. Add the server to your MCP client.** Many clients use this JSON format. Replace the path with your own:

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

On Windows, write the path with forward slashes, such as `C:/tools/ego-browser-mcp/dist/bin/mcp-server.js`.

**4. Try a first task.** Restart the client and ask your agent:

> Use ego-browser to open https://example.com, tell me the main heading, show me a screenshot, then close the session.

The agent should call `session_create`, `page_open`, `page_snapshot`, `page_screenshot` and `session_close`.

Is your agent on another machine? Follow [the setup guide](docs/setup.md), which also covers settings, starting at Windows logon, and troubleshooting.

## Tools

| Tool | What it does |
| --- | --- |
| `session_create` | Start a session in its own ego lite Space |
| `session_list` | List open sessions, and closed ones on request |
| `session_handoff` | Pause the agent so you can take over, for example to sign in |
| `session_resume` | Give control back to the agent |
| `session_close` | Close the session and its pages |
| `page_open` | Open an `http://` or `https://` address |
| `page_snapshot` | Read the page as text: the visible part, the full page, or one element |
| `page_click` | Click an element |
| `page_type` | Fill in a field |
| `page_press` | Press a key or shortcut |
| `page_scroll` | Scroll the page |
| `page_screenshot` | Take a PNG screenshot, up to 5 MiB. `width` shows another layout, such as 390 for a phone |
| `page_upload` | Put a file of up to 5 MiB into a file field. Off until you allow a folder |

There is no tool for running scripts or for controlling anything on the desktop outside the browser.

## Security

- **The agent shares your logins.** Sessions keep the agent's tabs apart from yours, but not its accounts. On a site where you are signed in, it can read and do what you can. There is no list of allowed sites, and a web page may contain text that tries to mislead the agent. Use your client's approval prompts for actions that matter.
- **The worker does not ask for a password.** It listens only on the local machine (`127.0.0.1`), but any program or user there can control the browser through it. With an SSH tunnel, the same is true of every user and program on the agent's machine. Do not use it on a machine you share with people you do not trust.
- **Screenshots leave the desktop.** The image goes to the agent, and usually to its model provider, with whatever is on the page. If the agent sets `outputPath`, the file is also saved at that path on the desktop, where it can replace an existing file.
- **Uploads can send files to websites.** `page_upload` reads only from folders you allow with `--upload-dir`, and skips hidden files. Some sites send a file as soon as it is chosen. An agent that also has a shell can copy other files into an allowed folder, so allow a small folder made for this purpose.

## What has been tested

- **On a live browser, on Windows:** `session_create`, `page_open`, `page_snapshot`, `page_screenshot`, `page_scroll` and `session_close`.
- **Only against a simulated browser:** `page_click`, `page_type`, `page_press`, `page_upload`, `page_screenshot` with `width`, `session_handoff` and `session_resume`. Try these yourself before you rely on them.
- **macOS:** ego lite supports it, but this project has not been tried there with a live browser.

The automated tests never open a real browser.

## Development

```bash
npm ci
npm run check
```

`npm run check` runs the type checker, the tests, and a round trip through the built MCP server with a simulated browser. The tests for the Windows script need PowerShell and are skipped without it. [AGENTS.md](AGENTS.md) describes how the code is organized.

## License

[MIT](LICENSE). ego lite has its own terms.
