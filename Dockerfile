# TravalBee web image (ECS Fargate, ARM64). Build:
#   docker buildx build --platform linux/arm64 -t travalbee:local \
#     --build-arg NEXT_PUBLIC_APP_URL=https://travalbee.com \
#     --build-arg NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=... \
#     --build-arg NEXT_PUBLIC_TURNSTILE_SITE_KEY=... .
# Secrets never enter the image: runtime configuration comes from the ECS task definition.

# The tag is deliberate for now; pinning the base image by digest is a later hardening step.
FROM node:22-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
# `postinstall` runs `prisma generate`, so the schema must be present.
COPY prisma ./prisma
RUN npm ci

FROM deps AS build
# NEXT_PUBLIC_* values are inlined into the bundles at build time.
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
# Cloudflare Turnstile site key (public). Without it the sign-up form cannot render the captcha, and the server
# (which fails closed in production) rejects sign-up, so stop early.
ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY
RUN test -n "$(printf '%s' "$NEXT_PUBLIC_TURNSTILE_SITE_KEY" | tr -d '[:space:]')" \
    || { echo "ERROR: build argument NEXT_PUBLIC_TURNSTILE_SITE_KEY is required" >&2; exit 1; }
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN npx prisma generate && npm run build

FROM base AS web
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    # Node's default keep-alive is 5 s, shorter than the ALB idle timeout, which makes the ALB reuse
    # connections the server has just closed (intermittent 502s). Must exceed the ALB idle timeout
    # (330 s, see docs/aws-infra-requirements.md). The 15 s heartbeat of the itinerary stream, not
    # this value, keeps CloudFront from cutting a long stream: the distribution's origin response timeout
    # is set explicitly to 60 s (a gap between bytes), see the same document.
    KEEP_ALIVE_TIMEOUT=335000 \
    # Hands SIGTERM to src/instrumentation.ts: it keeps serving for SHUTDOWN_GRACE_MS (10 s, a safety net
    # since ECS deregisters the task first), then waits for in-flight generations, so the whole shutdown
    # stays inside the 120 s ECS stopTimeout.
    NEXT_MANUAL_SIG_HANDLE=true
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
# Preloaded by CMD below: JSON console from the first line, and the request-body size guard.
COPY --from=build --chown=node:node /app/src/preload ./preload
# next/image writes its optimised-image cache here.
RUN mkdir -p .next/cache && chown node:node .next/cache
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
# tini is PID 1: it forwards SIGTERM to node and reaps zombies.
ENTRYPOINT ["/usr/bin/tini", "--"]
# preload/server-preload.cjs destroys connections whose request body passes its path's cap (see PATH_LIMITS in preload/server-preload.cjs).
# Next buffers whole bodies in memory before middleware or a route can refuse them, which an
# unauthenticated 1 GB upload turns into an OOM kill; nothing above the HTTP parser can stop that.
CMD ["node", "--require", "./preload/server-preload.cjs", "server.js"]
