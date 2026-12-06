# Razorpay Automated Test Report

**Date:** 2026-12-05  
**Repository:** `sup193/fishing-bid`

## Summary

The existing Razorpay implementation passed the final isolated backend and browser test runs. No production payment-code defect was reproduced. The tests use fake credentials, a temporary local JSON database, Nock-stubbed Razorpay SDK requests, and a mocked Checkout script; **no real Razorpay account, Test Mode transaction, production database, or financial transaction was used**.

The repository does not use Firebase. Its backend uses Supabase/PostgreSQL in production and a local JSON adapter for isolated tests. Firebase emulator or Firebase payment-record validation therefore does not apply to this codebase.

## Test totals

| Test group | Executed | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| Full backend suite | 119 | 119 | 0 | 0 |
| Playwright payment browser specs | 6 | 6 | 0 | 0 |
| **Final unique automated test cases** | **125** | **125** | **0** | **0** |

The focused Razorpay/payment API file was also run separately: **14/14 passed**. Those cases are included in the full backend total and are not added a second time above.

Additional checks:

- Client ESLint: passed.
- Client production build: passed.
- `git diff --check`: passed.
- Client/mobile scan for Razorpay key secrets, webhook secrets, or live key prefixes: no matches.

## Coverage and results

### Backend and persistence

The backend tests exercise Express routes with an isolated temporary database and Nock-blocked external network calls. Coverage includes:

- Razorpay order creation, including server-calculated paise amount and INR currency; a client-supplied amount does not control the charge.
- Missing authentication, wrong role, invalid order selectors, cross-buyer order access, unavailable listings, and duplicate payment attempts.
- Payment signature acceptance/rejection, incorrect application/Razorpay order IDs, wrong gateway order/amount/currency, duplicate verification, and payment status ownership.
- Gateway order-creation failure and payment-lookup network failure; neither marks an order paid.
- A fixed-price purchase through order creation and verification, including persisted payment/order/listing status.
- Auction winner/loser authorization, cancelled/expired auctions, duplicate checkout, and winning amount validation.
- A controlled auction integration flow: two buyer bids through the API, settlement to the higher bidder in the temporary database, winner order generation, Razorpay verification, and paid order/payment assertions.
- Raw-body webhook signatures, malformed signed payloads, `payment.captured`, `payment.failed`, `order.paid` lookup/reconciliation, duplicate delivery, amount mismatch, and a stale failed event after a successful payment.
- Stored payment order/buyer IDs, gateway order/payment IDs, amount, and final status in the local test database.

The test database is created in a temporary directory and removed after the suite. No live Supabase project was contacted.

### Checkout browser tests

All six Playwright cases passed on alternate ports because the configured default web port was occupied:

- Existing payment spec: Razorpay Checkout opens with the expected order amount; the UI only confirms after the mocked verification response; a refresh displays the paid transaction from the mocked history endpoint.
- New Razorpay state cases: confirmed failure and retry, Checkout dismissal without marking payment successful, verification rejection with pending-status fallback, and repeated Pay Now submissions creating only one attempt.
- Existing UPI QR/admin-verification regression scenario also passed.

Checkout JavaScript and API responses were mocked in the browser tests. Backend behavior is tested separately against the real Express routes with mocked Razorpay HTTP responses; the browser cases do not represent a live gateway transaction.

## Security checks

- Server tests verify HMAC signatures for payment callbacks and raw-body webhooks.
- Tests confirm a browser callback alone cannot set payment status to paid; rejected verification remains pending.
- Buyer ownership and buyer-role restrictions are tested on payment creation, verification/status access, and order access.
- Client-provided amounts are ignored in favor of order/listing data; gateway-returned order/payment amount and currency are checked.
- Status responses do not include the Razorpay key secret. The static scan found no Razorpay secrets, webhook secrets, or live-key prefixes in client/mobile source.
- Test credentials are fixtures only; no production credentials were read or used.

## Bugs found and fixed during validation

No runtime Razorpay/payment bug was reproduced. Validation initially exposed test-only issues, which were corrected and rerun successfully:

1. A Playwright locator matched both the dialog close icon and its Close action; it now selects the exact action.
2. The duplicate-submit test initially targeted a modal class added only after payment initialization; it now targets the open checkout form.
3. The live-auction test initially assumed local JSON rows contained an `id`; the adapter stores IDs as object keys, so the assertion now checks the stored key.

The payment implementation itself was not changed during this testing task.

## Remaining gaps and limitations

- **Firebase:** This repository has no Firebase Realtime Database integration. Firebase emulator testing and Firebase record verification were not possible; production storage is Supabase/PostgreSQL.
- **Live services:** No real Razorpay Test Mode API call or payment was made. Razorpay SDK HTTP requests were stubbed, and the browser Checkout script was mocked.
- **Production database:** Supabase migrations and production persistence were not exercised. Apply the documented migrations before deployment and validate in a non-production Supabase project.
- **Browser-to-backend journey:** Browser checkout lifecycle tests mock payment API responses; backend API tests independently exercise payment persistence and verification. There is not a single Playwright case that connects the browser to the test API for the entire Razorpay transaction.
- **Auction browser UI:** Auction bidding, settlement, winner payment authorization, and payment persistence are covered through the backend API integration test, not a full browser auction-payment scenario.
- **Native mobile:** Expo native Razorpay checkout is unsupported; web Checkout tests do not validate native mobile payment.
- **Port:** Playwright used `5175` (web), `5011` (API), `5002` (mobile API), and `8082` (mobile web) because default web port `5174` was occupied.

## Changed test files

- `server/test/paymentApi.test.js` — expanded isolated Razorpay API, webhook, and live-auction-to-payment assertions.
- `client/e2e/payment.web.spec.js` — added payment-history refresh assertion.
- `client/e2e/razorpay.states.web.spec.js` — new mocked Checkout failure, cancellation, verification, retry, and duplicate-submit cases.

## Reproduction commands (Windows PowerShell)

```powershell
Push-Location server
npm test
Pop-Location

Push-Location client
npm run lint
npm run build
Pop-Location

$env:E2E_WEB_PORT='5175'
$env:E2E_API_PORT='5011'
$env:E2E_MOBILE_API_PORT='5002'
$env:E2E_MOBILE_WEB_PORT='8082'
Push-Location client
npm run test:e2e -- payment.web.spec.js
npm run test:e2e -- razorpay.states.web.spec.js
Pop-Location
```
