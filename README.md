# ego-browser-mcp

Minimal Shape B MCP adapter for `ego-browser`.

```text
MCP Client
  -> stdio MCP server (agent host, stateless)
  -> reverse-SSH loopback tunnel (127.0.0.1 only)
  -> desktop worker (owns session state + FIFO queue)
  -> ego-browser CLI (nodejs stdin script, PATH-resolved)
```

## Design

- **Protocol (`src/protocol.ts`)**: Branded `SessionId`, `PageId`, and `RequestId` validated by type guards and Zod schemas. Session state uses a discriminated union (`active | handoff | closed`) with exhaustive transitions. External MCP and RPC inputs use strict object schemas.
- **Transport (`src/transport.ts`)**: NDJSON request/response framing with correlation IDs, per-request timeouts, frame-size limits, and a loopback-only guard (`127.0.0.1`, `::1`, `localhost`). No public listeners.
- **Backend (`src/backend.ts`)**: Pure `BrowserBackend` interface with zero MCP imports. `EgoBrowserCliBackend` invokes `ego-browser nodejs` via `PATH` (or `EGO_BROWSER_BIN`) with fixed, `JSON.stringify`-escaped scripts and sentinel-framed JSON output. No arbitrary script execution tool is exposed.
- **Worker (`src/worker.ts`)**: Owns the `SessionState` map and serializes actions FIFO per session while allowing concurrent sessions. `session.close` is idempotent.
- **MCP server (`src/mcp-server.ts`)**: Stateless tool layer built on `@modelcontextprotocol/sdk`. Shares the exact Zod schemas from `src/protocol.ts`.

## Tools

| Tool | Purpose |
| --- | --- |
| `session_create` | Create a new browser task space session |
| `session_list` | List active/handoff sessions (optionally closed) |
| `session_handoff` | Transition `active -> handoff` for human action |
| `session_resume` | Transition `handoff -> active` and refresh tabs |
| `session_close` | Close a session (`task.finish({ keep: [] })`) |
| `page_open` | Open or navigate a page (`http://` or `https://` only) |
| `page_snapshot` | Snapshot `viewport`, `full_page`, or `subtree` (requires `root`) |
| `page_click` | Click a ref or selector |
| `page_type` | Fill an input matching a ref or selector |
| `page_press` | Press a keyboard key or shortcut |
| `page_scroll` | Scroll with mouse wheel deltas |
| `page_screenshot` | Capture a PNG screenshot and return an inline MCP image block (max 5 MiB). `width` shows another layout, such as 390 for a phone, starting at `top` |
| `page_upload` | Transfer a file from an allowed `--upload-dir` on the agent host (max 5 MiB) to a session temp dir and upload via `input` or `chooser` |

## Commands

Requires Node.js >= 22.

```bash
npm install
npm run typecheck   # tsc --noEmit (src + test)
npm run build       # compile src/ to dist/
npm test            # unit and behavior tests with fake backend
npm run smoke       # protocol self-check + loopback guard + real stdio MCP executable round-trip
npm run check       # typecheck + test + smoke
```

See [docs/setup.md](docs/setup.md) for desktop worker, reverse-SSH tunnel, and MCP client configuration.

## Non-goals and limitations

- No arbitrary desktop control, public TCP listeners, cloud relay, or unrestricted script execution tool.
- Automated tests and `npm run smoke` run against a fake backend; live `ego-browser` execution on Windows has been verified for `session_create`, `page_open`, `page_snapshot`, `page_screenshot`, `page_scroll`, and `session_close`, while `page_click`, `page_type`, `page_press`, `session_handoff`, and `session_resume` remain fake-backed only.
- `session_handoff` and `session_resume` map to `task.handOff()` and `takeOverTaskSpace()`, but interactive human takeover has not yet been end-to-end verified on a live desktop.
- No per-request auth token is added on the loopback socket; rely on SSH user isolation on the agent host (see [docs/setup.md](docs/setup.md)).
