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

### Built in S2 step 6 (`infra/modules/cron-scheduler`)

- **Lambda `travalbee-cron-invoker`**: Node 22, arm64, 128 MB, not in a VPC, source in `infra/modules/cron-scheduler/src/index.mjs`
  (unit tests: `node --test infra/modules/cron-scheduler/src/index.test.mjs`). Event `{"job":"cleanup"|"news"}`; any other
  value is rejected before a request is made. It reads `CRON_SECRET` from SSM at every run (no cache) using
  the SDK bundled with the runtime, sends `GET <BASE_URL>/api/cron/<job>` with the bearer header, and treats only `202` as
  success. Anything else throws, after one JSON log line `{"name":"cron_invoke","job","attempt","status","outcome"}` (never the
  secret or the header). `BASE_URL` is a plain environment variable: `https://staging.travalbee.com` before cutover,
  `https://travalbee.com` after (`var.cutover`).
- **Retry design**: one retry inside the Lambda, after 2 s, on a network error or `5xx` only (not `401` or other `4xx`). The
  schedule's retry policy and the Lambda's asynchronous-invoke retries are both set to 0, so a failing run is not repeated by
  three layers.
- **Timeout arithmetic (worst case)**: secret read 3 s + attempt 5 s + backoff 2 s + attempt 5 s = 15 s. Lambda timeout is
  **20 s** (5 s margin). The 5 s attempt timeout is generous because the app answers `202` in milliseconds. If you change one
  number, change the other (constants at the top of `index.mjs`, `timeout` in `main.tf`).
- **IAM**: the Lambda role may write only its own log group and call `ssm:GetParameter` on the `CRON_SECRET` parameter ARN.
  The parameter uses the default `aws/ssm` key, so no `kms:Decrypt` grant exists. The scheduler role (trusted by
  `scheduler.amazonaws.com`, `aws:SourceAccount`) may call `lambda:InvokeFunction` on this one function.
- **Schedules** (group `travalbee`, UTC, no flexible window): `travalbee-cron-cleanup` `cron(0 0 * * ? *)` and
  `travalbee-cron-news` `cron(30 5 * * ? *)`. Their `state` is `DISABLED` until `cutover = true`, because staging has no
  running tasks and the real database comes last. Enabling them is part of the cutover apply.
- **Alarms** (topic `travalbee-alarms`): `travalbee-cron-invoker-errors` (Lambda `Errors` >= 1 in 5 min). `travalbee-cron-news-missing`
  (no `cron_news_complete` line for 26 hours, using the new metric filter of the same name in the observability module)
  exists only when `alarm_on_cron_missing` is true (wired to `cutover`). No absence alarm for the cleanup job.
- The log group `/aws/lambda/travalbee-cron-invoker` is created by Terraform with 30-day retention.
