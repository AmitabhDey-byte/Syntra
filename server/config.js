import { StrKey } from '@stellar/stellar-sdk';
import { syntraEnv } from './env.js';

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
  const setting = name => syntraEnv(name, env);
  const mode = setting('MODE') || 'stellar-testnet';
  if (mode !== 'stellar-testnet') throw new Error('Syntra supports Stellar Testnet only. Set SYNTRA_MODE=stellar-testnet.');
  const siteOrigin = setting('SITE_ORIGIN');
  const site = siteOrigin ? new URL(siteOrigin) : null;
  if (site && (site.username || site.password || (site.protocol !== 'https:' &&
    !(site.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(site.hostname))))) {
    throw new Error('SYNTRA_SITE_ORIGIN must be an HTTPS origin or an HTTP loopback origin.');
  }
  if (!env.STELLAR_OPERATOR_SECRET?.trim()) throw new Error('Set a dedicated STELLAR_OPERATOR_SECRET for Stellar Testnet.');
  const number = (key, fallback, min, max) => {
    const raw = key.startsWith('SYNTRA_') ? setting(key.slice('SYNTRA_'.length)) : env[key];
    const value = Number(raw ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} must be an integer from ${min} to ${max}.`);
    return value;
  };
  const disputePanel = env.STELLAR_DISPUTE_PANEL?.split(',').map(value=>value.trim());
  if (disputePanel && (disputePanel.length!==3 || new Set(disputePanel).size!==3 ||
      !disputePanel.every(value=>StrKey.isValidEd25519PublicKey(value)))) {
    throw new Error('Set STELLAR_DISPUTE_PANEL to three distinct Stellar public G addresses.');
  }
  const marketJournalId=setting('MARKET_JOURNAL_ID')?.trim()||null;
  if(marketJournalId&&!/^[a-zA-Z0-9_-]{8,64}$/.test(marketJournalId))throw new Error('Use an 8–64 character market journal identifier.');
  const canaryWalletSetting=setting('CANARY_WALLETS');
  const canaryWallets=canaryWalletSetting===undefined?null:canaryWalletSetting.split(',').map(wallet=>wallet.trim());
  if(canaryWallets&&(canaryWallets.length>100||new Set(canaryWallets).size!==canaryWallets.length||
    !canaryWallets.every(wallet=>StrKey.isValidEd25519PublicKey(wallet))))throw new Error('SYNTRA_CANARY_WALLETS must contain distinct Stellar public G addresses.');
  const archiveMarket=setting('ARCHIVE_MARKET')==='1';
  if(archiveMarket&&(setting('NEW_JOBS')!=='0'||setting('EXTERNAL_TRADING')!=='0'||setting('REQUIRE_EXISTING_ESCROW')!=='1'))
    throw new Error('An archived market must pin its existing escrow and disable new trading.');
  let legacyExposure={commitments:[],liableAgents:[]};
  if(setting('LEGACY_EXPOSURE')!==undefined){
    try{legacyExposure=JSON.parse(setting('LEGACY_EXPOSURE'));}catch{throw new Error('Invalid legacy financial exposure snapshot.');}
    const id=value=>typeof value==='string'&&/^[a-z0-9_-]{1,64}$/.test(value);
    if(!legacyExposure||!Array.isArray(legacyExposure.commitments)||!Array.isArray(legacyExposure.liableAgents)||
      !legacyExposure.liableAgents.every(id)||!legacyExposure.commitments.every(entry=>entry&&id(entry.agent)&&
        Number.isSafeInteger(entry.amount)&&entry.amount>0&&entry.amount<=1_000_000_000_000&&
        (entry.phase==='reserved'||entry.phase==='spent'&&Number.isSafeInteger(entry.settledAt)&&entry.settledAt>0)))
      throw new Error('Invalid legacy financial exposure snapshot.');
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
    stellarVeraSecret: env.STELLAR_VERA_SECRET?.trim()||null,
    requireTrustV2:setting('REQUIRE_TRUST_V2')==='1',marketJournalId,canaryWallets,archiveMarket,legacyExposure,
    stellarAsset: env.STELLAR_ASSET_CONTRACT || 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    stellarFundDemo: env.STELLAR_FUND_DEMO === '1',
    stellarEscrow: env.STELLAR_ESCROW_CONTRACT || '',
    requireExistingEscrow: setting('REQUIRE_EXISTING_ESCROW') === '1',
    disputePanel,
    reviewSeconds: number('STELLAR_REVIEW_SECONDS', 86_400, 3_600, 604_800),
    host: env.HOST || '127.0.0.1',
    port: number('PORT', 3000, 0, 65535),
    tickMs: number('SYNTRA_TICK_MS', 6500, 200, 60000),
    limit: number('SYNTRA_JOB_LIMIT', 12, 1, 1000),
    warmup: number('SYNTRA_WARMUP', 0, 0, 60),
    autorun: setting('AUTORUN') === '1',
    newJobs: setting('NEW_JOBS') !== '0',
    externalTrading: setting('EXTERNAL_TRADING') !== '0',
    externalMaxBudget: number('SYNTRA_EXTERNAL_MAX_BUDGET', 10_000_000, 1000, 1_000_000_000),
    automatedSoftwareMaxBudget: number('SYNTRA_AUTOMATED_SOFTWARE_MAX_BUDGET', 1_000_000, 0, 1_000_000),
    externalMaxDailySpend: number('SYNTRA_EXTERNAL_DAILY_SPEND', 50_000_000, 0, 1_000_000_000_000),
    externalMaxMonthlySpend: number('SYNTRA_EXTERNAL_MONTHLY_SPEND', 200_000_000, 0, 1_000_000_000_000),
    externalMaxOpenJobs: number('SYNTRA_EXTERNAL_MAX_OPEN_JOBS', 5, 1, 50),
    externalMaxParticipants: number('SYNTRA_EXTERNAL_MAX_PARTICIPANTS', 100, 2, 2000),
    dataPrice: 5000,
    deadlineSeconds: 1800,
    stateFile: setting('STATE_FILE') || 'data/stellar-testnet.json',
    appDatabase: setting('APP_DB') || 'data/accounts.sqlite',
    identityUrl: setting('NEON_URL')?.trim() || '',
    redis: { url: env.UPSTASH_REDIS_REST_URL || '', token: env.UPSTASH_REDIS_REST_TOKEN || '', prefix: setting('REDIS_PREFIX') || 'relay:limits:v1' },
    oauth: {
      google: { id: setting('GOOGLE_CLIENT_ID') || '', secret: setting('GOOGLE_CLIENT_SECRET') || '' },
      github: { id: setting('GITHUB_CLIENT_ID') || '', secret: setting('GITHUB_CLIENT_SECRET') || '' },
    },
    supportEmail: setting('SUPPORT_EMAIL') || '',
    siteOrigin: site?.origin || null,
    secureCookie: setting('SECURE_COOKIE') === '1' || site?.protocol === 'https:',
    n8n: {
      ledger: setting('N8N_LEDGER_URL') || '', spend: setting('N8N_SPEND_URL') || '',
      negotiation: setting('N8N_NEGOTIATION_URL') || '', swarm: setting('N8N_SWARM_URL') || '',
      token: setting('N8N_TOKEN') || '',
      cap: number('SYNTRA_N8N_DAILY_CAP', 20_000, 1, 1_000_000_000),
    },
  };
}
