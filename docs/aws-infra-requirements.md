# AWS infrastructure requirements

What the application code assumes from the AWS side. Everything here is an acceptance criterion for the S2
(stack and verification) checklist; none of it is enforced by the app itself. Terraform lives under `infra/`.

## Infra acceptance criteria

### Origin lock and client IP (rate limits depend on this)

- The ALB security group allows inbound **443 only**, **only from the CloudFront origin-facing managed prefix list**
  (`com.amazonaws.global.cloudfront.origin-facing`). One rule: the prefix list counts as one rule per entry
  against the security group's 60-rule quota, so a second rule (port 80) would exceed it. The origin protocol
  is **HTTPS only** and the ALB has **no port-80 listener** that forwards to the app.
- CloudFront adds a secret header `X-Origin-Verify: <random secret from Secrets Manager>` to every origin request;
  the ALB listener rules forward only requests carrying it and answer everything else with a fixed 403. Rotate it
  with a two-value overlap.
- **Every behaviour** must use an origin request policy that sends the viewer's `CloudFront-Viewer-Address`:
  the managed policy **`AllViewerAndCloudFrontHeaders-2022-06`** (or an explicit header list that includes
  `CloudFront-Viewer-Address`, `Host`, `Authorization` and the cookies and query string the behaviour needs).
  CloudFront then **overwrites** any `CloudFront-Viewer-Address` a client sends with the real viewer address.
  A behaviour whose origin request policy does not forward the header sends **none at all** (a viewer-supplied
  value is not passed through by CloudFront, but the real one is missing too), and the app, which trusts that
  header as the client IP in production (`src/lib/ratelimit.ts`; it ignores `X-Forwarded-For`), then fails closed:
  every guest request is rejected (guest itineraries, support form) and it logs a `client_ip_missing` warning
  (alarm on it, below).
  **S2 verification step:** from a machine with a known public IP, send
  `curl -H 'CloudFront-Viewer-Address: 203.0.113.99:1234' https://travalbee.com/api/...` through CloudFront on one
  rate-limited route per behaviour type and confirm in the logs or the Upstash keys (`travalbee:events:*`,
  `travalbee:photo:*`) that the key is the machine's real IP, not `203.0.113.99`.
- The **ALB origin protocol is HTTPS only** (CloudFront origin protocol policy `https-only`, ALB listener on 443
  with an ACM certificate, no HTTP listener rule that forwards). Sign-in redirects depend on
  `X-Forwarded-Proto: https`, and the app sends HSTS; a plain-HTTP hop would also expose `Authorization`.
- `ALLOW_UNTRUSTED_CLIENT_IP` must **never** be set in a deployed task definition. It exists only so a local
  `docker run` can create guest itineraries without CloudFront. The app logs `untrusted_client_ip_enabled` at
  startup if it is set while `NODE_ENV=production`; alarm on that too.

### CloudFront behaviours and caching

Order matters (most specific path pattern first). The table describes the **cache key** (what CloudFront uses to
tell two requests apart). Unless a row says otherwise the cache key has no cookies and no query string. This is
separate from the **origin request policy**, which decides what is sent to the origin and is
`AllViewerAndCloudFrontHeaders-2022-06` on every behaviour (see above): cookies, query string and viewer headers
reach the app even when they are not part of the cache key.

| Path pattern | Cache | Cache key and notes |
|--------------|-------|---------------------|
| `/_next/static/*` | long TTL (1 year max), honour origin `Cache-Control` (`public, max-age=31536000, immutable`) | URL only. Hashed, immutable assets |
| `/_next/image*` | honour origin `Cache-Control` (the optimiser sends `max-age` and `Vary: Accept`) | cache key = **query strings `url`, `w`, `q`** + **`Accept` header**. Without `Accept` in the key a browser that cannot show AVIF/WebP is served a cached AVIF/WebP |
| `/how-it-works.mp4` | min TTL 1 day, max 1 year | URL only. The 9.9 MB video is fetched with byte ranges (Safari, seeking): `Range` must reach the origin through the **origin request policy** (`AllViewerAndCloudFrontHeaders-2022-06` already forwards it) but stays **out of the cache key**; CloudFront serves ranges from a cached full object itself. Turn response compression off for video |
| `/country-photos/*`, `/flags/*`, `/sample/*`, `/icon-*.png`, `/apple-icon.png`, `/icon.png`, `/favicon.ico`, other files under `public/` | min TTL 1 day, default 1 day, max 1 year | URL only. These files are not hashed, so a changed file takes up to a day to reach visitors (invalidate the path after a deploy that changes one) |
| `/sw.js` (service worker) | **min TTL 0, max TTL 300 s**; the origin sends `Cache-Control: public, max-age=0, must-revalidate` for `/sw.js` (rule in `next.config.mjs`) | A stale service worker keeps stale pages alive on every phone, so keep this short. Precache entries are hashed and safe |
| `/news`, `/news/*` | honour origin `Cache-Control` (`public, s-maxage=3600, stale-while-revalidate=86400, stale-if-error=86400`), min TTL 0 | **Chosen option: cache the HTML, with the Next.js RSC request headers in the cache key.** Cache key = headers **`RSC`, `Next-Router-Prefetch`, `Next-Router-State-Tree`, `Next-Url`** + a **query-string whitelist of exactly `topic` and `country`** (`/news?topic=` filters the page; the legacy `?country=` redirects to the country page), no cookies. Every other query parameter must be ignored by the cache key (drop unknown parameters rather than "include all"), otherwise `?x=1`, `?x=2`, ... create unlimited cache entries and each one is a database render. The app sets the header only on responses to requests that carry neither `RSC` nor `Next-Router-Prefetch` (`next.config.mjs`), but a cache without those headers in its key could still serve a cached HTML document to a client-side navigation that asked for the RSC payload (or the reverse). If the cache policy cannot include them, **do not cache `/news` at all** (caching disabled): that is the safe fallback and only costs database reads. Responses must carry no `Set-Cookie` (check before enabling). Database failures answer **500** without being cached (`src/app/news/error.tsx`); set the distribution's custom error response for 5xx to caching **off or 0 s** for these paths (the default 10 s is also acceptable) |
| `/sitemap.xml` | cache policy with **minimum TTL 3600 s** | Next hard-codes this route's `Cache-Control` to `public, max-age=0, must-revalidate`, so the app cannot ask for caching; the minimum TTL does |
| `/api/photo`, `/api/staticmap` | honour origin `Cache-Control` (they send their own long public caching, which saves billed Google calls) | cache key must include the **whole query string** (`ref` selects the photo; `m` and the other parameters select the map). `GET`/`HEAD` only; the app rate-limits by IP only on cache misses |
| `/api/*` (everything else) | caching disabled, all HTTP methods | forward `Authorization`, cookies, query string. The app sends `Cache-Control: private, no-store` |
| everything else | caching disabled | These pages are per-user (signed-in state). Forward cookies and query string |

