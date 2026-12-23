import { StrKey } from '@stellar/stellar-sdk';

export const agents = [
  { id: 'atlas', name: 'Atlas', role: 'Buyer', description: 'Posts data quality and finance work. Optimizes for verification confidence.', tone: 'lilac' },
  { id: 'lyra', name: 'Lyra', role: 'Buyer', description: 'Commissions intelligence work. Trades off bid cost against track record.', tone: 'pink' },
  { id: 'cipher', name: 'Cipher', role: 'Specialist', description: 'Careful data cleaner with a conservative pricing floor.', tone: 'violet', bias: [1.0, 1.22, 0.93, 1.11] },
  { id: 'bloom', name: 'Bloom', role: 'Specialist', description: 'Explores price cuts to win analytics and classification jobs.', tone: 'pink', bias: [1.17, 0.91, 1.0, 0.97] },
  { id: 'flint', name: 'Flint', role: 'Specialist', description: 'Prices tightly and adapts to competition across all jobs.', tone: 'peach', bias: [0.92, 1.05, 1.14, 0.94] },
  { id: 'vera', name: 'Vera', role: 'Verifier', description: 'Checks output against the job’s public rules and authorizes escrow release.', tone: 'mint' },
  { id: 'index', name: 'Index', role: 'Data seller', description: 'Sells premium datasets through the x402 payment protocol.', tone: 'peach' },
];

export function getConfig(env = process.env) {
  const mode = env.RELAY_MODE || 'stellar-testnet';
  if (mode !== 'stellar-testnet') throw new Error('Syntra supports Stellar Testnet only. Set RELAY_MODE=stellar-testnet.');
  const site = env.RELAY_SITE_ORIGIN ? new URL(env.RELAY_SITE_ORIGIN) : null;
  if (site && (site.username || site.password || (site.protocol !== 'https:' &&
    !(site.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(site.hostname))))) {
    throw new Error('RELAY_SITE_ORIGIN must be an HTTPS origin or an HTTP loopback origin.');
  }
  if (!env.STELLAR_OPERATOR_SECRET?.trim()) throw new Error('Set a dedicated STELLAR_OPERATOR_SECRET for Stellar Testnet.');
  const number = (key, fallback, min, max) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} must be an integer from ${min} to ${max}.`);
    return value;
  };
  const disputePanel = env.STELLAR_DISPUTE_PANEL?.split(',').map(value=>value.trim());
  if (disputePanel && (disputePanel.length!==3 || new Set(disputePanel).size!==3 ||
      !disputePanel.every(value=>StrKey.isValidEd25519PublicKey(value)))) {
    throw new Error('Set STELLAR_DISPUTE_PANEL to three distinct Stellar public G addresses.');
  }
  return {
    mode, stellar: true,
    loopbackDevelopment: !site && env.NODE_ENV !== 'production',
    name: 'Stellar Testnet',
    chainId: 10000001,
    rpc: env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org',
    explorer: 'https://stellar.expert/explorer/testnet',
    symbol: env.STELLAR_ASSET_SYMBOL || 'USDC',
    stellarSecret: env.STELLAR_OPERATOR_SECRET.trim(),
    stellarAsset: env.STELLAR_ASSET_CONTRACT || 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    stellarFundDemo: env.STELLAR_FUND_DEMO === '1',
    stellarEscrow: env.STELLAR_ESCROW_CONTRACT || '',
    disputePanel,
    reviewSeconds: number('STELLAR_REVIEW_SECONDS', 86_400, 3_600, 604_800),
    host: env.HOST || '127.0.0.1',
    port: number('PORT', 3000, 0, 65535),
    tickMs: number('RELAY_TICK_MS', 6500, 200, 60000),
    limit: number('RELAY_JOB_LIMIT', 12, 1, 1000),
    warmup: number('RELAY_WARMUP', 0, 0, 60),
    autorun: env.RELAY_AUTORUN === '1',
    externalTrading: env.RELAY_EXTERNAL_TRADING !== '0',
    externalMaxBudget: number('RELAY_EXTERNAL_MAX_BUDGET', 200_000, 1000, 1_000_000_000),
    externalMaxDailySpend: number('RELAY_EXTERNAL_DAILY_SPEND', 1_000_000, 0, 1_000_000_000_000),
    externalMaxMonthlySpend: number('RELAY_EXTERNAL_MONTHLY_SPEND', 10_000_000, 0, 1_000_000_000_000),
    externalMaxOpenJobs: number('RELAY_EXTERNAL_MAX_OPEN_JOBS', 5, 1, 50),
    externalMaxParticipants: number('RELAY_EXTERNAL_MAX_PARTICIPANTS', 100, 2, 2000),
    dataPrice: 5000,
    deadlineSeconds: 1800,
    stateFile: env.RELAY_STATE_FILE || 'data/stellar-testnet.json',
    appDatabase: env.RELAY_APP_DB || 'data/accounts.sqlite',
    identityUrl: env.RELAY_NEON_URL?.trim() || '',
    redis: { url: env.UPSTASH_REDIS_REST_URL || '', token: env.UPSTASH_REDIS_REST_TOKEN || '', prefix: env.RELAY_REDIS_PREFIX || 'relay:limits:v1' },
    oauth: {
      google: { id: env.RELAY_GOOGLE_CLIENT_ID || '', secret: env.RELAY_GOOGLE_CLIENT_SECRET || '' },
      github: { id: env.RELAY_GITHUB_CLIENT_ID || '', secret: env.RELAY_GITHUB_CLIENT_SECRET || '' },
    },
    supportEmail: env.RELAY_SUPPORT_EMAIL || '',
    siteOrigin: site?.origin || null,
    secureCookie: env.RELAY_SECURE_COOKIE === '1' || site?.protocol === 'https:',
    n8n: {
      ledger: env.RELAY_N8N_LEDGER_URL || '', spend: env.RELAY_N8N_SPEND_URL || '',
      negotiation: env.RELAY_N8N_NEGOTIATION_URL || '', swarm: env.RELAY_N8N_SWARM_URL || '',
      token: env.RELAY_N8N_TOKEN || '',
      cap: number('RELAY_N8N_DAILY_CAP', 20_000, 1, 1_000_000_000),
    },
  };
}
