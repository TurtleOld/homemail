const createNextIntlPlugin = require('next-intl/plugin');
const { buildContentSecurityPolicy } = require('./lib/csp-policy');

const withNextIntl = createNextIntlPlugin('./i18n/request.ts');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'standalone',
  serverExternalPackages: ['better-sqlite3'],
  poweredByHeader: false,
  compress: true,
  experimental: {
    // Keep middleware from truncating uploads that Nginx accepts.
    proxyClientMaxBodySize: '40mb',
    serverActions: {
      bodySizeLimit: '10mb',
    },
  },
  async headers() {
    const isProduction = process.env.NODE_ENV === 'production';
    
    const securityHeaders = [
      {
        key: 'X-Content-Type-Options',
        value: 'nosniff',
      },
      {
        key: 'X-Frame-Options',
        value: 'DENY',
      },
      {
        key: 'X-XSS-Protection',
        value: '1; mode=block',
      },
      {
        key: 'Referrer-Policy',
        value: 'strict-origin-when-cross-origin',
      },
      {
        key: 'Permissions-Policy',
        value: 'geolocation=(), microphone=(), camera=(), payment=(), usb=(), magnetometer=(), gyroscope=(), speaker=()',
      },
      {
        key: 'X-Permitted-Cross-Domain-Policies',
        value: 'none',
      },
    ];

    if (isProduction) {
      securityHeaders.push({
        key: 'Content-Security-Policy',
        value: buildContentSecurityPolicy(),
      });

      // Stricter Report-Only policy (no unsafe-eval) — violations logged to /api/csp-report
      securityHeaders.push({
        key: 'Content-Security-Policy-Report-Only',
        value: buildContentSecurityPolicy({ reportOnly: true }),
      });
    }

    return [
      {
        source: '/:path*',
        headers: [
          ...securityHeaders,
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
          },
        ],
      },
      {
        source: '/sw.js',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
          },
          {
            key: 'Service-Worker-Allowed',
            value: '/',
          },
        ],
      },
      {
        source: '/_next/static/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
    ];
  },
};

module.exports = withNextIntl(nextConfig);
