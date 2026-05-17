import { Hono } from 'hono';
import { setCookie, getCookie } from 'hono/cookie';
import { createHash } from 'node:crypto';
import { config } from './config.js';
import {
  registerClient,
  findClient,
  createLoginSession,
  getLoginSession,
  attachPhone,
  attachSarieaToken,
  issueAuthCode,
  consumeAuthCode,
  issueAccessToken,
} from './store.js';
import { sendOtp, verifyOtp } from './sariea.js';

export const oauth = new Hono();

// -----------------------------------------------------------------------
// Discovery: .well-known/oauth-authorization-server
//
// ChatGPT (and other MCP clients) fetch this first to learn where the
// authorize/token endpoints live and which features we support.
// -----------------------------------------------------------------------
oauth.get('/.well-known/oauth-authorization-server', (c) =>
  c.json({
    issuer: config.oauthIssuer,
    authorization_endpoint: `${config.oauthIssuer}/oauth/authorize`,
    token_endpoint: `${config.oauthIssuer}/oauth/token`,
    registration_endpoint: `${config.oauthIssuer}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['mcp'],
  }),
);

// Protected-resource discovery — points back at the same authorization
// server. ChatGPT looks at this on the MCP endpoint's host.
oauth.get('/.well-known/oauth-protected-resource', (c) =>
  c.json({
    resource: config.oauthIssuer,
    authorization_servers: [config.oauthIssuer],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
  }),
);

// -----------------------------------------------------------------------
// Dynamic client registration (RFC 7591) — ChatGPT auto-registers.
// -----------------------------------------------------------------------
oauth.post('/oauth/register', async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid_client_metadata' }, 400);
  }
  const redirect_uris: string[] = body.redirect_uris ?? [];
  if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
    return c.json({ error: 'invalid_redirect_uri' }, 400);
  }
  const client = registerClient({
    client_name: typeof body.client_name === 'string' ? body.client_name : 'mcp-client',
    redirect_uris,
    grant_types: Array.isArray(body.grant_types) ? body.grant_types : undefined,
  });
  return c.json(
    {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: client.grant_types,
      token_endpoint_auth_method: client.token_endpoint_auth_method,
    },
    201,
  );
});

// -----------------------------------------------------------------------
// /oauth/authorize — start the auth-code flow.
//
// We don't auto-redirect; we render a phone-OTP form. The MCP client
// (ChatGPT) opens this URL in the user's browser, the user authenticates
// via phone + OTP (calling Sariea's existing endpoints), and we redirect
// back to redirect_uri with a one-time code.
// -----------------------------------------------------------------------
oauth.get('/oauth/authorize', (c) => {
  const q = c.req.query();
  const client_id = q.client_id;
  const redirect_uri = q.redirect_uri;
  const response_type = q.response_type;
  if (response_type !== 'code') return c.text('unsupported response_type', 400);
  if (!client_id || !redirect_uri) return c.text('missing client_id / redirect_uri', 400);

  const client = findClient(client_id);
  if (!client) return c.text('unknown client_id', 400);
  if (!client.redirect_uris.includes(redirect_uri)) {
    return c.text('redirect_uri not registered for this client', 400);
  }

  // PKCE — require S256 if supplied (ChatGPT always supplies it).
  if (q.code_challenge && q.code_challenge_method !== 'S256') {
    return c.text('only S256 PKCE supported', 400);
  }

  const sid = createLoginSession({
    client_id,
    redirect_uri,
    state: q.state,
    code_challenge: q.code_challenge,
    code_challenge_method: q.code_challenge_method,
    scope: q.scope,
  });

  setCookie(c, 'mcp_sid', sid, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 15 * 60,
  });

  return c.html(phonePage());
});

// Step 1: receive phone number, ask Sariea to send an OTP.
oauth.post('/oauth/authorize/phone', async (c) => {
  const sid = getCookie(c, 'mcp_sid');
  if (!sid) return c.text('session expired — restart the login from ChatGPT', 400);
  const session = getLoginSession(sid);
  if (!session) return c.text('session not found', 400);

  const form = await c.req.parseBody();
  const phone = String(form.phone ?? '').trim();
  if (!phone) return c.html(phonePage('Please enter a phone number.'));

  const r = await sendOtp(phone);
  if (r.status >= 400) {
    const msg = (r.body as any)?.message ?? `Sariea returned ${r.status}`;
    return c.html(phonePage(`Could not send OTP: ${msg}`));
  }
  attachPhone(sid, phone);
  return c.html(otpPage(phone));
});

// Step 2: receive OTP, verify with Sariea, mint our authorization code.
oauth.post('/oauth/authorize/otp', async (c) => {
  const sid = getCookie(c, 'mcp_sid');
  if (!sid) return c.text('session expired', 400);
  const session = getLoginSession(sid);
  if (!session || !session.phone) return c.text('phone step not completed', 400);

  const form = await c.req.parseBody();
  const otp = String(form.otp ?? '').trim();
  if (!otp) return c.html(otpPage(session.phone, 'Please enter the code.'));

  const r = await verifyOtp(session.phone, otp);
  const sarieaToken = (r.body as any)?.data?.token;
  if (r.status >= 400 || !sarieaToken) {
    const msg = (r.body as any)?.message ?? `Verification failed (HTTP ${r.status})`;
    return c.html(otpPage(session.phone, msg));
  }
  attachSarieaToken(sid, sarieaToken);
  const code = issueAuthCode(sid);

  const url = new URL(session.redirect_uri);
  url.searchParams.set('code', code);
  if (session.state) url.searchParams.set('state', session.state);
  return c.redirect(url.toString());
});

// -----------------------------------------------------------------------
// /oauth/token — exchange auth code for access token.
// -----------------------------------------------------------------------
oauth.post('/oauth/token', async (c) => {
  const form = await c.req.parseBody();
  const grant_type = String(form.grant_type ?? '');
  if (grant_type !== 'authorization_code') {
    return c.json({ error: 'unsupported_grant_type' }, 400);
  }
  const code = String(form.code ?? '');
  const code_verifier = form.code_verifier ? String(form.code_verifier) : null;
  const client_id = String(form.client_id ?? '');

  const session = consumeAuthCode(code);
  if (!session) return c.json({ error: 'invalid_grant' }, 400);
  if (session.client_id !== client_id) {
    return c.json({ error: 'invalid_client' }, 400);
  }
  if (!session.sariea_token || !session.phone) {
    return c.json({ error: 'invalid_grant', error_description: 'login incomplete' }, 400);
  }
  // PKCE verification
  if (session.code_challenge) {
    if (!code_verifier) return c.json({ error: 'invalid_request' }, 400);
    const challenge = base64url(createHash('sha256').update(code_verifier).digest());
    if (challenge !== session.code_challenge) {
      return c.json({ error: 'invalid_grant', error_description: 'pkce mismatch' }, 400);
    }
  }

  const tok = issueAccessToken({
    client_id: session.client_id,
    sariea_token: session.sariea_token,
    phone: session.phone,
    scope: session.scope,
  });

  return c.json({
    access_token: tok.token,
    token_type: 'Bearer',
    expires_in: Math.floor((tok.expires_at - Date.now()) / 1000),
    scope: tok.scope ?? 'mcp',
  });
});

// ----- helpers -----

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pageShell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,Inter,sans-serif;background:#fafafa;color:#111;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
  .card{background:#fff;padding:2rem;border-radius:14px;box-shadow:0 4px 24px rgba(0,0,0,.06);max-width:380px;width:90%}
  h1{margin:0 0 .5rem;font-size:1.25rem}
  p{color:#555;margin:.25rem 0 1.25rem;font-size:.95rem}
  label{display:block;font-size:.85rem;color:#333;margin-bottom:.35rem}
  input{width:100%;padding:.7rem .8rem;font-size:1rem;border:1px solid #ddd;border-radius:8px;box-sizing:border-box;font-family:inherit}
  input:focus{outline:none;border-color:#000}
  button{margin-top:1rem;width:100%;padding:.75rem;background:#000;color:#fff;border:none;border-radius:8px;font-size:1rem;cursor:pointer;font-weight:500}
  button:hover{opacity:.9}
  .err{background:#fff1f0;color:#cf1322;border:1px solid #ffccc7;padding:.6rem .8rem;border-radius:8px;margin-bottom:1rem;font-size:.88rem}
  .brand{font-size:.78rem;color:#888;text-align:center;margin-top:1rem}
</style></head><body><div class="card">${body}<div class="brand">sariea.com</div></div></body></html>`;
}

function phonePage(err?: string): string {
  return pageShell(
    'Sign in to Sariea',
    `<h1>Sign in to Sariea</h1>
     <p>Continue to authorise the ChatGPT connector. We will text you a one-time code.</p>
     ${err ? `<div class="err">${escapeHtml(err)}</div>` : ''}
     <form method="post" action="/oauth/authorize/phone">
       <label for="phone">Phone number</label>
       <input id="phone" name="phone" type="tel" autocomplete="tel" placeholder="+9665XXXXXXXX" required />
       <button type="submit">Send code</button>
     </form>`,
  );
}

function otpPage(phone: string, err?: string): string {
  return pageShell(
    'Enter the code',
    `<h1>Enter the code</h1>
     <p>We sent a code to <strong>${escapeHtml(phone)}</strong>. Enter it below to finish signing in.</p>
     ${err ? `<div class="err">${escapeHtml(err)}</div>` : ''}
     <form method="post" action="/oauth/authorize/otp">
       <label for="otp">One-time code</label>
       <input id="otp" name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" required />
       <button type="submit">Continue</button>
     </form>`,
  );
}
