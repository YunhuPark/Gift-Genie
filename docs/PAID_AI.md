# Paid AI deployment

Gemini routes run in one of two access modes, selected by the server-only `PUBLIC_DEMO` variable.

- **Operator mode (default)** — paid routes are restricted to trusted operators. The page includes an **AI 이용 권한** section: enter the operator access code there before using AI. It stays only in page memory, is sent as an Authorization bearer token, and is cleared on refresh or with the clear button. Do not distribute this shared code to an untrusted public audience; rotate it to revoke access. It is an access credential, separate from the provider API key.
- **Public demo mode (`PUBLIC_DEMO=true`)** — the operator code is not required and the code panel is hidden. Each visitor IP gets 3 recommendations per minute and 20 per day (`x-forwarded-for` first address, hashed before it reaches any key). The shared budget below still applies on top of the per-IP throttle, so a burst of visitors cannot drain the provider quota. When a limit or the budget store stops a request, the API answers with the deterministic fallback and `fallback: true` instead of an error, and the UI says the picks are not AI output.

Configure these **server-only** environment variables in the deployment secrets manager:

| Variable | Configuration |
| --- | --- |
| `GEMINI_API_KEY` | New provider credential; never commit it or send it to browsers |
| `PUBLIC_DEMO` | `true` opens the recommendation route to visitors under the per-IP throttle; leave unset for operator mode |
| `AI_ACCESS_TOKEN` | Cryptographically random operator access code of at least 32 characters (operator mode only) |
| `AI_REDIS_REST_URL` | HTTPS Redis REST endpoint supporting JSON-array commands and `EVAL` (for example a dedicated Upstash Redis database) |
| `AI_REDIS_REST_TOKEN` | Server-side Redis credential with EVAL, GET, INCRBY, INCR, EXPIRE, ZREMRANGEBYSCORE, ZCARD, ZADD, ZREM permissions |
| `AI_BUDGET_NAMESPACE` | Same 1–64 character letters/digits/underscore/hyphen namespace for every replica and route sharing the provider quota |
| `AI_DAILY_CALL_LIMIT` | Integer 1–1000, default 100 provider attempts per UTC day |

Never prefix any of these values with `NEXT_PUBLIC_`. Generate the operator code locally, store it as a server secret, and provide it privately to trusted operators. Use HTTPS and the same origin for frontend and API. A reverse proxy should reject excessive request bodies before forwarding them too. `PUBLIC_DEMO` is read when the page is built, so redeploy after changing it.

Use one persistent Redis database and namespace across all replicas and deployments sharing this budget. Losing or flushing its data resets counters, so restrict administrative access. The code fails closed with 503 if authentication configuration or Redis is missing/unavailable, 401 for missing/wrong access code, and 429 when a budget or concurrency limit is exhausted. Client identity and IP headers cannot allocate a new budget.

In public demo mode the same transaction also carries the visitor's minute and day counters (two extra keys, limits 3 and 20), returning distinct codes so the UI can explain the limit. If Redis is not configured at all in public demo mode, an in-process limiter applies the same per-IP and shared numbers; it only bounds a single warm serverless instance, so configure Redis for limits that hold across instances. If the budget store is unreachable in public demo mode the request falls back to that in-process limiter instead of failing the visitor; operator mode still fails closed.

One Lua transaction reserves the provider attempts before calling Gemini. It permits 10 requests per minute and 2 concurrent requests globally per namespace. A recommendation request is charged **one** attempt even though the model chain may try `gemini-3.5-flash-lite` and then `gemini-2.5-flash-lite`, so a quota-limited chain can make at most two provider calls for one charged attempt. Failed/uncertain provider calls remain charged; releasing a concurrency lease does not refund daily usage. Leases expire after 120 seconds, exceeding the bounded provider call chain. Provider requests time out after 12 seconds each and the chain stops at 25 seconds, inside the route's `maxDuration = 30`. This is an application attempt/token control, not a provider invoice guarantee: also configure billing alerts and provider quotas. Do not change namespace to evade the cap.

Without `GEMINI_API_KEY`, recommendation requests produce three deterministic useful suggestions without operator credentials, Redis, or network calls. The response sets `fallback: true` and the UI shows a banner instead of claiming AI output. Inputs are streamed with an 8 KiB byte limit; target/situation lengths and numeric budget are bounded.

Validation (no real provider calls):

```text
node --test tests/*.test.cjs
python -m pip install "fakeredis[lua]"
python tests/redis_budget_test.py
npm run build
```

The Python tests execute the production Lua in an embedded Lua engine with shared Redis semantics, including concurrent independent clients; they do not certify a particular hosted Redis service. Before enabling paid AI, test EVAL compatibility against your own isolated Redis database with synthetic requests. Never use live paid requests for regression testing.


## Operator emergency switch

Set the server-only `PAID_AI_ENABLED=false` in production and preview to stop paid
provider calls while shared Redis/operator configuration is incomplete. Gift
recommendations and travel currency rates keep their free fallback paths. Receipt
AI analysis returns 503 while disabled. Existing provider credentials are retained
and are never exposed to the browser. Redeploy after changing the environment.

Re-enable only after the shared Redis URL/token, common budget namespace and
operator token are configured and verified. Do not enable an unbudgeted deployment.
