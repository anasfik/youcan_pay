import test from 'node:test';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import {
  CheckoutError, createCheckoutServer, createCheckoutService, createSandboxTokenizer, normalizeTokenResponse,
} from './server.mjs';

test('accept both documented token response shapes', () => {
  assert.deepEqual(normalizeTokenResponse({
    token: 'sandbox-token', transaction_id: 'example-id',
  }), { token: 'sandbox-token', transactionId: 'example-id' });
  assert.deepEqual(normalizeTokenResponse({
    token: { id: 'sandbox-token' }, transaction_id: 'example-id',
  }), { token: 'sandbox-token', transactionId: 'example-id' });
  assert.throws(() => normalizeTokenResponse({ token: {} }), CheckoutError);
  assert.throws(() => normalizeTokenResponse({ success: false, token: 'test-token', transaction_id: 'id' }), CheckoutError);
  assert.throws(() => normalizeTokenResponse({ token: '', transaction_id: 'example-id' }), CheckoutError);
});

test('backend controls amount and returns only a pending checkout', async () => {
  let providerInput;
  const service = createCheckoutService({ tokenizer: async (input) => {
    providerInput = input;
    return { token: 'mock-token', transactionId: 'internal-id' };
  } });
  const result = await service.checkout({ sku: 'demo-item' });
  assert.deepEqual(providerInput, { amount: 2500, currency: 'MAD', orderId: result.orderId });
  assert.equal(result.mode, 'mock');
  assert.equal(result.status, 'pending');
  assert.equal(result.token, 'mock-token');
  assert.deepEqual(service.orderStatus(result.orderId), {
    orderId: result.orderId, amount: 2500, currency: 'MAD', status: 'pending',
  });
  await assert.rejects(service.checkout({ sku: 'demo-item', amount: 1 }), CheckoutError);
  await assert.rejects(service.checkout({ sku: 'demo-item', card: {} }), CheckoutError);
  await assert.rejects(service.checkout({ sku: '__proto__' }), CheckoutError);
  assert.throws(() => service.orderStatus('missing'), CheckoutError);
});

test('sandbox adapter sends documented server-side parameters to sandbox only', async () => {
  let captured;
  const tokenize = createSandboxTokenizer({
    privateKey: 'pri_sandbox_DEMO_NOT_A_KEY',
    fetchImpl: async (url, request) => {
      captured = { url, method: request.method, redirect: request.redirect,
        headers: request.headers, body: Object.fromEntries(request.body) };
      return { ok: true, json: async () => ({ token: { id: 'test-token' },
        transaction_id: 'test-transaction' }) };
    },
  });
  const result = await tokenize({ amount: 2500, currency: 'MAD', orderId: 'order-1' });
  assert.equal(captured.url, 'https://youcanpay.com/sandbox/api/tokenize');
  assert.equal(captured.method, 'POST');
  assert.equal(captured.redirect, 'error');
  assert.equal(captured.headers.Accept, 'application/json');
  assert.deepEqual(captured.body, { pri_key: 'pri_sandbox_DEMO_NOT_A_KEY',
    order_id: 'order-1', amount: '2500', currency: 'MAD' });
  assert.deepEqual(result, { token: 'test-token', transactionId: 'test-transaction' });
  assert.throws(() => createSandboxTokenizer({ privateKey: 'pri_LIVE_NOT_A_KEY' }), CheckoutError);
  await assert.rejects(tokenize({ amount: 1.5, currency: 'MAD', orderId: 'order-1' }), { code: 'invalid_token_request' });
});

test('gateway errors fail closed with no raw payload or private key in error', async () => {
  const args = { amount: 2500, currency: 'MAD', orderId: 'order-1' };
  const key = 'pri_sandbox_DEMO_NOT_A_KEY';
  const make = (fetchImpl) => createSandboxTokenizer({ privateKey: key, fetchImpl });
  await assert.rejects(make(async () => ({ ok: false }))(args),
    { code: 'sandbox_gateway_rejected' });
  await assert.rejects(make(async () => ({ ok: true, json: async () => ({}) }))(args),
    { code: 'invalid_gateway_response' });
  await assert.rejects(make(async () => { throw Error(key); })(args),
    { message: 'sandbox_gateway_unavailable' });
  assert.throws(() => createSandboxTokenizer({}), { code: 'sandbox_private_key_required' });
});

test('concurrent and sequential orders stay distinct and never become paid', async () => {
  const service = createCheckoutService();
  const a = await service.checkout({ sku: 'demo-item' });
  const b = await service.checkout({ sku: 'demo-item' });
  assert.notEqual(a.orderId, b.orderId);
  assert.equal(service.orderStatus(a.orderId).status, 'pending');
  assert.equal(service.orderStatus(b.orderId).status, 'pending');
  assert.ok(a.token.startsWith('mock-token-'));
  assert.equal(b.mode, 'mock');
});

test('HTTP handler exposes pending status only and rejects untrusted price input', async () => {
  const server = createCheckoutServer();
  const handler = server.listeners('request')[0];
  async function request(method, url, data, contentType = 'application/json') {
    const req = Readable.from(data == null ? [] : [Buffer.from(data)]);
    Object.assign(req, { method, url, headers: { 'content-type': contentType } });
    let status, headers, payload;
    const res = { writeHead(s, h) { status = s; headers = h; },
      end(data) { payload = JSON.parse(data); } };
    await handler(req, res);
    return { status, headers, payload };
  }
  const created = await request('POST', '/checkout', JSON.stringify({ sku: 'demo-item' }));
  assert.equal(created.status, 201);
  assert.equal(created.headers['Cache-Control'], 'no-store');
  assert.equal(created.payload.status, 'pending');
  const order = await request('GET', '/orders/' + created.payload.orderId);
  assert.equal(order.status, 200);
  assert.equal(order.payload.status, 'pending');
  assert.ok(!Object.hasOwn(order.payload, 'token'));
  const invalid = await request('POST', '/checkout', '{"sku":"demo-item","amount":1}');
  assert.equal(invalid.status, 400);
  const wrongType = await request('POST', '/checkout', 'hello', 'text/plain');
  assert.equal(wrongType.status, 415);
  assert.equal((await request('POST', '/checkout', 'not json')).status, 400);
  assert.equal((await request('POST', '/checkout', 'x'.repeat(1025))).status, 413);
  assert.equal((await request('POST', '/confirm', '{}')).status, 404);
});
