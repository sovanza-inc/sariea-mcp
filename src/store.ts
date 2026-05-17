import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,            -- JSON array
    grant_types TEXT NOT NULL,              -- JSON array
    token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
    created_at INTEGER NOT NULL
  );

  -- The login_session row tracks state between /authorize -> phone form
  -- -> OTP form -> code issuance. The "code" column is populated only
  -- after successful OTP verification.
  CREATE TABLE IF NOT EXISTS login_sessions (
    sid TEXT PRIMARY KEY,                   -- opaque cookie-bound id
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    state TEXT,
    code_challenge TEXT,                    -- PKCE
    code_challenge_method TEXT,             -- PKCE (S256 only)
    scope TEXT,
    phone TEXT,                             -- captured at step 1
    sariea_token TEXT,                      -- captured at step 2 (post-OTP)
    auth_code TEXT,                         -- issued at step 3
    auth_code_expires_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_login_auth_code
    ON login_sessions(auth_code) WHERE auth_code IS NOT NULL;

  -- Access tokens issued to ChatGPT (or any MCP client). Each maps back
  -- to a Sariea api_token retrieved during the OAuth login flow.
  CREATE TABLE IF NOT EXISTS access_tokens (
    token TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    sariea_token TEXT NOT NULL,
    phone TEXT NOT NULL,
    scope TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const now = () => Date.now();

// ----- OAuth clients (dynamic registration) -----

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: string;
}

export function registerClient(input: {
  client_name: string;
  redirect_uris: string[];
  grant_types?: string[];
}): OAuthClient {
  const client_id = `mcp_${randomBytes(16).toString('hex')}`;
  const grant_types = input.grant_types ?? ['authorization_code', 'refresh_token'];
  db.prepare(
    `INSERT INTO oauth_clients
     (client_id, client_name, redirect_uris, grant_types, token_endpoint_auth_method, created_at)
     VALUES (?, ?, ?, ?, 'none', ?)`,
  ).run(
    client_id,
    input.client_name,
    JSON.stringify(input.redirect_uris),
    JSON.stringify(grant_types),
    now(),
  );
  return {
    client_id,
    client_name: input.client_name,
    redirect_uris: input.redirect_uris,
    grant_types,
    token_endpoint_auth_method: 'none',
  };
}

export function findClient(client_id: string): OAuthClient | null {
  const row = db
    .prepare(`SELECT * FROM oauth_clients WHERE client_id = ?`)
    .get(client_id) as
    | {
        client_id: string;
        client_name: string;
        redirect_uris: string;
        grant_types: string;
        token_endpoint_auth_method: string;
      }
    | undefined;
  if (!row) return null;
  return {
    client_id: row.client_id,
    client_name: row.client_name,
    redirect_uris: JSON.parse(row.redirect_uris),
    grant_types: JSON.parse(row.grant_types),
    token_endpoint_auth_method: row.token_endpoint_auth_method,
  };
}

// ----- Login session state -----

export interface LoginSession {
  sid: string;
  client_id: string;
  redirect_uri: string;
  state: string | null;
  code_challenge: string | null;
  code_challenge_method: string | null;
  scope: string | null;
  phone: string | null;
  sariea_token: string | null;
  auth_code: string | null;
  auth_code_expires_at: number | null;
  created_at: number;
}

export function createLoginSession(input: {
  client_id: string;
  redirect_uri: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
}): string {
  const sid = randomBytes(24).toString('hex');
  db.prepare(
    `INSERT INTO login_sessions
     (sid, client_id, redirect_uri, state, code_challenge, code_challenge_method, scope, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sid,
    input.client_id,
    input.redirect_uri,
    input.state ?? null,
    input.code_challenge ?? null,
    input.code_challenge_method ?? null,
    input.scope ?? null,
    now(),
  );
  return sid;
}

export function getLoginSession(sid: string): LoginSession | null {
  return (db.prepare(`SELECT * FROM login_sessions WHERE sid = ?`).get(sid) as
    | LoginSession
    | undefined) ?? null;
}

export function attachPhone(sid: string, phone: string): void {
  db.prepare(`UPDATE login_sessions SET phone = ? WHERE sid = ?`).run(phone, sid);
}

export function attachSarieaToken(sid: string, sariea_token: string): void {
  db.prepare(`UPDATE login_sessions SET sariea_token = ? WHERE sid = ?`).run(
    sariea_token,
    sid,
  );
}

export function issueAuthCode(sid: string): string {
  const code = randomBytes(32).toString('hex');
  const expires_at = now() + 10 * 60 * 1000; // 10 min
  db.prepare(
    `UPDATE login_sessions SET auth_code = ?, auth_code_expires_at = ? WHERE sid = ?`,
  ).run(code, expires_at, sid);
  return code;
}

export function consumeAuthCode(code: string): LoginSession | null {
  const row = db
    .prepare(`SELECT * FROM login_sessions WHERE auth_code = ?`)
    .get(code) as LoginSession | undefined;
  if (!row) return null;
  // Single-use: clear the code immediately.
  db.prepare(`UPDATE login_sessions SET auth_code = NULL WHERE sid = ?`).run(row.sid);
  if (row.auth_code_expires_at && row.auth_code_expires_at < now()) return null;
  return row;
}

// ----- Access tokens issued to MCP clients -----

export interface AccessToken {
  token: string;
  client_id: string;
  sariea_token: string;
  phone: string;
  scope: string | null;
  expires_at: number;
}

export function issueAccessToken(input: {
  client_id: string;
  sariea_token: string;
  phone: string;
  scope?: string | null;
  ttl_seconds?: number;
}): AccessToken {
  const token = randomBytes(40).toString('hex');
  const ttl = input.ttl_seconds ?? 60 * 60 * 24 * 30; // 30d default
  const expires_at = now() + ttl * 1000;
  db.prepare(
    `INSERT INTO access_tokens
     (token, client_id, sariea_token, phone, scope, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(token, input.client_id, input.sariea_token, input.phone, input.scope ?? null, expires_at, now());
  return {
    token,
    client_id: input.client_id,
    sariea_token: input.sariea_token,
    phone: input.phone,
    scope: input.scope ?? null,
    expires_at,
  };
}

export function lookupAccessToken(token: string): AccessToken | null {
  const row = db.prepare(`SELECT * FROM access_tokens WHERE token = ?`).get(token) as
    | AccessToken
    | undefined;
  if (!row) return null;
  if (row.expires_at < now()) return null;
  return row;
}

export function revokeAccessToken(token: string): void {
  db.prepare(`DELETE FROM access_tokens WHERE token = ?`).run(token);
}
