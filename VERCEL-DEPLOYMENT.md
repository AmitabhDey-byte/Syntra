# Vercel frontend and Render backend

The Vite build produces the landing page and workspace bundle in `dist`. Vercel serves the frontend assets and public pages. The Render service runs FastAPI, the market engine, Syntra Prime and MCP. Workspace page requests that use the existing FastAPI redirects are forwarded to Render.

## Deploy

1. Deploy the root Dockerfile as a Render web service. Follow [Stellar deployment](STELLAR-MIGRATION.md) for its environment and persistent disk.
2. Import the same repository and branch into Vercel. Select the repository root. The `vercel.mjs` configuration sets the Vite preset, `npm ci`, `npm run build:ui` and `dist`.
3. Set `SYNTRA_BACKEND_ORIGIN` in the Vercel project environment to the Render HTTPS origin, for example `https://syntra-example.onrender.com`. Use the actual service URL without a path.
4. Deploy on Vercel. Set `RELAY_SITE_ORIGIN` on Render to the public Vercel HTTPS origin and redeploy the Render service.
5. Open the Vercel URL and check the landing page, sign-in, workspace navigation, page refresh and live market updates. Check `/api/health` on the Vercel URL and `/mcp` on the Render URL.

Use the same public origin for browser visits and the Render `RELAY_SITE_ORIGIN` setting. If you later add a custom domain, update that setting and any configured OAuth callback URLs to match. The backend keeps the Stellar operator configuration and market journal on Render.
