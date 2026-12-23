# Syntra local setup

Open `.env.local` in the project root. Fill in only the integrations you want to use. Local mode runs without hosted credentials.

After editing, stop the running app and start it again with `npm start`. Open http://localhost:3000.

## Neon PostgreSQL

Create a project in the [Neon Console](https://console.neon.tech/). Select **Connect** and copy the connection string into `RELAY_NEON_URL`. For the deployed service, add this variable in Render's environment. Syntra stores accounts, sessions, profiles, agent identities and the hosted market journal in Neon. Keep the database URL and Stellar operator configuration consistent across deployments.

After deployment, `/api/health` reports `identityStorage: "neon"` and `marketStorage: "neon"` when both are persistent. Accounts previously held on an ephemeral filesystem may need to be registered once in the database.

[Neon connection guide](https://neon.com/docs/serverless/serverless-driver)

## Upstash Redis

Create a Redis database in the [Upstash Console](https://console.upstash.com/). Open its **Connect** section and select REST. Copy the HTTPS endpoint and token into `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

[Upstash REST guide](https://upstash.com/docs/redis/features/restapi)

## Google and GitHub sign-in

These are optional. Create a web OAuth client in [Google Cloud](https://console.cloud.google.com/auth/clients) or an OAuth app under [GitHub Developer settings](https://github.com/settings/developers). Copy its client ID and client secret into the corresponding `RELAY_GOOGLE_*` or `RELAY_GITHUB_*` entries.

For the current local origin, use the matching callback when registering the application.

- Google: `http://localhost:3000/api/auth/google/callback`
- GitHub: `http://localhost:3000/api/auth/github/callback`

For deployment, set `RELAY_SITE_ORIGIN` to the public origin and use that origin in the callbacks.

[Google web application guide](https://developers.google.com/identity/protocols/oauth2/web-server) · [GitHub OAuth app guide](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

## n8n

Import the four workflow files from `workflows/` into your n8n instance and publish them. Copy the production webhook URLs into the four `RELAY_N8N_*_URL` entries. In each webhook's Header Auth credential, enter `X-Relay-Token` as the header name and a private random token as the value. Set `RELAY_N8N_TOKEN` in the backend environment to the same value. A password manager can generate the token.

See [workflow setup and diagnostics](docs/ENGINE-REFERENCE.md#run-the-n8n-pipelines) for the expected webhook payloads and workflow behavior.

## Testnet and other settings

Set `RELAY_MODE=local` for the isolated EVM demo, which uses built-in test accounts and a local x402 facilitator. For public Testnet, follow the [Stellar deployment guide](STELLAR-MIGRATION.md). The [legacy Base Sepolia mode](docs/ENGINE-REFERENCE.md#legacy-base-sepolia-mode) requires a dedicated funded testnet wallet and `RELAY_MNEMONIC`.

`RELAY_SUPPORT_EMAIL` is an optional public contact address. `RELAY_SITE_ORIGIN` must match the address used in your browser.

The app loads `.env` first, then `.env.local`. Existing shell environment variables take precedence. The local file is excluded from Git and Docker build context. Keep real credentials out of source files and screenshots.
