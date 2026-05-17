import 'dotenv/config';

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

function optional(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

export const config = {
  sarieaApiBase: optional('SARIEA_API_BASE', 'https://sariea.com/api').replace(/\/+$/, ''),
  oauthIssuer: optional('OAUTH_ISSUER', 'https://mcp.sariea.com').replace(/\/+$/, ''),
  cookieSecret: required('COOKIE_SECRET'),
  port: Number(optional('PORT', '5020')),
  dbPath: optional('DB_PATH', './data/store.db'),
  logLevel: optional('LOG_LEVEL', 'info'),
} as const;
