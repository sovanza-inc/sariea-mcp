# Sariea MCP server — installation snippets

Paste these into the relevant client to add Sariea as an MCP connector.

## Claude Code (CLI)

```bash
claude mcp add --transport http sariea https://mcp.sariea.com/mcp
```

## Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "sariea": {
      "url": "https://mcp.sariea.com/mcp"
    }
  }
}
```

File location:
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

## ChatGPT (Custom Connector)

Settings → Connectors → Build →

| Field | Value |
|---|---|
| Name | `Sariea` |
| MCP server URL | `https://mcp.sariea.com/mcp` |
| Authentication | OAuth |
| Client ID / secret | leave blank (dynamic registration via RFC 7591) |

## Cursor (`.cursor/mcp.json` in project, or `~/.cursor/mcp.json` global)

```json
{
  "mcpServers": {
    "sariea": {
      "url": "https://mcp.sariea.com/mcp"
    }
  }
}
```

## Cline / Continue / Windsurf

All read the same `mcp.json` shape as Cursor. Use the same JSON above.

## Generic MCP server descriptor (for directory submissions)

```json
{
  "name": "Sariea",
  "url": "https://mcp.sariea.com/mcp",
  "auth": "oauth",
  "transport": "streamable-http",
  "discovery": "https://mcp.sariea.com/.well-known/oauth-authorization-server"
}
```
