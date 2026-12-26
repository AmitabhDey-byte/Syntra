# Vercel frontend and Render backend

This is the **split frontend/backend topology**: Vercel serves only the static Vite bundle in `dist`, while the Render service runs FastAPI, the market engine, Syntra Prime, all persistent state and MCP. Vercel has no operator wallet, database or market worker; `/api/*`, `/mcp` and FastAPI-redirected workspace pages on Vercel are rewritten to the Render service URL in `vercel.json`. For the **single-service topology** where one Docker container serves everything, see [Deploy the Stellar Testnet build](docs/ENGINE-REFERENCE.md#deploy-the-stellar-testnet-build).

The Vite build produces the landing page and workspace bundle in `dist`. Vercel serves the frontend assets and public pages. Workspace page requests that use the existing FastAPI redirects are forwarded to Render.

## Deploy

1. Deploy the root Dockerfile as a Render web service. Follow [Stellar deployment](STELLAR-MIGRATION.md) for its environment and persistent disk.
2. Import the same repository and branch into Vercel. Select the repository root. The `vercel.json` configuration sets the Vite preset, `npm ci`, `npm run build:ui` and `dist`.
3. The rewrite destinations in `vercel.json` point to `https://syntra-api-45fj.onrender.com`. Update those URLs if the Render service changes.
4. Deploy on Vercel. Set `SYNTRA_SITE_ORIGIN` on Render to the public Vercel HTTPS origin and redeploy the Render service.
5. Open the Vercel URL and check the landing page, sign-in, workspace navigation, page refresh and live market updates. Check `/api/health` on the Vercel URL and `/mcp` on the Render URL.

Use the same public origin for browser visits and the Render `SYNTRA_SITE_ORIGIN` setting. If you later add a custom domain, update that setting and any configured OAuth callback URLs to match. Configure the Stellar operator and `SYNTRA_NEON_URL` on Render. The hosted market journal and account data then persist in Neon across redeployments. A persistent Render disk is the alternative for local journal storage.
