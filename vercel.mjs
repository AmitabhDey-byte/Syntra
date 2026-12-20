const configuredOrigin = process.env.SYNTRA_BACKEND_ORIGIN;

if (process.env.VERCEL && !configuredOrigin) {
  throw new Error('Set SYNTRA_BACKEND_ORIGIN to the Render service URL in Vercel project settings.');
}

const backend = new URL(configuredOrigin || 'http://127.0.0.1:3000').origin;

export const config = {
  framework: 'vite',
  installCommand: 'npm ci',
  buildCommand: 'npm run build:ui',
  outputDirectory: 'dist',
  rewrites: [
    { source: '/api/:path*', destination: `${backend}/api/:path*` },
    { source: '/mcp', destination: `${backend}/mcp` },
    { source: '/workflows/:path*', destination: `${backend}/workflows/:path*` },
    // FastAPI handles the existing page redirects for these workspace routes.
    { source: '/:section(arena|mission-control|jobs|agents|ledger|integrations|account)/:path*',
      destination: `${backend}/:section/:path*` },
    { source: '/:section(connect|rules|sign-in|recover|people|privacy|contact)/:path*',
      destination: '/console.html' },
  ],
};