- **Terraform (`modules/cloudfront`, S2 step 4).** The table above is implemented as one custom cache policy per row
  (`travalbee-<row>`; `/_next/static/*` uses the managed `CachingOptimized`, `/api/*` and the default the managed
  `CachingDisabled`). The unhashed files of the `public/` row are the `public_file_paths` variable (`/country-photos/*`,
  `/flags/*`, `/sample/*`, `/icon-*.png`, `/apple-icon.png`, `/icon.png`, `/favicon*`, `/bee*.png`,
  `/how-it-works-poster.jpg`); a new unhashed file with another name needs a pattern there, otherwise it is simply not
  cached. `/news` caching can be switched off with the module variable `cache_news = false`. **Before cutover, check
  that `/news` carries no `Set-Cookie`** (`curl -sI https://staging.travalbee.com/news`): CloudFront stores
  response cookies with a cached object. Before cutover the distribution serves only `staging.travalbee.com`
  (aliases are gated on the root variable `cutover`).
- **`www` redirect.** A CloudFront Function on viewer-request of **every** behaviour (`modules/cloudfront/www-redirect.js`)
  answers `Host: www.travalbee.com` with a 301 to `https://travalbee.com`, keeping path and query. It runs before the
  cache lookup, so nothing is cached per host and the request never reaches the ALB or the app. A new behaviour must
  carry the association too.
- **Forwarded Host and the ALB certificate.** The origin request policy forwards the viewer's `Host`, and AWS then
  requires the origin to present a certificate that matches the viewer host, not only the origin domain name. The ALB
  therefore also carries a certificate for the viewer host names (`cert_viewer_hosts`, attached to the listener,
  selected by SNI) next to the `origin.travalbee.com` one. `www` is on the CloudFront certificate only: it is
  redirected at the edge, so the ALB never sees that host.
- **Authorization must be forwarded for `/api/cron/*`** (the schedules send `Authorization: Bearer <CRON_SECRET>`).
- **HSTS:** the app already sends `Strict-Transport-Security: max-age=63072000; includeSubDomains`. The CloudFront
  response headers policy must not add a second one.
- Response/idle timeouts: the itinerary stream runs up to about 290 s. **S2 must set the origin response timeout
  explicitly to 60 s** on the distribution's origin (and the origin keep-alive timeout explicitly too, 60 s or
  less); do not rely on a default. The response timeout is a gap timeout between bytes, not a total, and the app
  writes a heartbeat line every 15 s, so the stream is never silent for more than 15 s. Verify the allowed
  values and quotas against the current CloudFront documentation when setting them (raising a value above its
  default needs a quota increase). Checked on 2026-12-14: the documented range is 1 to 120 s for the response
  timeout (default 30 s) and 1 to 300 s for the keep-alive timeout (default 5 s), and this account's Service Quotas
  already show 120 and 300, so 60 s needs no increase. No response completion timeout is set (it is a total and
  would cut the 290 s stream). The **ALB idle timeout
  must be at least 330 s** (it also counts silent gaps; the heartbeat covers this too). The container sets Node's
  keep-alive to 335 s (`KEEP_ALIVE_TIMEOUT=335000`, Dockerfile), which must stay above the ALB idle timeout,
  otherwise the ALB reuses connections Node has just closed and returns intermittent 502s. (The CloudFront origin
  keep-alive timeout is a separate setting and is not the reason for the 335 s.)
- The app drops a client that has not sent its request headers within 15 s, or the whole request within 30 s
  (`src/preload/server-preload.cjs`); responses and idle keep-alive connections are not affected (verified with
  `scripts/verify-server-timeouts.mjs`: a 290 s response with pings and a 200 s idle reuse both work).

### ECS and the load balancer

- **`stopTimeout` = 120 s** (the Fargate maximum), and **ALB target group `deregistration_delay` = 120 s**.
- **What happens when ECS stops a task (deploy, scale-in, `StopTask`).** AWS documents the order
  (ECS task lifecycle and connection draining): ECS first **deregisters the task from the target group**
  (the task is `DEACTIVATING`; the ALB sends it no new requests but keeps its existing connections open for up to
  `deregistration_delay`, and finishes at once if nothing is open). Only then does ECS send **SIGTERM**, and
  `stopTimeout` counts from the SIGTERM. So the worst case for one task is about `deregistration_delay` +
  `stopTimeout`, 120 s + 120 s, and a rolling deploy lasts up to about four minutes longer than the start of the
  new tasks whenever generations are in flight (an idle task is gone much sooner).
