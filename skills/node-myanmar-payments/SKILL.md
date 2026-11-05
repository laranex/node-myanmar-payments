---
name: node-myanmar-payments
description: >
  Integrate Myanmar payment gateways (KBZ Pay, Wave Pay, Wave Pay Mini App, AYA Pay, Yoma MMQR, CyberSource) in a Node.js or TypeScript app with @laranex/myanmar-payments.
license: MIT
metadata:
  author: Nay Thu Khant
---

# Node Myanmar Payments

## When to use

Use this skill when a Node.js or TypeScript app takes payments through KBZ Pay, Wave Pay, Wave Pay Mini App (a web page running inside the WavePay app), AYA Payment Gateway, Yoma MMQR or CyberSource. Start payments and verify callbacks with the package's typed API; never build gateway signatures by hand. In NestJS, use `@laranex/nestjs-myanmar-payments` instead; it wraps this package.

## Install

```bash
npm install @laranex/myanmar-payments
```

Requires Node.js 20+ and has no runtime dependencies (global `fetch`, `node:crypto`); it ships ESM and CommonJS with types. Import shared types from the root and each gateway from the root or its subpath: `@laranex/myanmar-payments/kbz-pay`, `/wave-pay`, `/wave-pay-mini-app`, `/aya-pay`, `/yoma-mmqr` and `/cyber-source`.

## Configure

`MyanmarPayments.fromEnv(process.env)` reads `KBZ_PAY_*`, `WAVE_PAY_*`, `WAVE_PAY_MINI_APP_*`, `AYA_PAY_*`, `YOMA_MMQR_*` and `CYBER_SOURCE_*` plus `MYANMAR_PAYMENTS_HTTP_TIMEOUT` (the same variables as the PHP, Go and Python SDKs). Every setting of a gateway you use is required and has no default, except the HTTP timeout `timeoutSeconds` / `MYANMAR_PAYMENTS_HTTP_TIMEOUT` (seconds, for every gateway except CyberSource), which defaults to 30 (`DEFAULT_TIMEOUT_SECONDS`); an explicit value must be a whole number greater than 0. That includes the credentials, the URLs (`KBZ_PAY_BASE_URL`, `KBZ_PAY_PWA_BASE_REDIRECT_URL`, `WAVE_PAY_BASE_URL`, `WAVE_PAY_BASE_REDIRECT_URL`, `WAVE_PAY_MINI_APP_BASE_URL`, `AYA_PAY_BASE_URL`, `YOMA_MMQR_BASE_URL`, `CYBER_SOURCE_BASE_URL`: production's or the gateway's UAT ones; the config classes' `PRODUCTION_*` constants name production's), the time to live (`KBZ_PAY_TIME_TO_LIVE_IN_MINUTES`, KBZ's `timeToLiveMinutes`, 1 to 120; `WAVE_PAY_TIME_TO_LIVE_IN_SECONDS`, Wave's `timeToLiveSeconds`, greater than 0; a payment's `timeToLiveMinutes` / `timeToLiveSeconds` overrides them), `YOMA_MMQR_WEBHOOK_SECRET` (Yoma's `webhookSecret`; every Yoma callback must carry it in `X-Webhook-Secret`), `WAVE_PAY_MERCHANT_NAME`, `YOMA_MMQR_API_VERSION` (e.g. `v1rc`) and Wave Pay Mini App's `WAVE_PAY_MINI_APP_CLIENT_ID`, `WAVE_PAY_MINI_APP_CLIENT_SECRET`, `WAVE_PAY_MINI_APP_MINI_APP_ID` and `WAVE_PAY_MINI_APP_SECRET_KEY`. Wave Pay requests payments at `WAVE_PAY_BASE_URL`'s `/payment` and sends the customer to `WAVE_PAY_BASE_REDIRECT_URL`'s `/authenticate`.

```ts
import { MyanmarPayments } from '@laranex/myanmar-payments';

const payments = MyanmarPayments.fromEnv(process.env); // create once, share across requests
const kbz = payments.kbzPay(); // also wavePay(), wavePayMiniApp(), ayaPay(), yomaMmqr(), cyberSource()
```

