import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { decideMiddleware } from './lib/auth/middlewareLogic.ts'

// Edge runtime. Two jobs, both in decideMiddleware (src/lib/auth/middlewareLogic.ts):
//
//  1. Body size. Next buffers the whole request body in memory before a route runs whenever middleware
//     applies to it. The real protection against huge uploads is preload/server-preload.cjs
//     (src/preload/), which destroys any connection whose body passes 2 MB before Next sees all of it.
//     This is the second line: a polite 413 for a declared Content-Length over 1 MB. Routes kept out of
//     the matcher below cap the body themselves (readBodyLimited); chunked uploads carry no
//     Content-Length, so only the preload bounds them.
//  2. Session refresh. An expired ID-token cookie with a refresh cookie is exchanged for a new one
//     (Cognito REFRESH_TOKEN_AUTH). The new cookies go on the response, and the request's Cookie header
//     is rewritten so Server Components rendering this same request already see them. A guest request
//     (no cookies) does no work and gets no Set-Cookie.
//
// No auth decision is made here: pages and routes call auth() themselves.
export async function middleware(req: NextRequest) {
  const decision = await decideMiddleware({
    contentLength: req.headers.get('content-length'),
    cookieHeader: req.headers.get('cookie'),
    pathname: req.nextUrl.pathname,
    fetch: (input, init) => fetch(input, init),
  })
  if (decision.action === 'reject') return new NextResponse('Payload too large', { status: decision.status })

  let response: NextResponse
  if (decision.requestCookieHeader !== undefined) {
    const headers = new Headers(req.headers)
    if (decision.requestCookieHeader === '') headers.delete('cookie')
    else headers.set('cookie', decision.requestCookieHeader)
    response = NextResponse.next({ request: { headers } })
  } else {
    response = NextResponse.next()
  }
  for (const cookie of decision.setCookies) response.headers.append('Set-Cookie', cookie)
  return response
}

export const config = {
  // Everything except: Next internals; the auth routes (they set their own cookies) EXCEPT session and
  // sign-out, which must see a refreshed ID token (an expired one would otherwise read as signed out
  // until the next page load); /news (CloudFront
  // caches it, so it must never see Set-Cookie); static files, sitemap, robots and the service worker;
  // and the API routes that need no session (probes, analytics, support form, photo/map proxies, cron,
  // webhooks). This list is mirrored by scripts/test-auth-routes-middleware.mjs.
  matcher: [
    '/((?!_next|news(?:/|$)|api/auth(?:$|/(?!(?:session|sign-out)$))|sitemap\\.xml$|robots\\.txt$|sw\\.js$|api/(?:health|ready|events|analytics/pageview|support|photo|staticmap|stripe/webhook|webhooks/[^/]+|cron/[^/]+)$|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|avif|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|txt|xml|webmanifest)).*)',
  ],
}
