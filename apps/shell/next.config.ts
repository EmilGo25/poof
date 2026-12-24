import type { NextConfig } from "next";

/**
 * Hosted (Render): the API is reached through this app at /api/* so the browser talks to one
 * origin and the session cookie stays first-party (onrender.com is a public suffix, so two
 * *.onrender.com services can't share a cookie). POOF_API_INTERNAL_URL is the API's private
 * address, e.g. http://poof-api:10000. Unset locally, where the shell calls :4001 directly.
 */
const apiInternal = process.env.POOF_API_INTERNAL_URL;

const nextConfig: NextConfig = {
  cacheComponents: true,
  // Proxied SSE (/api/runs/:id/stream) must not be buffered by response compression.
  compress: !apiInternal,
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
