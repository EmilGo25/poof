import type { NextConfig } from "next";

/**
 * Hosted (Render): the API is reached through this app at /api/* so the browser talks to one
 * origin and the session cookie stays first-party (onrender.com is a public suffix, so two
 * *.onrender.com services can't share a cookie). POOF_API_INTERNAL_URL is the API's private
 * address, e.g. http://poof-api:10000. Unset locally, where the shell calls :4001 directly.
 */
const apiInternal = process.env.POOF_API_INTERNAL_URL;
const isDev = process.env.NODE_ENV !== "production";

// Where the browser sends API calls: same origin when hosted (/api), :4001 locally.
const apiPublic = process.env.NEXT_PUBLIC_POOF_API ?? "http://localhost:4001";
const apiConnect = apiPublic.startsWith("http") ? new URL(apiPublic).origin : "";

/**
 * Content Security Policy. Next.js inlines its bootstrap scripts, so script-src needs
 * 'unsafe-inline' (no nonce setup yet); everything else is locked to this origin plus the API,
 * and GitHub for avatars. Dev adds eval and the HMR websocket.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://github.com https://avatars.githubusercontent.com",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  `connect-src 'self' ${apiConnect}${isDev ? " ws://localhost:*" : ""}`.trim(),
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  ...(apiInternal ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
];

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Proxied SSE (/api/runs/:id/stream) must not be buffered by response compression.
  compress: !apiInternal,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  async rewrites() {
    return apiInternal ? [{ source: "/api/:path*", destination: `${apiInternal.replace(/\/$/, "")}/:path*` }] : [];
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