- Or build one gateway: `new KbzPay(new KbzPayConfig({ appId, appKey, merchantCode, apiUrl, pwaUrl, timeToLiveMinutes }))`, `KbzPay.fromEnv()` or `new KbzPay(KbzPayConfig.fromEnv(process.env))`.
- Or pass the settings directly: gateways and `new MyanmarPayments({ kbzPay: { appId, appKey, merchantCode, apiUrl, pwaUrl, timeToLiveMinutes } })` take config objects or plain option objects; whole-number settings also take text such as `'30'`, and text settings also take a safe integer (`merchantCode: 200123`; floats and booleans count as missing).
- To merge your own options with the environment per key, spread `KbzPayConfig.optionsFromEnv(process.env)` (also on `WavePayConfig`, `WavePayMiniAppConfig`, `AyaPayConfig`, `YomaMmqrConfig` and `CyberSourceConfig`): it returns the options `fromEnv()` reads without validating them, leaving unset or blank variables out, e.g. `new KbzPayConfig({ ...KbzPayConfig.optionsFromEnv(process.env), appId } as KbzPayConfigOptions)` (the constructor still validates every setting).
- Options (second argument): `{ httpClient, fetch }`. Without `httpClient`, the gateway uses `fetch` with the config's `timeoutSeconds`; a client you pass keeps its own timeout. Yoma, Wave Pay Mini App and the facade also take `tokenCache` (any `TokenCache`, default `MemoryTokenCache`; back it with Redis when you run several processes).
- A missing or blank setting throws `ConfigurationError` (`gateway`, `key`), e.g. `The wave_pay configuration is missing [base_redirect_url].`; a time setting that is not a whole number from 1 to 2147483647 throws it too. Settings are checked in a fixed order: the required strings, then the time to live, then the timeout. Only ASCII whitespace is trimmed (a no-break space is kept).

## Use

### Amounts

Amounts are `Amount.kyat(1000)`, `Amount.parse('1000.50')` or a whole `number`/`bigint`; never a float such as `10.5`. Only KBZ Pay (up to 2 decimals) and CyberSource accept decimals; Wave Pay, Wave Pay Mini App, AYA and Yoma take whole kyat. Invalid data throws `InvalidPaymentDataError` with `errors` per field (a negative amount included: `The amount field must not be negative.`), before any request is sent. Length limits count characters, not bytes, so Burmese text gets the full limit. URLs must be valid absolute http or https URLs by PHP's `FILTER_VALIDATE_URL` rules (printable ASCII, an ASCII host name or bracketed IPv6, a port up to 65535). Compare a gateway's amount by value with `amount.equals(callback.amount)`.

### Start a payment

Each gateway takes a data object (`KbzPayPaymentData`, `WavePayPaymentData` with `WavePayItem`s, `WavePayMiniAppPaymentData` with `WavePayMiniAppItem`s, `AyaPayPaymentData` with an `AyaPayMethod`, `YomaMmqrPaymentData`, `CyberSourcePaymentData` with a `CyberSourceTransactionType`) and returns a typed result:

```ts
import { Amount } from '@laranex/myanmar-payments';

const payment = await kbz.pwa({
  orderId: 'ORDER_1',
  amount: Amount.kyat(1000),
  callbackUrl: 'https://shop.test/payments/kbz/callback',
});
res.writeHead(302, { Location: payment.url }).end();
```

- `RedirectPayment` (`url`) from `kbz.pwa(data)` and `wave.initiate(data)`. Wave's `orderId` and `merchantReferenceId` take only letters, digits, `_` and `-` (at most 100 characters); `callbackUrl`, `returnUrl` and `description` take at most 255. Wave fills `data.merchantReferenceId` when empty; store it. Pass `merchantName` or `timeToLiveSeconds` in Wave's payment data to override the configured `WAVE_PAY_MERCHANT_NAME` or `WAVE_PAY_TIME_TO_LIVE_IN_SECONDS` for that one payment (the merchant name setting stays required), and `additionalField3` to `additionalField5` (at most 50 characters each) for extra information Wave echoes in the callback.
- `FormPayment` from `aya.initiate(data)` and `cyberSource.hostedCheckout(data)` (CyberSource Secure Acceptance Hosted Checkout; no network call): send `payment.toHtml()` as an auto-submitting page (`payment.toHtml(nonce)` adds a CSP nonce to its inline script), or render `action`, `fields` and `enctype` yourself. CyberSource's `orderId` takes at most 40 characters; an unset `returnUrl` or `cancelUrl` is left out of the form, so your Secure Acceptance profile's own pages apply.
- `QrPayment` from `kbz.qr(data)` (encode `qrString`) and `yoma.initiate(data)` (`qrImageDataUri()`, `expiresAt`, `reference`). A Yoma QR lives `YomaMmqr.QR_LIFETIME_SECONDS` (120); renew it with `yoma.renewQr(orderId)`.
- `AppPayment` from `kbz.app(data)`: `res.json(payment)` sends `orderId`, `orderInfo`, `sign` and `signType` to your mobile app.
- `MiniAppPayment` from `miniApp.payment(data)` (no network call): `res.json(payment)` (or `payment.toJsonString()`, which keeps every digit of amounts above `Number.MAX_SAFE_INTEGER` on any Node.js version) sends your mini app page exactly Wave's object (`amount`, `miniAppID`, `merchantRefID`, `orderID`, `callBackUrl`, `hashValue`, `items`), which it passes unchanged to `WaveJsSDK.paymentModule.makePayment(payload)`.

Wave Pay Mini App runs your web page inside the WavePay app. Your server gives the page `await miniApp.accessToken()` (cached; the page calls `WaveJsSDK.authModule.loginWithAccessToken(token)`; never request the token from the browser, it needs the client secret), then signs the payment:

