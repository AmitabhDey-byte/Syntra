FROM rust:1.96-bookworm AS stellar-contract
WORKDIR /build
RUN rustup target add wasm32v1-none
COPY contracts/stellar/Cargo.toml contracts/stellar/Cargo.lock ./
COPY contracts/stellar/src ./src
RUN cargo build --locked --target wasm32v1-none --release

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY public ./public
COPY scripts ./scripts
COPY src ./src
COPY server/env.js server/github-issue-binding.js ./server/
COPY index.html console.html judge.html vite.config.js ./
COPY docs/evidence/x402-testnet-funding.json docs/evidence/aka-autonomous-testnet-job.json docs/evidence/trust-v2-testnet-2026-12-28.json ./docs/evidence/
RUN npm run build

FROM node:22-bookworm-slim AS worker-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM python:3.12-slim-bookworm AS production
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 PYTHONUNBUFFERED=1
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --create-home --uid 1000 syntra \
    && mkdir -p /app/data && chown syntra:syntra /app/data
COPY --from=worker-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=worker-deps /app/node_modules ./node_modules
COPY --chown=syntra:syntra backend ./backend
# Build trusted CPython machine code once; the runtime user cannot modify it.
RUN python -m backend.software_runner --precompile \
    && chmod 0444 /app/node_modules/@antonz/python-wasi/dist/python.cwasm
COPY package.json ./
COPY --from=stellar-contract --chown=syntra:syntra /build/target/wasm32v1-none/release/syntra_escrow.wasm ./artifacts/syntra_escrow.wasm
COPY --from=build --chown=syntra:syntra /app/dist ./dist
COPY --chown=syntra:syntra server ./server
COPY --chown=syntra:syntra workflows ./workflows
COPY --chown=syntra:syntra scripts/contacts.js ./scripts/contacts.js
USER syntra
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=5s --start-period=90s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["python", "-m", "backend.run"]
