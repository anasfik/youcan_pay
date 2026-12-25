// Local demonstration only. No live payment, card handling, or fulfilment.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const products = Object.freeze({
  'demo-item': Object.freeze({ amount: 2500, currency: 'MAD' }),
});
const sandboxEndpoint = 'https://youcanpay.com/sandbox/api/tokenize';

export class CheckoutError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

// The provider's current Tokenize reference uses a string while the
// Payment Flow guide uses a token object. Normalize both; fail closed.
export function normalizeTokenResponse(json) {
  const token = typeof json?.token === 'string'
    ? json.token
    : json?.token?.id;
  if (json?.success === false || typeof token !== 'string' || !token.trim()
      || typeof json?.transaction_id !== 'string'
      || !json.transaction_id.trim()) {
    throw new CheckoutError('invalid_gateway_response', 502);
  }
  return { token, transactionId: json.transaction_id };
}

// This adapter is opt-in, sandbox-only, and never calls a payment/sale endpoint.
// The supplied private key stays inside this process.
export function createSandboxTokenizer({ privateKey, fetchImpl = globalThis.fetch } = {}) {
  if (typeof privateKey !== 'string' || !privateKey.startsWith('pri_sandbox_')
      || privateKey.length <= 'pri_sandbox_'.length) {
    throw new CheckoutError('sandbox_private_key_required');
  }
  return async ({ amount, currency, orderId }) => {
    if (!Number.isSafeInteger(amount) || amount <= 0 || typeof currency !== 'string'
        || !/^[A-Z]{3}$/.test(currency) || typeof orderId !== 'string' || !orderId.trim()) {
      throw new CheckoutError('invalid_token_request');
    }
    const body = new FormData();
    for (const [key, value] of Object.entries({
      pri_key: privateKey, order_id: orderId, amount, currency,
    })) {
      body.set(key, String(value));
    }
    try {
      const response = await fetchImpl(sandboxEndpoint, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new CheckoutError('sandbox_gateway_rejected', 502);
      return normalizeTokenResponse(await response.json());
    } catch (error) {
      if (error instanceof CheckoutError) throw error;
      // Do not return or log upstream error bodies, credentials, or token values.
      throw new CheckoutError('sandbox_gateway_unavailable', 502);
    }
  };
}

export async function mockTokenizer({ orderId }) {
  return {
    token: 'mock-token-' + orderId,
    transactionId: 'mock-transaction-' + orderId,
  };
}

export function createCheckoutService({ tokenizer = mockTokenizer, mode = 'mock' } = {}) {
  const orders = new Map();
  let inFlight = 0;
  async function checkout(body) {
    // Only an item identifier is accepted; totals always come from the server.
    if (!body || Array.isArray(body) || typeof body !== 'object'
        || Object.keys(body).length !== 1 || typeof body.sku !== 'string'
        || !Object.hasOwn(products, body.sku)) {
      throw new CheckoutError('invalid_sku');
    }
    if (orders.size + inFlight >= 100) throw new CheckoutError('demo_capacity_reached', 429);
    const orderId = randomUUID();
    const { amount, currency } = products[body.sku];
    inFlight++;
    try {
      const { token, transactionId } = await tokenizer({ amount, currency, orderId });
      // No status transition from browser or redirects; never fulfils a payment.
      orders.set(orderId, { orderId, transactionId, amount, currency, status: 'pending' });
      return { mode, orderId, amount, currency, status: 'pending', token };
    } finally {
      inFlight--;
    }
  }
  function orderStatus(id) {
    const order = orders.get(id);
    if (!order) throw new CheckoutError('order_not_found', 404);
    const { transactionId: _internal, ...publicOrder } = order;
    return publicOrder;
  }
  return { checkout, orderStatus };
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new CheckoutError('json_required', 415);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024) throw new CheckoutError('body_too_large', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CheckoutError('invalid_json');
  }
}

export function createCheckoutServer(service = createCheckoutService()) {
  const respond = (res, status, payload) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(payload));
  };
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/checkout') {
        respond(res, 201, await service.checkout(await readBody(req)));
      } else if (req.method === 'GET' && /^\/orders\/[0-9a-f-]{36}$/.test(url.pathname)) {
        respond(res, 200, service.orderStatus(url.pathname.split('/').at(-1)));
      } else {
        respond(res, 404, { error: 'route_not_found' });
      }
    } catch (error) {
      if (error instanceof CheckoutError) respond(res, error.status, { error: error.code });
      else respond(res, 500, { error: 'internal_error' });
    }
  });
}

// The CLI deliberately starts mock-only, even if environment credentials exist.
// Copying the sandbox adapter into a properly authenticated backend is a separate step.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createCheckoutServer().listen(8787, '127.0.0.1', () => {
    console.log('Local MOCK checkout running at http://127.0.0.1:8787');
  });
}
