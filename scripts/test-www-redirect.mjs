// The CloudFront Function that redirects www to the apex (infra/modules/cloudfront/www-redirect.js).
// Run: node --test scripts/test-www-redirect.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../infra/modules/cloudfront/www-redirect.js", import.meta.url), "utf8");
const handler = new Function(`${source}\nreturn handler;`)();

const request = (host, uri = "/", querystring = {}) => ({ method: "GET", uri, querystring, headers: { host: { value: host } } });
const run = (req) => handler({ request: req });

test("www redirects to the apex with 301, keeping the path", () => {
  const res = run(request("www.travalbee.com", "/shared/abc-123"));
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, "https://travalbee.com/shared/abc-123");
});

test("the query string is kept as sent: order, repeats, encoding and bare keys", () => {
  const res = run(request("www.travalbee.com", "/curate", {
    q: { value: "a%20b%26c" },
    tag: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] },
    flag: { value: "" },
  }));
  assert.equal(res.headers.location.value, "https://travalbee.com/curate?q=a%20b%26c&tag=1&tag=2&flag");
});

test("host matching ignores case", () => {
  assert.equal(run(request("WWW.TravalBee.com", "/news")).headers.location.value, "https://travalbee.com/news");
});

test("other hosts pass through untouched", () => {
  for (const host of ["travalbee.com", "staging.travalbee.com", "dp4l4590ok5pm.cloudfront.net"]) {
    const req = request(host, "/api/health", { x: { value: "1" } });
    assert.equal(run(req), req, host);
  }
});