```ts
const miniApp = payments.wavePayMiniApp();
const payment = miniApp.payment({
  orderId: 'ORDER_1',
  callbackUrl: 'https://shop.test/payments/wave-pay-mini-app/callback',
  items: [{ name: 'Ticket', amount: 5000 }], // amount defaults to the items' sum
});
res.json(payment); // the page calls WaveJsSDK.paymentModule.makePayment(payload)
```

`merchantReferenceId` is generated when empty (32 hex characters) and written back to the data object; store it with the order.

AYA needs a channel: `await aya.services()` lists `AyaPayService` entries (`key`, `supports(method)`), then `aya.initiate({ orderId: 'ORDER123', amount: 1000, channel: 'kbz_pay', method: AyaPayMethod.Qr })`. AYA's `orderId`, `description` and `userRefs` must not contain `:`. Every network method takes `{ signal }` as its last argument.

CyberSource has no payment defaults: pass `currency` (e.g. `'MMK'`), `transactionType` (e.g. `CyberSourceTransactionType.Sale`) and `locale` (e.g. `'en-us'`) on every `cyberSource.hostedCheckout(data)`.

### Handle the callback

Build a `CallbackRequest` from the raw request, verify it, then reply:

```ts
import { CallbackRequest, SignatureVerificationError } from '@laranex/myanmar-payments';

const request = await CallbackRequest.fromNodeRequest(req); // or fromWebRequest(request)
try {
  const callback = kbz.handleCallback(request);
  if (callback.isSuccessful()) {
    // compare callback.amount with the order, then fulfill callback.orderId once
  }
  callback.acknowledgement.send(res); // or return callback.acknowledgement.toResponse()
} catch (error) {
  if (!(error instanceof SignatureVerificationError)) throw error;
  res.writeHead(400).end('invalid signature');
}
```

- Give the package the raw body: in Express use `express.raw({ type: '*/*' })` on the callback route; in Fastify keep the body as a string (`parseAs: 'string'`) and build `CallbackRequest.from({ body, headers, query })`.
- `fromNodeRequest` and `fromWebRequest` read at most 64 KiB (`MAX_CALLBACK_BODY_BYTES`; change it with `{ maxBodyBytes }`); a larger body throws a `PaymentError`.
- Yoma signs only `orderNumber` and `status`, so its callback has no `amount`: match `orderNumber` to your stored order (its QR was generated for the stored amount) and, to confirm, call `yoma.status(reference)` with that order's QR reference (`refLabel`). The status result has no amount either, so trust your stored amount.
- `SignatureVerificationError` covers both a bad signature (`... verification failed.`) and a signed callback with malformed values (`... is malformed.`); answer both with a 400.
- Check AYA's browser return with `aya.verifyRedirect(request)`. AYA sends `tranId` only for a successful payment, so `callback.gatewayReference` may be undefined for a failed or pending one.
- Wave Pay Mini App callbacks carry neither the mini app id nor the callback URL, so pass the callback URL the payment was signed with: `miniApp.handleCallback(request, 'https://shop.test/payments/wave-pay-mini-app/callback')`. `successful` is `successful`, `processing` is `pending`, `failed` is `failed`; `merchantRefId` is in `callback.raw`. Wave expects an empty 200.
- For production, store the verified callback, acknowledge immediately, then process it once in the background.

### Check status and handle errors

- `kbz.status(orderId)`, `aya.status(orderId)` and `yoma.status(reference)` return `PaymentStatusResult` with `status` and `isSuccessful()`. Wave Pay, Wave Pay Mini App and CyberSource have no status API.
- Statuses: `PaymentStatus.Successful`, `Pending`, `Failed`, `Canceled`, `Expired`, `Unknown`; `PaymentStatus.isFinal(status)`.
- Redirects are never followed: a 3xx response is a failure like any other non-2xx one.
- Gateway failures throw `ApiError` (`gatewayCode`, `gatewayMessage`, `httpStatus`, `raw`; network errors and aborts are the `cause`). All errors extend `PaymentError`.

## Test your app

- Pass a fake `fetch` in the options: `new KbzPay(config, { fetch: async () => new Response('{"Response":{...}}') })`.
- Replay a stored callback with `CallbackRequest.fromJson(payload, headers)` or `CallbackRequest.from({ body, headers, query })`; it is still signature-checked.
- To test your own fulfillment code, build `new PaymentCallback({ orderId: 'ORDER_1', status: 'successful', gatewayStatus: 'PAY_SUCCESS' })` yourself.

## Avoid

- Fulfilling orders from return pages or query strings; fulfill only from a verified callback or a status check.
- Treating `pending` or `unknown` as paid.
- Passing floats or `Number(price)` as amounts; use `Amount.parse()`.
- Building the `CallbackRequest` from `req.body` parsed by `express.json()` instead of the raw body.
- Requesting the Wave Pay Mini App access token or computing its hash in the browser (both need secrets).
- Reusing a Wave `merchantReferenceId`, or calling Yoma `initiate()` twice for one order (use `renewQr()`).
- Opening a KBZ Pay PWA link outside a phone with the KBZ Pay app.
