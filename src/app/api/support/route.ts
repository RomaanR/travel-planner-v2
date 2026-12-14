import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { sendEmail } from "@/lib/email";
import { logEvent } from "@/lib/log";
import { readBodyLimited } from "@/lib/readBody";
import { getClientIp, supportRatelimit } from "@/lib/ratelimit";

const EMAIL_ERROR   = "Please enter a valid email address.";
const MESSAGE_ERROR = "Please enter a message.";
const GENERIC_ERROR = "Please check your details and try again.";

const SupportSchema = z.object({
  email:   z.string().email(EMAIL_ERROR).max(254),
  message: z.string().min(1, MESSAGE_ERROR).max(3000),
});

const MAX_BODY_BYTES = 16 * 1024;

export async function POST(req: NextRequest) {
  // ── Rate limit by IP ────────────────────────────────────────────────────────
  // The client IP comes from the CloudFront-Viewer-Address header (see getClientIp). Falls back
  // to "127.0.0.1" in local dev so the form is testable without a tunnel. In production, a
  // missing IP is rejected (no shared anonymous bucket).
  const isDev = process.env.NODE_ENV === "development";
  const ip    = getClientIp(req.headers, "/api/support") ?? (isDev ? "127.0.0.1" : null);

  if (!ip) {
    return Response.json(
      { error: "Unable to verify request origin." },
      { status: 429 }
    );
  }

  const { success, limit, remaining, reset } = await supportRatelimit.limit(ip);
  if (!success) {
    return Response.json(
      { error: "Our concierge is momentarily overwhelmed. Please try again shortly." },
      {
        status: 429,
        headers: {
          "X-RateLimit-Limit":     String(limit),
          "X-RateLimit-Remaining": String(remaining),
          "X-RateLimit-Reset":     String(reset),
        },
      }
    );
  }

  // ── Parse & validate body ───────────────────────────────────────────────────
  const text = await readBodyLimited(req, MAX_BODY_BYTES);
  if (text === null) {
    return Response.json({ error: "Message too long." }, { status: 413 });
  }
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* handled below */ }
  if (!body) {
    return Response.json({ error: "Invalid request body." }, { status: 400 });
  }

  const parsed = SupportSchema.safeParse(body);
  if (!parsed.success) {
    // Only our own wording reaches the client, never Zod's default messages.
    const first = Object.values(parsed.error.flatten().fieldErrors).flat()[0];
    return Response.json({ error: first === EMAIL_ERROR || first === MESSAGE_ERROR ? first : GENERIC_ERROR }, { status: 400 });
  }

  const { email, message } = parsed.data;

  // ── Persist to database ─────────────────────────────────────────────────────
  await prisma.supportTicket.create({ data: { email, message } });

  // ── Send notification email ─────────────────────────────────────────────────
  // A failed email never blocks the user's success response: the ticket is already saved to the
  // DB, so no data is lost if SES is down. Awaited so the send is not cut off after the response.
  //
  // EMAIL_FROM          — sender; must be an SES-verified identity (default support@travalbee.com).
  // SUPPORT_EMAIL_TO    — the inbox that receives support tickets (default contact@opsisx.com).
  const TO_ADDRESS = process.env.SUPPORT_EMAIL_TO ?? "contact@opsisx.com";

  // Visitor-supplied text is escaped so it cannot inject markup or links into our inbox.
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const safeEmail   = esc(email);
  const safeMessage = esc(message);
  try {
    await sendEmail({
      to:      TO_ADDRESS,
      replyTo: email,
      subject: `New Support Ticket — ${email}`,
      text:    `From: ${email}\n\n${message}\n\nReply directly to this email to respond to the client.`,
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;padding:32px;background:#F5F0E8;color:#0A0A0A;">
          <p style="font-size:11px;letter-spacing:0.2em;text-transform:uppercase;color:#6B6B6B;margin:0 0 8px;">
            TravalBee &mdash; Client Support
          </p>
          <h1 style="font-size:28px;font-style:italic;font-weight:400;margin:0 0 24px;">
            New Support Ticket
          </h1>
          <table style="width:100%;border-collapse:collapse;">
            <tr>
              <td style="font-size:11px;letter-spacing:0.15em;text-transform:uppercase;color:#6B6B6B;padding:0 0 4px;">From</td>
            </tr>
            <tr>
              <td style="font-size:15px;padding:0 0 24px;border-bottom:1px solid rgba(10,10,10,0.1);">${safeEmail}</td>
            </tr>
            <tr>
              <td style="font-size:11px;letter-spacing:0.15em;text-transform:uppercase;color:#6B6B6B;padding:16px 0 4px;">Message</td>
            </tr>
            <tr>
              <td style="font-size:15px;line-height:1.7;white-space:pre-wrap;">${safeMessage}</td>
            </tr>
          </table>
          <p style="margin-top:32px;font-size:11px;letter-spacing:0.15em;text-transform:uppercase;color:#6B6B6B;">
            Reply directly to this email to respond to the client.
          </p>
        </div>
      `,
    });
  } catch (err: unknown) {
    // Common causes: unverified sender identity, SES sandbox recipient restrictions, missing
    // ses:SendEmail permission on the task role, or throttling. SES messages can quote the
    // visitor's address, so only the error name and HTTP status are logged.
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    logEvent("support_email_failed", { errorName: err instanceof Error ? err.name : "unknown", status }, "error");
  }

  return Response.json({ success: true });
}