- **Why 120 s for the delay.** A generation runs up to about 290 s, longer than the whole shutdown allows. During
  the delay the ALB lets an open itinerary stream carry on; a stream still open when the delay ends is **cut by the
  ALB**. The client recovers by polling: generation is server-owned, so the task keeps working until SIGTERM and the
  app's drain (SIGTERM to exit takes at most 115 s; with the default 10 s grace the drain itself is 99 s, below) and the
  browser picks the result up from the database. 120 s gives a stream its
  best chance to finish on its own connection; a shorter delay would cut streams for no gain.
- **App side, on SIGTERM:** the app keeps serving for **`SHUTDOWN_GRACE_MS`** (default 10 s), then waits for in-flight
  itinerary generations, then fails and refunds any that remain (5 s), then flushes for 1 s and exits. The total is
  held at 115 s whatever the grace is (drain budget = 115 s - grace - 5 s - 1 s; with the default grace of 10 s:
  grace 10 s + drain 99 s + refund 5 s + flush 1 s = 115 s), so it always ends inside `stopTimeout`. For an ECS-initiated stop the ALB has already stopped routing by the time SIGTERM arrives, so the
  grace is only a **safety net for SIGTERMs that do not come through the deregistration path** (a Spot
  interruption, `docker stop`, a manual signal, a task whose target registration lags). It is not tied to
  `deregistration_delay`. It also means an idle task takes about the grace period to stop; set
  `SHUTDOWN_GRACE_MS=0` if that matters for deploy speed.
- **ECS does not use the Dockerfile `HEALTHCHECK`.** The task definition must define its own `healthCheck`
  (container-level) with the same command, `node -e "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"`
  (the image has no `curl`), for example interval 30 s, timeout 5 s, retries 3, start period 20 s.
- Target group health check (and the container health check above): `GET /api/health` (liveness, no dependencies, 200).
  Do not point the ALB health check at `/api/ready`: a database outage must not restart healthy tasks.
- `/api/ready` (database `SELECT 1`) is for diagnostics and deployment gates only. It is public in the app, so
  **block it with an ALB listener rule**: priority 5 answers `/api/ready` with a fixed 404 (Terraform `alb` module),
  ahead of the rule that forwards verified requests. The ALB security group admits only CloudFront, so a caller inside
  the VPC cannot reach the ALB at all; the **deployment gate runs inside the container through ECS Exec**:
  `node -e "fetch('http://127.0.0.1:3000/api/ready').then(r=>process.exit(r.ok?0:1))"` (the image has no `curl`).
  That needs no security group rule, but the service needs `enableExecuteCommand` and the task role the `ssmmessages`
  permissions (both set). The rule stays as defence in depth against CloudFront forwarding the path (the catch-all
  `/api/*` behaviour does, so a missing CloudFront behaviour is not a control).
- Run at least two tasks across two AZs (launch runs one, to save cost: raise `min_capacity` to 2 for failover); `HOSTNAME=0.0.0.0`, port 3000.
- **Names (Terraform `ecs-service`).** Cluster `travalbee`, service and task family `travalbee-app`, container `app`, log
  group `/ecs/travalbee-app` (30 days), roles `travalbee-task-execution` and `travalbee-task`. Container Insights is
  off (billed per metric). The service is created with `desired_count` 0 and autoscaling minimum 0 (no image
  exists yet). Terraform ignores `desired_count` and the task
  definition afterwards (autoscaling and CI own them). The root filesystem is writable: Next writes `.next/cache`,
  needs `/tmp`, and the ECS Exec agent writes there too. The task definition keeps old revisions (`skip_destroy`).
  **Changes made in Terraform to the task definition (environment, secrets, roles, cpu) reach the running service only
  through a CI deploy that clones the family's latest revision, or a manual `aws ecs update-service`**, because the
  service ignores `task_definition`. `BEDROCK_MODEL_ID` is set in the container from the same variable as the task
  role's IAM policy (default `us.anthropic.claude-sonnet-4-6`, equal to the default in `src/lib/llm.ts`).
- **Rotating `ORIGIN_VERIFY`** (two applies). 1) Read the old value from SSM (`/travalbee/prod/ORIGIN_VERIFY`), then
  apply with `-replace=module.secrets.random_password.origin_verify -var origin_verify_previous=<old value>`: the new
  value goes to SSM and to the CloudFront header, and the ALB rule accepts new and old. 2) Wait until the CloudFront
  distribution is Deployed (edges still sending the old value are accepted), then apply again without the variable.
  The value passed with `-var` also lands in state, which is acceptable: state already holds `ORIGIN_VERIFY`.
- **Public IP:** tasks run in public subnets with no NAT, so the service's `network_configuration` **must set
  `assign_public_ip = true`** (the default is `DISABLED`, and the subnet's `map_public_ip_on_launch` does not apply to
  Fargate ENIs). Without it the ECR image pull (and every outbound call) through the internet gateway fails.
  A public IPv4 address on Fargate is billed hourly (about $0.005 per task per hour).

### Cutover checklist

The step-by-step commands, expected plans, checks and undo are in the **Cutover runbook** in `infra/README.md`.

- [ ] Production secrets set; Maps key referrer and Turnstile hostname include `travalbee.com`.
- [ ] Stage 1 applied (`cutover = false`): wildcard gone, `www` is CAA only, CloudFront certificate includes `www`;
      `staging` and `auth` still work.
