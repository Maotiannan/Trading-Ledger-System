import type { NextConfig } from "next";
import createNextIntlPlugin from 'next-intl/plugin';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // The dev-only launcher would cover the compact rail's bottom action.
  ...(process.env.NEXT_DIST_DIR === '.next-e2e-isolated' ? { devIndicators: false as const } : {}),
  allowedDevOrigins: ['127.0.0.1'],
  serverExternalPackages: ['@resvg/resvg-js', 'undici'],
  experimental: { webpackMemoryOptimizations: true },
};

export default withNextIntl(nextConfig);
