# Scheduled jobs (EventBridge Scheduler + Lambda invoker)

Both jobs are plain HTTPS GET requests to the running app. The app authenticates them with a shared secret, so
no AWS credentials are involved. Vercel Cron is gone; these schedules replace `vercel.json`.

EventBridge Scheduler cannot call an HTTPS endpoint (or an API destination) directly: its targets are AWS service
APIs, templated targets and universal SDK targets. Each schedule therefore invokes a **small Lambda function** (built
in S2, the "invoker") that sends the GET request with the secret and returns. Because the app answers `202` within
milliseconds (below), the Lambda finishes in seconds and needs a short timeout (for example 15 s) and little memory.

| Job | Endpoint | Schedule (UTC) | Cron expression (EventBridge Scheduler) | What it does |
|-----|----------|----------------|------------------------------------------|--------------|
| Cache cleanup | `GET https://travalbee.com/api/cron/cleanup` | Daily 00:00 | `cron(0 0 * * ? *)` | Deletes stale `PlaceCache` rows and old `StripeEvent` rows (in the background) |
| News ingest | `GET https://travalbee.com/api/cron/news` | Daily 05:30 | `cron(30 5 * * ? *)` | Ingests the official travel-advisory feeds (in the background). The `/news` pages are not revalidated: they render from the database per request and CloudFront's copy expires within an hour |

## Authentication

Every request must carry the header

```
Authorization: Bearer <CRON_SECRET>
```

`CRON_SECRET` is the same secret the app reads from its environment (`src/lib/cronAuth.ts` compares it in constant
time). Any other caller gets `401 {"error":"Unauthorized"}`. The invoker Lambda reads `CRON_SECRET` **from SSM
Parameter Store at run time** (`ssm:GetParameter` with decryption on `/travalbee/prod/CRON_SECRET`) and sends
`Authorization: Bearer <CRON_SECRET>`. It must **not** take the value from a Lambda environment variable: Terraform
generates the secret without storing it in state (write-only), so it cannot be passed to another resource.

## Notes for the infra step

- Call the public hostname (through CloudFront), not the ALB directly: the origin only accepts CloudFront.
  CloudFront must forward the `Authorization` header for `/api/*` (the origin request policy used for the app
  already does, since the API relies on it for Clerk). The Lambda needs outbound internet access (NAT or a public
  subnet), or run it outside a VPC.
- **Both endpoints answer `202` immediately and do the work in the background.** The news ingest takes about
  17 s, which is long for a Lambda that only has to start the job and for any HTTP client with a short timeout, and
  a synchronous endpoint would be reported as failed and retried while it was still running. The 202 keeps the
  invoker (and its bill) at a few seconds. The 202 body is `{"status":"started"}`, or `{"status":"already_running"}` if the previous run in the
  same task has not finished (a retry never starts a second ingest next to the first on that task: the flag lives in
  the route module of each task, not in a shared store, so two tasks could still each run one, which is harmless
  because both jobs are idempotent). A wrong or missing secret still gets `401`.
- The outcome is a log line, not the HTTP status: `{"name":"cron_news_complete","feeds":N,"added":N,"failed":N}`
  (level `warn` when `failed > 0`) and `{"name":"cron_cleanup_complete",...}`. A run that dies logs an `error`
  line with `where:"background"`. Alarm on the absence of the `cron_news_complete` line for 26 hours.
- A deploy's SIGTERM waits for a running job like any other background work (up to the drain budget).
- **Retry policy: 0 or 1 retries** (the schedule's retry policy, or one retry inside the Lambda). The jobs are idempotent and a `202` is the normal response, so
  a retry only matters if the request itself failed (network, `5xx` from CloudFront/ALB, no healthy task).