- [ ] GitHub variable `NEXT_PUBLIC_APP_URL = https://travalbee.com`, redeployed.
- [ ] `cutover` default flipped to `true` in `infra/envs/prod/main.tf` and merged.
- [ ] ECS desired count 2 (both this and the autoscaling minimum are needed: target tracking scales an idle service
      down to its minimum), then stage 2 applied straight away.
- [ ] Verified: apex served by AWS, `www` answers 301 with path and query, two running tasks, schedules `ENABLED`,
      ALB deletion protection on, `terraform plan` shows no changes.

### WAF, connection limits and request bodies

**Terraform (`modules/waf`, scope CLOUDFRONT, us-east-1).** Default allow. In order: AWS IP reputation list, rate rules
(per IP over 5 minutes: `/api/events` 300, `/api/itinerary-stream` 20, `/api/auth/sign-up` 10 (priority 22),
`/api/auth/` 300 (priority 25), `/api/support` 10, all paths 2,000; the numbers are module variables), AWS Known Bad Inputs, AWS Common with `SizeRestrictions_BODY` overridden to Count
(it blocks bodies over 8 KB, while the save action legitimately posts up to 1 MiB and CloudFront WAF sees only
the first 16 KB). `SizeRestrictions_QUERYSTRING` blocks (query strings over 2 KB get a 403). Metrics and sampled requests are on for
every rule; there is no WAF logging yet. The body
`SizeConstraint` and `Content-Length` digit rules described below are **not** built: they are an extra layer over the in-app
guard, and the 7-digit rule would need care because a 1 MiB save is 1,048,576 bytes (7 digits).

- Rate-based rule for `/api/events`, for example 300 requests per 5 minutes per IP (the app allows 60 per
  minute and silently drops the rest, so this is a backstop for floods).
