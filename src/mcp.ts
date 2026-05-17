import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { lookupAccessToken } from './store.js';
import * as sariea from './sariea.js';

// -----------------------------------------------------------------------
// Build a fresh McpServer per session so each authenticated user has
// their own tool context bound to their Sariea api_token.
// -----------------------------------------------------------------------
function buildServer(sarieaToken: string): McpServer {
  const server = new McpServer({
    name: 'sariea-mcp',
    version: '0.1.0',
  });

  const wrap = async (
    label: string,
    fn: () => Promise<{ status: number; body: any; raw: string }>,
  ) => {
    try {
      const r = await fn();
      if (r.status >= 200 && r.status < 300) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(r.body ?? {}, null, 2) }],
        };
      }
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `${label} failed (HTTP ${r.status}): ${r.raw || '(no body)'}`,
          },
        ],
      };
    } catch (e: any) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `${label} threw: ${e?.message ?? String(e)}` }],
      };
    }
  };

  server.tool(
    'get_my_profile',
    'Return the signed-in Sariea user profile (name, phone, email, address, wallet points).',
    {},
    () => wrap('get_my_profile', () => sariea.getProfile(sarieaToken)),
  );

  server.tool(
    'list_categories',
    'List all top-level Sariea service categories the user can browse.',
    {},
    () => wrap('list_categories', () => sariea.listCategories()),
  );

  server.tool(
    'list_subcategories',
    'List subcategories under a Sariea category. Use list_categories first to discover category_id values.',
    { category_id: z.number().int().positive().describe('Parent category ID') },
    ({ category_id }) =>
      wrap('list_subcategories', () => sariea.listSubcategories(category_id)),
  );

  server.tool(
    'create_booking_request',
    'Create a new service request (bidding flow). Vendors will bid on the request and the user can later accept one.',
    {
      subcategory_id: z.number().int().positive().describe('Subcategory ID for the service needed'),
      description: z.string().min(5).describe('Plain-English description of what the user needs'),
      user_selected_price: z
        .number()
        .positive()
        .optional()
        .describe('Optional budget in SAR'),
      latitude: z.number().optional().describe('Service location latitude'),
      longitude: z.number().optional().describe('Service location longitude'),
      address: z.string().optional().describe('Plain-text service address'),
    },
    (args) =>
      wrap('create_booking_request', () =>
        sariea.createBiddingRequest(sarieaToken, args),
      ),
  );

  server.tool(
    'list_my_requests',
    'List the signed-in user’s open and past service requests.',
    {},
    () => wrap('list_my_requests', () => sariea.listMyBiddingRequests(sarieaToken)),
  );

  server.tool(
    'view_bids',
    'View all bids submitted by vendors on a specific service request.',
    { request_id: z.number().int().positive().describe('Bidding request ID') },
    ({ request_id }) =>
      wrap('view_bids', () => sariea.viewBids(sarieaToken, request_id)),
  );

  server.tool(
    'accept_bid',
    'Accept one specific vendor bid on a service request. Returns a checkout/payment URL the user should open in their browser to complete payment.',
    {
      request_id: z.number().int().positive(),
      bid_id: z.number().int().positive(),
    },
    ({ request_id, bid_id }) =>
      wrap('accept_bid', () => sariea.acceptBid(sarieaToken, request_id, bid_id)),
  );

  server.tool(
    'list_my_orders',
    'List the signed-in user’s past direct orders (the non-bidding flow — pre-priced services).',
    {},
    () => wrap('list_my_orders', () => sariea.listMyOrders(sarieaToken)),
  );

  return server;
}

// -----------------------------------------------------------------------
// MCP transport mounted at /mcp.
//
// Uses the SDK's WebStandardStreamableHTTPServerTransport so we can hand
// Hono's native Fetch Request straight in and return its Fetch Response —
// no Node IncomingMessage / ServerResponse bridge needed.
//
// One transport per session. Subsequent requests reuse the same one via
// the Mcp-Session-Id header.
// -----------------------------------------------------------------------
const transports = new Map<string, WebStandardStreamableHTTPServerTransport>();

function extractBearer(c: Context): string | null {
  const h = c.req.header('authorization') ?? c.req.header('Authorization');
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

function unauthorized(c: Context, msg = 'invalid_token') {
  c.header(
    'WWW-Authenticate',
    `Bearer realm="mcp", error="${msg}", resource="${c.req.url}"`,
  );
  return c.json({ error: msg }, 401);
}

export const mcpApp = new Hono();

mcpApp.all('/mcp', async (c) => {
  // 1. Validate bearer token issued by /oauth/token.
  const bearer = extractBearer(c);
  if (!bearer) return unauthorized(c, 'missing_token');
  const tok = lookupAccessToken(bearer);
  if (!tok) return unauthorized(c, 'invalid_token');

  // 2. Resolve or create the transport for this session.
  const sessionId = c.req.header('mcp-session-id') ?? undefined;
  let transport = sessionId ? transports.get(sessionId) : undefined;

  if (!transport) {
    if (c.req.method.toUpperCase() !== 'POST') {
      return c.json({ error: 'session not found — send InitializeRequest first' }, 404);
    }
    // Peek at the JSON body to confirm it's an InitializeRequest before
    // we open a new session. Clone the Request so the body is still
    // readable inside the SDK afterwards.
    const cloned = c.req.raw.clone();
    let parsed: any;
    try {
      parsed = await cloned.json();
    } catch {
      return c.json(
        { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null },
        400,
      );
    }
    if (!isInitializeRequest(parsed)) {
      return c.json(
        {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Initialize required to start session' },
          id: parsed?.id ?? null,
        },
        400,
      );
    }

    transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // No SSE — return JSON-RPC responses as plain JSON. Our tool
      // surface has no server-initiated notifications.
      enableJsonResponse: true,
      onsessioninitialized: (sid) => {
        transports.set(sid, transport!);
      },
    });
    transport.onclose = () => {
      if (transport!.sessionId) transports.delete(transport!.sessionId);
    };
    const server = buildServer(tok.sariea_token);
    await server.connect(transport);
  }

  // 3. Forward the request to the transport. The transport handles
  // body parsing, JSON-RPC dispatch, and response construction.
  return transport.handleRequest(c.req.raw);
});
