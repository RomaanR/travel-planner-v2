// Cron invoker: EventBridge Scheduler calls this Lambda with { "job": "cleanup" | "news" } and it sends the
// authenticated GET request to the app (see docs/aws-cron-schedules.md). The app answers 202 within
// milliseconds and does the work in the background, so a short run is enough.
//
// Time budget (worst case): secret read 3 s + attempt 5 s + backoff 2 s + attempt 5 s = 15 s, inside the
// Lambda timeout of 20 s (set in main.tf). Keep the two in step.

const JOBS = { cleanup: "/api/cron/cleanup", news: "/api/cron/news" };
const SSM_TIMEOUT_MS = 3000;
const ATTEMPT_TIMEOUT_MS = 5000;
const BACKOFF_MS = 2000;
const MAX_ATTEMPTS = 2; // one retry, on network error or 5xx only

// Read at run time, never cached or placed in the environment: Terraform keeps the value out of its state.
async function readSecretFromSsm() {
  const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm"); // bundled in the Node runtime
  const out = await new SSMClient({}).send(
    new GetParameterCommand({ Name: process.env.CRON_SECRET_PARAMETER, WithDecryption: true }),
    { abortSignal: AbortSignal.timeout(SSM_TIMEOUT_MS) },
  );
  const value = out.Parameter?.Value;
  if (!value) throw new Error("CRON_SECRET parameter is empty");
  return value;
}

const logLine = (fields) => console.log(JSON.stringify({ name: "cron_invoke", ...fields }));
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Dependencies are injectable for the unit tests. Never log the secret or the Authorization header.
export function createHandler({
  baseUrl,
  getSecret = readSecretFromSsm,
  fetchFn = fetch,
  sleep = sleepMs,
  log = logLine,
}) {
  return async function handler(event) {
    const job = event?.job;
    if (typeof job !== "string" || !Object.hasOwn(JOBS, job)) {
      log({ level: "error", job: String(job).slice(0, 40), outcome: "unknown_job" });
      throw new Error("Unknown cron job");
    }
    const url = `${baseUrl}${JOBS[job]}`;
    const secret = await getSecret();

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let status;
      let error;
      try {
        const res = await fetchFn(url, {
          method: "GET",
          headers: { authorization: `Bearer ${secret}` },
          redirect: "manual",
          signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        });
        status = res.status;
        await res.body?.cancel(); // release the connection; the body is not needed
      } catch (e) {
        error = e instanceof Error ? e.name : "Error";
      }

      if (status === 202) {
        log({ level: "info", job, attempt, status, outcome: "ok" });
        return { job, status };
      }
      const retryable = status === undefined || status >= 500;
      const last = !retryable || attempt === MAX_ATTEMPTS;
      log({ level: last ? "error" : "warn", job, attempt, status, error, outcome: last ? "failed" : "retrying" });
      if (last) throw new Error(`Cron ${job} failed: ${status ?? error}`);
      await sleep(BACKOFF_MS);
    }
  };
}

export const handler = createHandler({ baseUrl: process.env.BASE_URL });