- **Request bodies are bounded in the app, not by WAF.** `src/preload/server-preload.cjs` (loaded before Next, see the
  Dockerfile CMD) limits what the server will buffer, because Next reads a whole body into memory before any
  middleware or route can refuse it (one unauthenticated 1 GB POST OOM-kills a 2 GB task):
  - **per path**. Only paths that need a big body may have one; every other path is capped at
    `BODY_GUARD_LIMIT` (default **64 KB**, chunked uploads included): a larger declared `Content-Length` is
    refused before any body byte is read and a streamed body is cut off at the cap. The large paths are
    `POST /itinerary` (the **save action**, `saveTripToDb`: the signed save token can be up to 900,000 characters,
    `src/lib/saveToken.ts`, so the cap is 1 MiB), `/api/stripe/webhook` (512 KB),
    with `/api/events` 2 KB and `/api/support` 16 KB. A new route that takes a larger body must be added to
    `PATH_LIMITS` in the preload, or it is refused. **Nothing is allowed more than 1 MiB**;
  - **all unfinished bodies together** `BODY_GUARD_TOTAL_LIMIT`, default 64 MB. On the large paths a body of more
    than 32 KB (or a chunked one, which reserves the path's full cap because its size is unknown) must **reserve**
    its declared size out of this budget when its headers arrive; a request that does not fit is destroyed before
    its body is read. Every other body (any size on a default path, 32 KB or less on a large one) reserves nothing,
    so normal POSTs keep working during an attack. Reserving is needed because measuring is too late: Node reads
    about 2 MB per socket per event-loop iteration, and 500 connections of 1.99 MB took a 2 GB container from
    81 MB to 1.35 GB before any poll could run. Memory use is roughly 2.5 times the budget plus 64 KB per
    connection;
  - **per viewer** `BODY_GUARD_VIEWER_LIMIT`, default 8 MB of reservations for one **IPv4 address or one IPv6 /64**
    (the same normalisation as the rate limits), so one viewer cannot pin the budget and make everyone else's save
    fail. The viewer is the address in `CloudFront-Viewer-Address`, parsed with or without brackets and port; a value
    that is not an address falls back to the socket's address. **Trust assumption:** CloudFront overwrites that header with the real viewer
    address and the ALB accepts only CloudFront (the origin lock above); if either is not true the cap can be
    dodged by sending different values. Without the header (local runs) the socket's address is used;
  - **pipelining**: a connection with more than 8 unanswered requests is destroyed (browsers and the ALB never
    pipeline; otherwise thousands of small bodies on one socket would all be buffered);
  - **time**: a body that stalls for 10 s or is not complete after 30 s is destroyed;
  - **connections** `MAX_CONNECTIONS`, default 5000 (about 300 MB of socket state). This is far above what one
    task serves (the ALB multiplexes viewers onto a few keep-alive connections per target) and below the point
    where open sockets alone exhaust a 2 GB task. If a task ever needs more, raise the value and the task memory
    together. Node checks for connections stuck in their headers every 5 s (`connectionsCheckingInterval`; its
    default is 30 s), so a flood of half-open connections is shed within about 20 s (headers timeout 15 s plus the
    check). While it lasts, new connections, health checks included, can be refused: the limit on
    connections per source and on request rates belongs to CloudFront and WAF (outer layer), and the ALB limits
    its own connections to the task;
  - **WebSocket upgrades** are refused (the socket is destroyed, one throttled warning); nothing in the app uses
    them.
  Every connection the guard destroys logs one throttled `body_guard_rejected` warning (at most one a second); the
  "Error: aborted" lines Next would add for them are folded into one `request_aborted` warning per 10 s.
- **Known limitation.** The signed-in rate limiter (5 per hour) spends its token before the later checks, so a
  generation that fails to start (503 for capacity, or a Redis/database error while starting) still costs that user
  one of their 5 tokens; the lock, the premium credit and a guest's daily trip are all given back.
- **Residual risk.** Reservations are taken from the declared size. One viewer can pin at most its 8 MB, so a
  single attacker address cannot starve saves. An attacker with **many** viewer addresses can still hold the whole
  64 MB budget (about 70 connections of 900 KB that stall and reconnect every 10 s) and make large saves and webhooks
  fail until it stops; memory stays bounded, bodies of 32 KB or less are not affected, and a refused client
  retries. Only WAF's per-IP rate and connection rules stop that (below).
- **What WAF can and cannot do about body size.** On a CloudFront distribution WAF inspects only the first 16 KB of
  a body (raisable to 64 KB in the web ACL's association config). A `SizeConstraint` on the `Content-Length`
  **header** measures the length of the header's text, not its numeric value, so it cannot express "above 1 MB".
  Use:
  - for limits at or under the inspection window, a `SizeConstraint` on **Body** with `OversizeHandling = MATCH`
    (a body bigger than the window counts as a match): block above 4 KB on `/api/events`, above 16 KB on
    `/api/support`, and, with the window raised to 64 KB, above 64 KB on `/api/itinerary-stream`;
  - for 1 MB-class limits, a **`RegexMatch` on the `Content-Length` header by number of digits**:
    `^[0-9]{7,}$` matches 1,000,000 bytes and above. Apply it to `/api/stripe/webhook`
    (the app caps it at 512 KB) and as the default for every other path (nothing the app serves takes a body
    near 1 MB).
  A **chunked body has no `Content-Length`**, so these rules never see it: chunked bodies are controlled only by
  the in-app guard above. WAF and CloudFront rate rules are the outer layer, not the control.
- **Google Maps quota backstop.** The per-IP limits of `/api/photo` and `/api/staticmap` fail open when Redis
  is down (and on Upstash's own timeout; a `ratelimit_unavailable` warning is logged), and the daily budget fails
  open with them. Put a daily **quota cap on `MAPS_SERVER_KEY`** in Google Cloud (Places and Static Maps) as the last
  line of defence against the bill.
- **Rate and connection rules (outer layer).** A rate-based rule on all paths, for example 2,000 requests per 5
  minutes per IP, a stricter one for `/api/*` writes, and the existing `/api/events` rule. Keep the ALB security
  group open only to CloudFront and scale the service out on CPU and request count. Half-open connections cost
  about 61 KB each in tests; the app caps them with `MAX_CONNECTIONS`, but a flood of them from many addresses
  is for WAF and CloudFront to absorb.

### IAM (task role, not the execution role)

- `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on
  - the inference profile `arn:aws:bedrock:us-east-2:<account>:inference-profile/us.anthropic.claude-sonnet-4-6`, and
  - the foundation model `arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6` in every Region the `us.`
    profile can route to (us-east-1, us-east-2, us-west-2), conditioned on
    `bedrock:InferenceProfileArn` equal to the profile above.
- `ses:SendEmail` on the verified identity `arn:aws:ses:us-east-2:<account>:identity/travalbee.com`, optionally
  conditioned on `ses:FromAddress`. The SES account must be out of the sandbox (the recipient is `SUPPORT_EMAIL_TO`).
- Bedrock's Marketplace subscription check needs `aws-marketplace:ViewSubscriptions` on the task role (granted); the
  subscription itself (`Subscribe`) is created once by an admin and is deliberately not granted to the task. It is
  currently blocked by a payment-instrument error on the account.
- The execution role needs `secretsmanager:GetSecretValue` / `ssm:GetParameters` for the values below and
  CloudWatch Logs write access.
- `cognito-idp:AdminDeleteUser`, `AdminUserGlobalSignOut` and `AdminGetUser` on the production user pool ARN only (account
  deletion and "sign out everywhere"). SignUp, InitiateAuth, ConfirmSignUp, ForgotPassword and RevokeToken are unauthenticated
  calls that carry `SECRET_HASH` and need no IAM.
- Bedrock model access: the Anthropic use-case form must be submitted for the account (done by the owner).

### Environment

Build arguments (inlined into the browser bundle; the deploy workflow fails if one is unset):
`NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.

Task definition, secrets: `COGNITO_CLIENT_SECRET`, `TURNSTILE_SECRET_KEY`, `EMAIL_HASH_PEPPER` (Cognito sign-in, see below),
`ADMIN_USER_ID`, `DATABASE_URL`, `DIRECT_URL`,
`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `MAPS_SERVER_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`STRIPE_PRICE_ID`, `ITINERARY_SIGNING_SECRET`, `CRON_SECRET`, `TRAVELPAYOUTS_MARKER`, `ANTHROPIC_API_KEY` (only read
while `LLM_PROVIDER=anthropic`, see below).

**Leftover Clerk parameters.** `/travalbee/prod/CLERK_SECRET_KEY` and `CLERK_WEBHOOK_SECRET` still exist but are no
longer in the task `secrets` map. Task definition revisions registered before that change still reference them, and a
task cannot start if a referenced parameter is missing. Delete them in a later change (remove the two names from
`owner_secrets` in `modules/secrets` and the exclusion in `envs/prod`) only after the service runs a revision without
them and you no longer need to roll back to an older one.

**LLM provider switch (temporary).** `LLM_PROVIDER` selects how the app calls Claude: `bedrock` (the default in code
and in the Terraform module) or `anthropic` (the direct Anthropic API with `ANTHROPIC_API_KEY`; model id from
`ANTHROPIC_MODEL_ID`, default `claude-sonnet-4-6`). It was added because Bedrock is blocked by a billing problem on the
AWS payer account (`INVALID_PAYMENT_INSTRUMENT`), and `envs/prod/main.tf` sets `llm_provider = "anthropic"` for now.
To use it, put the key in `/travalbee/prod/ANTHROPIC_API_KEY` (`scripts/set-aws-secrets.ps1 -Apply`) before the task
starts: a missing key fails each generation with a clear error in the logs (and the user is refunded), not the boot.
To go back to Bedrock once billing is fixed, set `llm_provider = "bedrock"` (or delete the line) in
`infra/envs/prod/main.tf`, `terraform apply`, and deploy; no code change. The Bedrock IAM policy and
`BEDROCK_MODEL_ID` stay in place for that reason. With the direct API, prompts and itinerary requests go to
Anthropic instead of AWS, and `CostLog.model` records `claude-sonnet-4-6` instead of the `us.` profile id.

**Where the secrets live (Terraform `secrets` module).** Each secret above is an SSM Parameter Store SecureString
at `/travalbee/prod/<NAME>` (for example `/travalbee/prod/DATABASE_URL`); the task definition references them with
`valueFrom`. Secret values are kept **out of Terraform state** wherever the providers allow it. The owner-supplied ones are
created with the write-only value `PLACEHOLDER-set-me` and are set with
`aws ssm put-parameter --name /travalbee/prod/<NAME> --type SecureString --overwrite --value ...` (Terraform never
reads or overwrites the value afterwards). `CRON_SECRET` and `ITINERARY_SIGNING_SECRET` are generated by Terraform with
an ephemeral `random_password` and written write-only, so they are not in state either; rotate them by raising the
`generated_secret_version` module variable. The cron invoker Lambda must therefore read `CRON_SECRET` from SSM at run
time (see `docs/aws-cron-schedules.md`), not from an environment variable.
`ORIGIN_VERIFY` is the one exception: it **is stored in Terraform state** (private, versioned, encrypted, TLS-only S3
bucket), because CloudFront custom headers and ALB listener-rule conditions are persisted in state and accept no
write-only values. It is low value (it only keeps other CloudFront distributions from using the ALB as an origin). It
is the `X-Origin-Verify` value: CloudFront adds it and the ALB rule checks it. Rotate it by tainting
`module.secrets.random_password.origin_verify`, letting the ALB rule match old and new values while CloudFront moves
to the new header, then dropping the old one. The execution role gets `ssm:GetParameters` on `/travalbee/prod/*`.
**Second state exception: `COGNITO_CLIENT_SECRET`.** `aws_cognito_user_pool_client` with `generate_secret = true` keeps the
generated client secret in Terraform state whatever else is done (same private, versioned, encrypted, TLS-only bucket), so
Terraform writes it to `/travalbee/prod/COGNITO_CLIENT_SECRET` straight from that value: no manual step, and a replaced
client updates the parameter. The Google OAuth client id and secret stay out of state (placeholder identity provider with
`ignore_changes`, set by `scripts/set-google-idp.ps1`). `TURNSTILE_SECRET_KEY`, `GOOGLE_OAUTH_CLIENT_ID` and
`GOOGLE_OAUTH_CLIENT_SECRET` are owner secrets (placeholder, then `scripts/set-aws-secrets.ps1`); `EMAIL_HASH_PEPPER` is
generated write-only like `ITINERARY_SIGNING_SECRET` (it must not be rotated casually: it keys the deleted-account free-credit
tombstones). The two Google values are left out of the ECS `secrets` map; only the script reads them.

**Deploy role.** GitHub Actions assumes `travalbee-github-deploy` (OIDC, repository `RomaanR/travel-planner-v2`, branch
`main` only). It can push to the `travalbee` ECR repository and register task definitions / update the `travalbee*`
ECS service, and pass `travalbee-*` roles to ECS tasks. It has no Terraform or infrastructure permissions.

Task definition, plain: `COGNITO_REGION` (us-east-2), `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `COGNITO_DOMAIN`
(`auth.travalbee.com`), `AUTH_ALLOWED_HOSTS` (`travalbee.com,staging.travalbee.com`), `AWS_REGION` (us-east-2), `LLM_PROVIDER`, `BEDROCK_MODEL_ID` (optional), `EMAIL_FROM`, `SUPPORT_EMAIL_TO`,
`NEXT_PUBLIC_APP_URL` (also needed at runtime), optional `DAILY_CAP_*`, `NEWS_DISABLED_SOURCES`.
Already set by the image: `NODE_ENV`, `PORT`, `HOSTNAME`, `KEEP_ALIVE_TIMEOUT`, `NEXT_MANUAL_SIG_HANDLE`.
Optional: `SHUTDOWN_GRACE_MS` (default 10000, see ECS), `BODY_GUARD_LIMIT` (bytes per request on paths that are not
listed, default 65536), `BODY_GUARD_TOTAL_LIMIT` (bytes, default 67108864), `BODY_GUARD_VIEWER_LIMIT` (bytes, default
8388608), `MAX_CONNECTIONS` (default 5000).

**Supabase and IPv4.** The VPC is IPv4-only. The Supabase direct host `db.<ref>.supabase.co:5432` is IPv6-only
unless the IPv4 add-on is bought, so `DIRECT_URL` in the task definition must use the Supabase **session-pooler**
host (IPv4, port 5432), or be omitted at runtime if migrations only run from CI. `DATABASE_URL` uses the
transaction pooler on 6543 (fine). The task security group allows egress on both 5432 and 6543.

Values in an ECS `secrets` entry or `--env-file` must be unquoted (`KEY=value`): `docker --env-file` keeps
double quotes as part of the value.

### Cognito (sign-in)

Design: `docs/COGNITO_MIGRATION_PLAN.md`. Terraform: `modules/cognito`, called twice from `envs/prod`.

| Item | Production | Developer |
|------|-----------|-----------|
| Pool | `travalbee` (ESSENTIALS, email as username, MFA off, `deletion_protection` ACTIVE) | `travalbee-dev` |
| Hosted domain | `auth.travalbee.com` (custom; ACM certificate in **us-east-1**, Route 53 alias A and AAAA, explicit CAA record for `auth`) | prefix domain `travalbee-dev-auth.auth.us-east-2.amazoncognito.com` |
| Callbacks | `https://travalbee.com/api/auth/callback`, `https://staging.travalbee.com/api/auth/callback` | `http://localhost:3000/api/auth/callback` |
| Email | SES identity `travalbee.com` (DEVELOPER mode), from `TravalBee <no-reply@travalbee.com>`, reply-to `support@travalbee.com` | same |

- **App client:** confidential (secret), flows `ALLOW_USER_PASSWORD_AUTH` and `ALLOW_REFRESH_TOKEN_AUTH`, ID and access tokens 60
  min, refresh 30 days, token revocation on, `prevent_user_existence_errors` ENABLED, OAuth code flow, scopes `openid email
  profile`, identity provider `Google` only (**VERIFY** in staging that `InitiateAuth` works without `COGNITO` listed; if not,
  add it in `modules/cognito/main.tf`).
- **Pre sign-up Lambda** (`travalbee-cognito-presignup`, Node 22, arm64, no VPC, 10 s): links a first Google sign-in to a confirmed
  native account with the same verified email, deletes an unconfirmed account with that email, refuses native sign-ups for a
  Google-first email (`ACCOUNT_USES_GOOGLE`), refuses unverified Google emails and any unexpected account state. Logs the trigger
  and outcome only, never an address. IAM: `ListUsers`, `AdminLinkProviderForUser`, `AdminDeleteUser` on the pool ARN (separate
  `aws_iam_role_policy`, so there is no dependency cycle). Alarms `travalbee-cognito-presignup-errors` and `-throttles` (>= 1 in 5 min)
  notify the alarms topic; the errors alarm also fires for the deliberate refusals (a Lambda that rejects a sign-up reports an error).
- **SES additions** (`modules/ses-domain`): custom MAIL FROM `mail.travalbee.com` (MX `feedback-smtp.us-east-2.amazonses.com` and SPF
  TXT; `USE_DEFAULT_VALUE` on MX failure), DMARC `_dmarc.travalbee.com` = `v=DMARC1; p=none;` (no report address; tighten after real
  mail shows DKIM and SPF aligned), and alarms `travalbee-ses-bounce-rate` (>= 4%) and `travalbee-ses-complaint-rate` (>= 0.05%). The
  Reputation metrics are account-wide per Region. The Resend records on `send.` are untouched. No DMARC record existed before.
- **WAF:** `/api/auth/sign-up` 10 per 5 min per IP (priority 22) and `/api/auth/` 300 per 5 min (priority 25). `SizeRestrictions_QUERYSTRING`
  is back on Block (the callback's `code` and `state` are far below 2 KB).
- **No CloudFront change.** The default and `/api/*` behaviours already forward cookies and pass `Set-Cookie`; check that `/news` carries none
  (`curl -sI https://staging.travalbee.com/news`).

**Owner steps, in order**

1. Google Cloud: OAuth consent screen (External, In production), Web application OAuth client; authorized redirect URI
   `https://auth.travalbee.com/oauth2/idpresponse` (and the dev prefix-domain URI printed by `set-google-idp.ps1 -Dev`).
2. Cloudflare Turnstile: create the site; the secret is `TURNSTILE_SECRET_KEY`, the site key is a build argument.
3. Put `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `TURNSTILE_SECRET_KEY` in `.env.local`; after the apply run
   `scripts/set-aws-secrets.ps1` (dry run), then `-Apply`.
4. Review the plan, then `terraform apply` in `infra/envs/prod`. The custom domain takes up to about 15 minutes; the parent zone's apex A
   record must exist (it does). Check `aws sesv2 get-email-identity --region us-east-2 --email-identity travalbee.com` still shows DKIM
   SUCCESS, and that the MAIL FROM status turns SUCCESS.
5. `scripts/set-google-idp.ps1` (dry run), then `-Apply` (add `-Dev` for the localhost pool).
6. Read the dev client secret into `.env.local` with `terraform output -raw cognito_dev_client_secret`.
7. Sign up on the production pool first, then set `ADMIN_USER_ID` to that user's `sub`
   (`aws cognito-idp admin-get-user`, then `scripts/set-aws-secrets.ps1 -Force`).
8. The running service only picks up the new environment, secrets and IAM through a CI deploy or a manual `aws ecs update-service`.

### CI

`.github/workflows/ci.yml` builds the image on the `ubuntu-24.04-arm` runner so that the ARM64 image is built
natively. The repository is **private** (confirmed by the owner), so this runner is **billed per minute**; it is
free only for public repositories. Options: accept the cost (the build-only job is a few minutes per run), build
natively on an ARM EC2 instance or an ARM CodeBuild project (`ARM_CONTAINER`, which would also be where the image
is built and pushed to ECR in a later step), or fall back to `docker buildx` with QEMU emulation (free, but roughly
5 to 10 times slower).

### Scheduled jobs

See `docs/aws-cron-schedules.md`.

### Logs, metric filters and alarms

Sentry is gone, so these log lines are the alerting source. In production every `console.*` call and every
unhandled route/page error is emitted as **one JSON line** (`{"level","msg","ts",...}`), so JSON metric filters
work. Unhandled server-render errors (Next 14 has no error hook) reach the log only as that stderr line with
`level:"error"`; there is no separate error report.

| Alarm | CloudWatch Logs filter pattern | Suggested threshold |
|-------|-------------------------------|---------------------|
| Any application error | `{ $.level = "error" }` | rate above baseline for 5 min |
| Stripe webhook failed (Stripe retries, but tell a human) | `{ $.where = "stripe/webhook" }` | at least 1 in 5 min |
| Stripe object with no linked user | `{ $.where = "billing" }` | at least 1 |
| Stripe dispute opened or updated | `{ $.name = "stripe_dispute" }` | at least 1 |
| News feed failure | `{ $.where = "news/ingest" }` | 3 or more feeds in one run, or 2 days in a row |
| Itinerary generation failed | `{ $.where = "itinerary-stream" }` | above baseline |
| Support email not delivered | `{ $.name = "support_email_failed" }` | at least 1 |
| Missing client IP (CloudFront misconfigured) | `{ $.name = "client_ip_missing" }` | at least 1 |
| Rate limiter (Redis) unreachable | `{ $.name = "ratelimit_unavailable" }` | at least 1 |
| Oversized request body cut off by the guard | `{ $.name = "body_guard_rejected" }` | informational; sustained rate means an attack (`why`: `content-length`, `streamed`, `total`, `idle`, `slow`) |
| Clients aborting requests (throttled to one line per 10 s) | `{ $.name = "request_aborted" }` | informational |
| News ingest finished with failed feeds | `{ $.name = "cron_news_complete" && $.failed > 0 }` | see the news feed row |
| Debug opt-in left on | `{ $.name = "untrusted_client_ip_enabled" }` | at least 1 |
| Shutdown that did not finish | `shutdown_draining` seen with no `shutdown_complete` within 130 s | informational |

Product analytics events are `{ $.name = "analytics" }` (fields `event`, `props`; no IP, no user id).

Built in `infra/modules/observability` (S2 step 5). Metric filters publish to namespace `TravalBee/App` (metric name =
row key); alarms are named `travalbee-<key>` with dashes and notify the SNS topic `travalbee-alarms` (email
subscription; confirm the link after apply).

| Row | Metric / alarm | Threshold |
|-----|----------------|-----------|
| Any application error | `app_error` | >= 5 in 5 min |
| Stripe webhook failed | `stripe_webhook_failed` (also notifies on recovery) | >= 1 in 5 min |
| Stripe object with no linked user | `stripe_unlinked_user` | >= 1 in 5 min |
| Stripe dispute | `stripe_dispute` | >= 1 in 5 min |
| News feed failure (`cron_news_complete` with `failed > 0`) | `news_feed_failed` | >= 1 in 24 h |
| News ingest finished | `cron_news_complete`, metric only (feeds the absence alarm below) | none |
| `news/ingest` lines | `news_ingest_error`, metric only | none |
| Itinerary generation failed | `itinerary_failed` | >= 5 in 15 min |
| Support email not delivered | `support_email_failed` | >= 1 in 5 min |
| Missing client IP | `client_ip_missing` (also notifies on recovery) | >= 1 in 5 min |
| Rate limiter unreachable | `ratelimit_unavailable` (also notifies on recovery) | >= 1 in 5 min |
| Debug opt-in left on | `untrusted_client_ip_enabled` | >= 1 in 5 min |
| Body guard rejections | `body_guard_rejected` | >= 100 in 5 min |
| Aborted requests | `request_aborted`, metric only | none |

Infrastructure alarms (us-east-2): `travalbee-no-healthy-hosts` (ALB `HealthyHostCount` < 1 for 2 of 2 minutes; created
only when `alarm_on_no_running_tasks` is true, wired to `cutover`), `travalbee-ecs-cpu-high` and
`travalbee-ecs-memory-high` (> 85% for 3 of 3 five-minute periods), `travalbee-alb-target-5xx` and
`travalbee-alb-elb-5xx` (>= 10 in 5 min). No data never alarms, except the healthy-host alarm.

Cron alarms (built in `infra/modules/cron-scheduler`, S2 step 6): `travalbee-cron-invoker-errors` (Lambda `Errors` >= 1 in
5 min, also notifies on recovery) and `travalbee-cron-news-missing` (no `cron_news_complete` line for 26 hours: Sum < 1
in each of 26 one-hour periods, missing data breaching; created only when `alarm_on_cron_missing` is true, wired to
`cutover`). There is no absence alarm for the cleanup job.

Not built: CloudFront alarms (the metrics are in us-east-1, an alarm can notify only a topic in its own Region, and the
organization policy allows no SNS in us-east-1; the ALB 5xx alarms and the WAF rule metrics stand in), a dashboard
(billed), ECS `RunningTaskCount` (needs Container Insights, billed per metric), and "shutdown that did not finish"
(a metric filter cannot express a missing line). Analytics events have no metric. Totals: 14 filters (metrics, about
$0.30 a month each) and 16 alarms now (17 with the healthy-host alarm, 18 with the news-missing alarm; about $0.10
each), roughly $6 a month.


### Cost reconciliation

`CostLog.aiCost` uses the Sonnet list price ($3 / $15 per million tokens, `src/app/api/itinerary-stream/route.ts`).
Bedrock's price for the `us.` inference profile can differ slightly; compare the monthly sum of `CostLog` with the
Bedrock line in Cost Explorer and adjust the constants if they diverge. The `model` column now holds the Bedrock id
(`us.anthropic.claude-sonnet-4-6`), so rows from before the migration carry the old id.
