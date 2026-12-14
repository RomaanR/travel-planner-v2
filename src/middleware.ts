import { clerkMiddleware } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'

// Next buffers the whole request body in memory before a route runs whenever middleware applies to
// it. The real protection against huge uploads is preload/server-preload.cjs (src/preload/), which
// destroys any connection whose body passes 2 MB before Next sees all of it. This is the second
// line: it answers a polite 413 for a declared Content-Length over 1 MB on the routes that use Clerk,
// and it is cheap. Routes that need no Clerk session are kept out of the matcher below and cap the
// body themselves (readBodyLimited); chunked uploads carry no Content-Length, so only the guard bounds them.
const MAX_BODY_BYTES = 1024 * 1024

export default clerkMiddleware((_auth, req) => {
  if (Number(req.headers.get('content-length')) > MAX_BODY_BYTES) {
    return new NextResponse('Payload too large', { status: 413 })
  }
})

export const config = {
  matcher: [
    // Skip Next.js internals, static files and the API routes that never use a Clerk session
    // (probes, analytics, support form, photo/map proxies, cron, webhooks)
    '/((?!_next|api/(?:health|ready|events|support|photo|staticmap|stripe/webhook|webhooks/[^/]+|cron/[^/]+)$|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    // Always run for the other API routes
    '/(api(?!/(?:health|ready|events|support|photo|staticmap|stripe/webhook|webhooks/[^/]+|cron/[^/]+)$)|trpc)(.*)',
  ],
}
