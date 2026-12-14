/**
 * Reads a request body as text, but never buffers more than `maxBytes`. Returns null when the body
 * is larger: rejected up front from Content-Length, or, for chunked / dishonest requests, as soon
 * as the running total passes the limit (the stream is cancelled, so the rest is never held in
 * memory). Public endpoints use this instead of req.text() / req.json().
 *
 * A client that disconnects mid-upload (phone loses signal, user closes the tab) makes the read fail.
 * That is not a server error, so it is logged once as a warning and also returns null: the caller's
 * 413 goes nowhere, but no unhandled error ends up in the error log and its alarms.
 */
export async function readBodyLimited(req: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) return "";

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (err) {
      // Same JSON shape as src/lib/log.ts, inline because the scripts/ tests load this file directly.
      console.warn(JSON.stringify({
        level: "warn", msg: "request_body_aborted", name: "request_body_aborted",
        errorName: err instanceof Error ? err.name : "unknown", ts: new Date().toISOString(),
      }));
      return null;
    }
    const { done, value } = chunk;
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Not awaited: for a request still being uploaded, cancel() can take as long as the upload.
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
