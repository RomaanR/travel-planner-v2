import withSerwist from "@serwist/next";

const withSerwistConfig = withSerwist({
  swSrc: "src/app/sw.ts",
  swDest: "public/sw.js",
  disable: process.env.NODE_ENV === "development",
});

// Report-only: the browser logs violations to the console but blocks nothing. Once a few days of real
// traffic show no violations from legitimate scripts, change the header key below to
// "Content-Security-Policy" to enforce it.
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://maps.googleapis.com https://js.stripe.com https://*.clerk.accounts.dev https://*.clerk.com https://clerk.travalbee.com https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://maps.googleapis.com https://maps.gstatic.com https://*.googleusercontent.com https://*.ggpht.com https://images.unsplash.com https://img.clerk.com",
  "connect-src 'self' https://maps.googleapis.com https://*.clerk.accounts.dev https://*.clerk.com https://clerk.travalbee.com https://api.stripe.com",
  "frame-src https://js.stripe.com https://challenges.cloudflare.com https://*.clerk.accounts.dev https://clerk.travalbee.com",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Self-contained server (.next/standalone) for the Docker image.
  output: "standalone",
  poweredByHeader: false,
  // Loads src/instrumentation.ts (SIGTERM drain). Next 14 needs this flag; Next 15 enables it by default.
  experimental: { instrumentationHook: true },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "maps.googleapis.com",
        pathname: "/**",
      },
    ],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options",        value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Content-Security-Policy-Report-Only", value: csp },
          { key: "Referrer-Policy",        value: "strict-origin-when-cross-origin" },
          {
            key:   "Permissions-Policy",
            value: "camera=(), microphone=(), payment=(), usb=(), geolocation=(self)",
          },
        ],
      },
      {
        // Pages that render from the database on every request but may be shared by CloudFront for an
        // hour (stale copies are served for a day while it refetches). Same content for every visitor.
        // Only the HTML document: client-side navigations fetch the React Server Component payload from
        // the same URL (RSC / Next-Router-Prefetch request headers) and must stay uncacheable.
        // stale-if-error lets CloudFront keep serving the last good copy for a day if the origin fails.
        // A failed database read throws in the page, so the error response is a 5xx (see app/news/error.tsx),
        // and src/preload/server-preload.cjs rewrites any 4xx/5xx for these paths to `private, no-store`.
        source: "/news/:path*",
        missing: [
          { type: "header", key: "rsc" },
          { type: "header", key: "next-router-prefetch" },
        ],
        headers: [{ key: "Cache-Control", value: "public, s-maxage=3600, stale-while-revalidate=86400, stale-if-error=86400" }],
      },
      {
        // The service worker must be revalidated on every visit, or a stale copy keeps stale pages alive
        // on every phone. (Its precache entries are hashed and safe to keep.)
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "public, max-age=0, must-revalidate" }],
      },
      {
        // Private API responses must never be stored by a shared cache (photo and map proxies set their own long public caching, which saves billed Google calls).
        source: "/api/:path((?!photo|staticmap).*)",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
    ];
  },
};

export default withSerwistConfig(nextConfig);
