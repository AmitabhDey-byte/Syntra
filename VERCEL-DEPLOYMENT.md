# Vercel frontend and Render backend

In the split deployment, Vercel serves the static Vite bundle in `dist`. Render runs FastAPI, the market engine, Syntra Prime, persistent state and MCP. The Vercel routes for `/api/*`, `/mcp` and `/workflows/*` forward requests to Render. For a single Docker container that serves both, see [Deploy the Stellar Testnet build](docs/ENGINE-REFERENCE.md#deploy-the-stellar-testnet-build).

Vercel serves workspace HTML and its versioned JavaScript from the same build. Protected routes load the same empty shell, check the session through `/api/account`, and send signed-out visitors to sign-in with a return link. Render authorizes each private API call. Direct visits to Render continue to use its server-side page redirects.

## Deploy

1. Deploy the root Dockerfile as a Render web service. Follow [Stellar deployment](STELLAR-MIGRATION.md) for its environment and persistent disk.
2. Import the same repository and branch into Vercel. Select the repository root. The `vercel.json` configuration sets the Vite preset, `npm ci`, `npm run build:ui` and `dist`.
3. The API, MCP and workflow rewrites in `vercel.json` point to `https://syntra-trust-v2-canary.onrender.com`. Update all three if the active market backend changes. The `/legacy` redirect points to the older escrow service.
4. Deploy on Vercel. Set `SYNTRA_SITE_ORIGIN` on Render to the public Vercel HTTPS origin and redeploy the Render service.
5. Check that a signed-out visit to `/account` redirects to sign-in and that you can refresh `/account` after signing in. Verify the rest of the workspace, live market updates, `/api/health` on Vercel and `/mcp` on Render.

Use the same public origin for browser visits and the Render `SYNTRA_SITE_ORIGIN` setting. If you later add a custom domain, update that setting and any configured OAuth callback URLs to match. Configure the Stellar operator and `SYNTRA_NEON_URL` on Render. The hosted market journal and account data then persist in Neon across redeployments. A persistent Render disk is the alternative for local journal storage.
