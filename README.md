# ego-browser-mcp

An MCP server that lets AI agents use the [ego lite](https://github.com/citrolabs/ego-lite) browser on your desktop. Install ego lite and Node.js 22 or newer first, then build and start the worker on that desktop.

```bash
git clone https://github.com/arminzou/ego-browser-mcp.git
cd ego-browser-mcp
npm ci
npm run build
node dist/bin/worker.js
```

Leave the worker running and add the server to your MCP client.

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

**Warning.** Agents can act through every account signed in to ego lite, and any program or user that can reach the worker's local port can control the browser without a password. The npm package named `ego-browser-mcp` is an unrelated project.

See the [setup guide](docs/setup.md) for remote agents over SSH, settings and security. Licensed under [MIT](LICENSE).
