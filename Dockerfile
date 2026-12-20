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
COPY contracts ./contracts
COPY public ./public
COPY scripts ./scripts
COPY src ./src
COPY index.html console.html vite.config.js ./
RUN npm run build

FROM node:22-bookworm-slim AS worker-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM python:3.12-slim-bookworm AS production
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 RELAY_MODE=stellar-testnet PYTHONUNBUFFERED=1
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --create-home --uid 1000 relay \
    && mkdir -p /app/data && chown relay:relay /app/data
COPY --from=worker-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=worker-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build --chown=relay:relay /app/artifacts ./artifacts
COPY --from=stellar-contract --chown=relay:relay /build/target/wasm32v1-none/release/syntra_escrow.wasm ./artifacts/syntra_escrow.wasm
COPY --from=build --chown=relay:relay /app/dist ./dist
COPY --chown=relay:relay backend ./backend
COPY --chown=relay:relay server ./server
COPY --chown=relay:relay workflows ./workflows
COPY --chown=relay:relay scripts/contacts.js ./scripts/contacts.js
USER relay
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=5s --start-period=90s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["python", "-m", "backend.run"]
