# sariea-mcp

Public MCP server for [Sariea](https://sariea.com) — Saudi Arabia's on-demand home & professional services marketplace.

Lets ChatGPT, Claude, Cursor, and any other MCP-compatible client browse the Sariea catalog, register or sign in via phone OTP, and walk the full bidding-request lifecycle on behalf of the user.

- **Hosted endpoint:** https://mcp.sariea.com/mcp
- **OAuth discovery:** https://mcp.sariea.com/.well-known/oauth-authorization-server
- **Marketplace:** https://sariea.com
- **Customer apps:** [iOS](https://apps.apple.com/pk/app/sariea/id6744682900) · [Android](https://play.google.com/store/apps/details?id=com.sariea.ksa)
- **Partner apps:** [iOS](https://apps.apple.com/pk/app/sariea-partner/id6744829049) · [Android](https://play.google.com/store/apps/details?id=com.sariea.sarieapartner)

## What it does

OAuth 2.0 + PKCE authorization server that wraps Sariea's existing phone-OTP login. Tool calls forward the user's Sariea `api_token` to the production Laravel API. Eight tools cover the full service-request lifecycle:

| Tool | Purpose |
|---|---|
| `get_my_profile` | Signed-in user profile (name, wallet, address) |
| `list_categories` | Top-level service categories |
| `list_subcategories` | Subcategories under a category |
| `create_booking_request` | Open a new service request for vendors to bid on |
| `list_my_requests` | Past and open service requests |
| `view_bids` | Vendor bids on a specific request |
| `accept_bid` | Accept a bid — returns a checkout URL |
| `list_my_orders` | Past direct (non-bidding) orders |

Payment intentionally stays in-browser: `accept_bid` returns a hosted checkout URL so the user completes payment on sariea.com.

## Install in your MCP client

### Claude Code

```bash
claude mcp add --transport http sariea https://mcp.sariea.com/mcp
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "sariea": {
      "url": "https://mcp.sariea.com/mcp"
    }
  }
}
```

### ChatGPT (Custom Connector)

Settings → Connectors → Build →
- **MCP server URL:** `https://mcp.sariea.com/mcp`
- **Authentication:** OAuth (dynamic registration; leave client ID/secret blank)

### Cursor / Cline / Continue / Windsurf

```json
{
  "mcpServers": {
    "sariea": {
      "url": "https://mcp.sariea.com/mcp"
    }
  }
}
```

See [`install-snippets.md`](./install-snippets.md) for the full table per client.

## Architecture

- **Stack:** TypeScript · [Hono](https://hono.dev) · [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) (Web Standard Streamable HTTP transport) · [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) · [Zod](https://zod.dev)
- **Auth:** OAuth 2.0 + PKCE — dynamic client registration (RFC 7591) — phone-OTP user step
- **Token store:** local SQLite (`data/store.db`)
- **Hosting:** VPS behind nginx + Let's Encrypt; PM2 keeps the Node process alive

## Develop locally

```bash
cp .env.example .env
# generate a real cookie secret:
openssl rand -hex 32   # paste into .env as COOKIE_SECRET
npm install
npm run dev
```

Then test discovery:

```bash
curl http://localhost:5020/.well-known/oauth-authorization-server
```

## Deploy

GitHub Actions auto-deploys on push to `main` — see `.github/workflows/deploy.yml`.

## License

Proprietary — © Sariea. The protocol surface is public; the brand and trademarks are not licensed for reuse.
