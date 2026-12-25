# Server-side checkout design (mock-first)

This standalone **Node.js 22+ example** illustrates the backend/client boundary proposed in [issue #1](https://github.com/anasfik/youcan_pay/issues/1). It is not a production payment server and does not fulfil orders. The demo starts in mock mode; it never connects to YouCan Pay, renders a card form, or charges anything. The existing `youcan_pay` package depends on Flutter, so it cannot be imported by a plain Dart server as-is.

## Run the offline checks and local demo

From this directory:

```sh
node --test server.test.mjs
node server.mjs
```

In another terminal:

```sh
curl -X POST http://127.0.0.1:8787/checkout \
  -H 'Content-Type: application/json' \
  -d '{"sku":"demo-item"}'
# Copy the returned orderId to read the status.
curl http://127.0.0.1:8787/orders/ORDER_ID
```

The server derives the price (25.00 MAD / 2500 minor units) from its catalog, creates an order, and returns an opaque mock token. The order stays `pending`; it cannot be marked paid by a browser or a client. No credentials are required. The local loopback-only demo is in-memory, unauthenticated and intentionally bounded to 100 orders. Do not expose it through a public tunnel or deploy it.

## Flutter use case

A mobile checkout flow should call a merchant-controlled backend after the user selects a product. Example response from the mock endpoint:

```json
{
  "mode": "mock",
  "orderId": "generated-id",
  "amount": 2500,
  "currency": "MAD",
  "status": "pending",
  "token": "mock-token-generated-id"
}
```

For a local Flutter desktop prototype with the package's existing `http` dependency, the client call is:

```dart
import 'dart:convert';
import 'package:http/http.dart' as http;

Future<String> createDemoOrder(Uri backend) async {
  final response = await http.post(
    backend.resolve('/checkout'),
    headers: {'Content-Type': 'application/json'},
    body: jsonEncode({'sku': 'demo-item'}),
  );
  if (response.statusCode != 201) throw StateError('Checkout unavailable');
  final data = jsonDecode(response.body) as Map<String, dynamic>;
  if (data['mode'] != 'mock' || data['status'] != 'pending') {
    throw StateError('Unexpected response');
  }
  return data['orderId'] as String;
}
```

The UI can present a pending order and refresh `GET /orders/:id`. It should neither collect raw card data nor simulate a successful payment. This Dart snippet is illustrative and has not been compiled in this review. The loopback address is for a local desktop prototype; mobile emulators or devices need an appropriate debug-only backend setup. Do not enable cleartext requests or weaken transport security in a production app.

## Current official YouCan Pay flow (verified 2026-12-25)

The [payment-flow guide](https://docs.youcan.shop/youcan-pay/payment-flow) and [Tokenize reference](https://docs.youcan.shop/youcan-pay/payment/tokenize), updated 2026-12-22, describe a server request to mint a payment token. The sandbox base path is different from the live path.

- Server-side sandbox tokenization: POST `https://youcanpay.com/sandbox/api/tokenize`, sending private key (`pri_key`), order ID (`order_id`), integer amount in minor units and currency. The example adapter in `server.mjs` is opt-in, only accepts a sandbox key and sends the documented form fields; the CLI never activates it. The documented response includes a transaction ID and token, but its token shape differs across the two guides (string vs object with an ID). The adapter accepts either shape with strict validation. Do not test with credentials committed in source.
- Browser or webview: the provider's [yp.js guide](https://docs.youcan.shop/youcan-pay/yp-js/getting-started) documents mounting a payment element with a public key and the token, then explicitly calling `confirm()` on a user action. Use a merchant-controlled HTTPS page and the supported provider component, not a homemade card form, client-side private key, or payment token in a URL. In mobile, confirm provider webview/3DS behavior in the sandbox before promoting support.
- Sandbox keys and public key must correspond to the same environment. See [Sandbox & Testing](https://docs.youcan.shop/youcan-pay/yp-js/sandbox); use test cards only. The example does not mount the form or attempt any test transaction.
- Verification is separate: [API v2 authentication](https://docs.youcan.shop/youcan-pay/authentication) says v2 accepts live private keys (Basic authentication with empty password) or a suitable OAuth token, but rejects sandbox private keys. Do not assume a sandbox v2 transaction retrieval endpoint exists. [Transaction details](https://docs.youcan.shop/youcan-pay/transactions/object) describes `GET /api/v2/transactions/{transaction_id}` and the transaction's status, mode, amount and order ID. Only trust an independently fetched, matching paid transaction with the expected environment, currency, amount and stored transaction/order identifiers. Do not infer paid from a success redirect or JavaScript callback. The reference uses a decimal money object for v2 transaction amounts, unlike tokenization's integer minor units: use exact decimal conversion, not floating point. For converted payments, verify original currency/amount as the provider's payment flow describes; fail closed if the evidence is not available.

## Production implementation checklist (not delivered here)

1. Split pure-Dart backend API code from Flutter-dependent UI, preserving backwards compatibility. Keep merchant secrets in server configuration/secrets storage and never include them in distributed mobile builds. Prefer a scoped OAuth token when supported for read-only transaction retrieval.
2. Add authenticated order creation using a server-owned catalog, persistent storage, an idempotency policy, limits, and a reconciliation path for timeouts or duplicate submissions. Do not blindly retry tokenization: the docs reviewed here do not establish provider-side idempotency.
3. Use a supported, sandbox-tested provider-hosted form via an HTTPS merchant page and safe app return handling. Add explicit cancellation, error, and 3DS paths without storing card numbers, CVV, or logging payment tokens/credentials.
4. Implement a webhook receiver following [YouCan Pay webhooks](https://docs.youcan.shop/youcan-pay/webhooks): verify the raw body against the `X-YOUCANPAY-SIGNATURE` HMAC-SHA256 hex digest with constant-time comparison, validate environment, deduplicate event IDs, then independently retrieve and reconcile the transaction. Handle retries, mismatches, pending/refunded/canceled states and replay. Return a successful HTTP response only after safe durable acceptance. Do not fulfil directly from the webhook payload alone.
5. Validate official sandbox behavior (no bank contact, no real card), including success, declined, canceled, 3DS, timeout, invalid signature, replay, price tampering and mismatched callback. Document what cannot be tested without merchant-owned sandbox credentials and a suitable HTTPS test host.
6. Review old 1.x operations against the current public documentation and label or retire unverified legacy functionality; review integration security and applicable payment compliance obligations. Do not publish a release or claim full coverage without tests.

## Verification status

Offline test coverage includes the two documented token response forms, the sandbox request contract with an injected fake fetch, secret-safe gateway failures, server-owned prices, unique pending orders, and HTTP routing/validation through a mocked request/response. No network request to the provider or actual card flow was tested. The mocked HTTP handler uses real Node routing/stream processing but no listening socket in tests. The example intentionally cannot mark an order paid.
