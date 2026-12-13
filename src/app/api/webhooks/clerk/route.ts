import { Webhook } from "svix";
import { headers } from "next/headers";
import { prisma } from "@/lib/db";
import { deleteUserData } from "@/lib/accountDeletion";
import { readBodyLimited } from "@/lib/readBody";

// Clerk sends webhook events signed with a secret via Svix.
// user.created → create the UserProfile row.
// user.deleted → remove the user's personal data (see src/lib/accountDeletion.ts).
export const runtime = "nodejs";

const MAX_WEBHOOK_BODY_BYTES = 512 * 1024;

export async function POST(req: Request) {
  const WEBHOOK_SECRET = process.env.CLERK_WEBHOOK_SECRET;
  if (!WEBHOOK_SECRET) {
    console.error("[clerk-webhook] CLERK_WEBHOOK_SECRET not set");
    return new Response("Missing webhook secret", { status: 500 });
  }

  const headerPayload = await headers();
  const svixId        = headerPayload.get("svix-id");
  const svixTimestamp = headerPayload.get("svix-timestamp");
  const svixSignature = headerPayload.get("svix-signature");

  if (!svixId || !svixTimestamp || !svixSignature) {
    return new Response("Missing svix headers", { status: 400 });
  }

  // Raw body is required for the svix signature check; Clerk events are a few KB, so cap it.
  const body = await readBodyLimited(req, MAX_WEBHOOK_BODY_BYTES);
  if (body === null) return new Response("Payload too large", { status: 413 });

  const wh = new Webhook(WEBHOOK_SECRET);
  let evt: { type: string; data: { id: string } };

  try {
    evt = wh.verify(body, {
      "svix-id":        svixId,
      "svix-timestamp": svixTimestamp,
      "svix-signature": svixSignature,
    }) as { type: string; data: { id: string } };
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }

  if (evt.type === "user.created") {
    const clerkUserId = evt.data.id;
    try {
      await prisma.userProfile.upsert({
        where:  { id: clerkUserId },
        create: { id: clerkUserId }, // free-tier defaults from the schema
        update: {}, // no-op if somehow already exists
      });
      console.log(`[clerk-webhook] UserProfile created for ${clerkUserId}`);
    } catch (err) {
      console.error("[clerk-webhook] Failed to create UserProfile:", err);
      return new Response("DB error", { status: 500 });
    }
  }

  // Requires "user.deleted" to be enabled on the Clerk webhook endpoint.
  if (evt.type === "user.deleted" && evt.data.id) {
    try {
      await deleteUserData(evt.data.id);
      console.log(`[clerk-webhook] Personal data removed for deleted user ${evt.data.id}`);
    } catch (err) {
      // 500 → Svix retries; deleteUserData is idempotent.
      console.error("[clerk-webhook] Failed to remove data for deleted user:", err);
      return new Response("Deletion failed", { status: 500 });
    }
  }

  return new Response("OK", { status: 200 });
}
