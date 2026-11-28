import { contentSecurityPolicy } from './lib/firebase/content-security-policy.mjs'

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{
      source: '/(.*)',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        {
          key: 'Content-Security-Policy',
          // Firebase Auth popup uses a helper iframe on authDomain (*.firebaseapp.com / *.web.app).
          // The demo-loopback build also allows http://127.0.0.1:9099. Production does not.
          value: contentSecurityPolicy(),
        },
      ],
    }]
  },
}

export default nextConfig
