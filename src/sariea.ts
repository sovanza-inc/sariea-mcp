import { fetch } from 'undici';
import { config } from './config.js';

// Sariea's Laravel API uses Bearer api_token for authenticated routes
// and accepts a `token` query param for some legacy endpoints. We
// forward via the standard Authorization header.
//
// We use undici's fetch (not the global one) so it shares a dispatcher
// instance with our public-DNS resolver in net.ts. Node 22's built-in
// global fetch uses its OWN bundled undici copy — setGlobalDispatcher
// on the userland package wouldn't reach it.

async function call<T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  opts: { token?: string; body?: unknown; query?: Record<string, string | undefined> } = {},
): Promise<{ status: number; body: T | null; raw: string }> {
  const url = new URL(config.sarieaApiBase + path);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;

  const resp = await fetch(url, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const raw = await resp.text();
  let body: T | null = null;
  if (raw && (resp.headers.get('content-type') ?? '').includes('json')) {
    try {
      body = JSON.parse(raw) as T;
    } catch {
      body = null;
    }
  }
  return { status: resp.status, body, raw };
}

// ----- Unauthenticated OTP flow (used by the OAuth wrapper) -----

export async function sendOtp(phone: string) {
  return call<{ success: boolean; message?: string }>('POST', '/user/auth/send-otp', {
    body: { phone },
  });
}

export async function verifyOtp(phone: string, otp: string) {
  // Returns the user's Sariea api_token in `data.token` (Laravel shape).
  return call<{
    success: boolean;
    message?: string;
    data?: { token?: string; user?: unknown };
  }>('POST', '/user/auth/verify-otp', { body: { phone, otp } });
}

// ----- Authenticated tools (forward bearer token) -----

export async function getProfile(token: string) {
  return call('GET', '/user/profile', { token });
}

export async function listCategories() {
  return call('GET', '/public/categories');
}

export async function listSubcategories(categoryId: number) {
  return call('GET', `/public/subcategories/${categoryId}`);
}

export async function createBiddingRequest(
  token: string,
  body: {
    subcategory_id: number;
    description: string;
    user_selected_price?: number;
    latitude?: number;
    longitude?: number;
    address?: string;
  },
) {
  return call('POST', '/user/bidding/create', { token, body });
}

export async function listMyBiddingRequests(token: string) {
  return call('GET', '/user/bidding/my-requests', { token });
}

export async function viewBids(token: string, requestId: number) {
  return call('GET', `/user/bidding/my-requests/${requestId}/bids`, { token });
}

export async function acceptBid(token: string, requestId: number, bidId: number) {
  return call('POST', `/user/bidding/my-requests/${requestId}/accept-bid`, {
    token,
    body: { bid_id: bidId },
  });
}

export async function listMyOrders(token: string) {
  return call('GET', '/user/orders', { token });
}
