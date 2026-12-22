# ego-browser-mcp

Shape B MCP adapter for `ego-browser`:

`MCP client -> stdio MCP server (agent host) -> reverse-SSH loopback tunnel (127.0.0.1) -> desktop worker -> ego-browser CLI`

## Architecture boundaries

- `src/protocol.ts` owns branded IDs (`SessionId`, `PageId`, `RequestId`), the discriminated session state machine (`active | handoff | closed`), and Zod schemas for every RPC request, result, and envelope.
- `src/transport.ts` owns typed request/response transport with correlation IDs and loopback-only TCP framing (`127.0.0.1`, `::1`, or `localhost`). Never bind public listeners.
- `src/backend.ts` owns the `BrowserBackend` interface and `EgoBrowserCliBackend`. Keep this module free of MCP SDK imports. Invoke `ego-browser` from `PATH` (or `EGO_BROWSER_BIN`), never from hardcoded private paths.
- `src/worker.ts` owns session state and per-session FIFO serialization.
- `src/mcp-server.ts` owns MCP tool schemas and request validation. It holds no browser session state.

## Non-goals

- Do not add arbitrary desktop control, public network listeners, cloud relays, or unrestricted script execution tools.
- Do not bypass boundary validation or weaken branded IDs with `as` casts on untrusted inputs.

## Verification

Run `npm run check` (runs `typecheck`, `test`, and `smoke`) before committing.
