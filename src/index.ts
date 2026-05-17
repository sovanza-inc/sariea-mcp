// Install the public-DNS undici dispatcher BEFORE any module that may
// trigger an outbound fetch (config + downstream modules are fine; this
// just has to win the import-order race with the first network call).
import './net.js';

import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { config } from './config.js';
import { oauth } from './oauth.js';
import { mcpApp } from './mcp.js';

const app = new Hono();

app.get('/', (c) => c.text('sariea-mcp\n'));
app.get('/health', (c) =>
  c.json({
    ok: true,
    issuer: config.oauthIssuer,
    sariea_api_base: config.sarieaApiBase,
    time: new Date().toISOString(),
  }),
);

// OAuth wrapper (discovery, /authorize, /token, /register).
app.route('/', oauth);

// MCP transport — /mcp endpoint, Bearer-token-protected.
app.route('/', mcpApp);

const port = config.port;
serve({ fetch: app.fetch, port }, () => {
  console.log(`[sariea-mcp] listening on :${port}`);
  console.log(`[sariea-mcp] issuer:   ${config.oauthIssuer}`);
  console.log(`[sariea-mcp] sariea:   ${config.sarieaApiBase}`);
});
