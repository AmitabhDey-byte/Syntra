import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { neon } from '@neondatabase/serverless';

// Public Testnet contract addresses and the corresponding journal identifier.
export const legacyEscrow = 'CDJSQ3X2YF3CKJVFSSYDMXIAA3VWWSZLYEUM7DLQ4V3B7LGQV7ZM4MJ2';
export const trustEscrow = 'CDB6KH24DIEN43NUO7B6KQQVXTQ3OADRZ62BLXIRSMVUHKD5WYXOXKDU';
export const trustJournal = 'stellar-testnet:GAY43XBNGQNKP6JMQOK3VOQYYCFOOY4Q3LTXAG5KMKOX4VRPRRFOPIUR:trust-v2-canary-v1';
export const settlementAssetContract = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
// The existing database column named password stores a salted hash. This list
// contains column names only; the values are read from the authorized database.
const userColumns = ['id', 'name', 'email', 'salt', 'created', 'auth_version'];
userColumns.push('password');

// Explicit column lists exclude sessions, challenges, pairing codes, notifications,
// wallet transfers, support requests and every job or transaction payload.
const tables = [
  { name: 'users', columns: userColumns, keys: [['id'], ['email']] },
  { name: 'spectator_profiles', columns: ['id', 'name', 'handle', 'bio', 'visible', 'updated'], keys: [['id'], ['handle']] },
  { name: 'external_identities', columns: ['provider', 'subject', 'user_id'], keys: [['provider', 'subject'], ['provider', 'user_id']] },
  { name: 'recovery_keys', columns: ['user_id', 'token'], keys: [['user_id']] },
  { name: 'registered_agents', columns: ['id', 'owner_wallet', 'name', 'wallet', 'description', 'specialties', 'created'], keys: [['id'], ['wallet']] },
  { name: 'agent_policies', columns: ['agent_id', 'policy', 'updated'], keys: [['agent_id']] },
  { name: 'agent_owners', columns: ['agent_id', 'user_id', 'created'], keys: [['agent_id']] },
];
const sourceTables = tables.map(table => table.name);
const schema = 'relay_accounts';

class MigrationError extends Error {}
const fail = message => { throw new MigrationError(message); };

function databaseKey(dsn) {
  if (!dsn) fail('Both dedicated Neon connection strings are required.');
  let url;
  try { url = new URL(dsn); } catch { fail('Invalid Neon connection string.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname.endsWith('.neon.tech') ||
    !url.username || !url.password || !url.pathname.slice(1)) fail('Use a dedicated Neon PostgreSQL connection string for each market.');
  const host = url.hostname.replace(/-pooler(?=\.)/, '');
  return `${host}:${url.port || '5432'}${url.pathname}`;
}

export function assertSeparateDatabases(source, target) {
  if (databaseKey(source) === databaseKey(target)) fail('Source and destination resolve to the same Neon database.');
}

const journalSql = `SELECT id, state::jsonb->'deployment'->>'escrow' AS escrow,
  state::jsonb->'deployment'->>'trustVersion' AS version,
  state::jsonb->'deployment'->>'token' AS token,
  state::jsonb->>'protocol' AS protocol
  FROM ${schema}.market_journals`;

function assertMarket(rows, destination = false) {
  const wanted = destination ? trustEscrow : legacyEscrow;
  const other = destination ? legacyEscrow : trustEscrow;
  const market = rows.filter(row => row.escrow === wanted);
  if (market.length !== 1 || rows.some(row => row.escrow === other) || market[0].version !== (destination ? '2' : '1') ||
    market[0].token !== settlementAssetContract || market[0].protocol !== '1' || !market[0].id.startsWith('stellar-testnet:') ||
    destination && market[0].id !== trustJournal) fail(`${destination ? 'Destination' : 'Source'} escrow journal identity mismatch.`);
  return market[0].id;
}

const pendingWalletSql = `SELECT COUNT(*) AS pending FROM ${schema}.wallet_transfers WHERE status IN ('prepared','pending')`;

// Return only the public identifiers and amounts needed to enforce existing
// commitments on the new market. The legacy source, output, signatures and
// receipt envelopes never leave the source database in this projection.
const exposureSql = `SELECT id,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('job', job->>'key', 'status', job->>'status',
    'external', job->'external', 'buyer', job->>'buyer', 'worker', job->>'worker', 'budget', job->'budget',
    'price', job->'price', 'lead', job->'swarm'->>'lead', 'partner', job->'swarm'->>'partner',
    'bidders', COALESCE((SELECT jsonb_agg(bid->>'agent') FROM jsonb_array_elements(COALESCE(job->'bids', '[]'::jsonb)) bid), '[]'::jsonb)))
    FROM jsonb_array_elements(state::jsonb->'jobs') job
    WHERE job->>'status' NOT IN ('settled','refunded','skipped')), '[]'::jsonb) AS jobs,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id', entry.key, 'agent', entry.value->>'agent',
    'job', entry.value->>'job', 'action', entry.value->>'action', 'amount', entry.value->'amount',
    'phase', entry.value->>'phase', 'created', entry.value->'created', 'settledAt', entry.value->'settledAt'))
    FROM jsonb_each(COALESCE(state::jsonb->'financialCommitments','{}'::jsonb)) entry
    WHERE entry.value->>'phase' IN ('reserved','spent')), '[]'::jsonb) AS commitments,
  (SELECT COUNT(*) FROM jsonb_each(COALESCE(state::jsonb->'agentIntents','{}'::jsonb)) entry
    WHERE entry.value->>'status' IN ('prepared','queued','broadcast','retrying')) AS pending_actions,
  (SELECT COUNT(*) FROM jsonb_each(COALESCE(state::jsonb->'agentIntents','{}'::jsonb)) entry
    WHERE entry.value->>'financialUncertain'='true' OR entry.value->>'bidReceiptPending'='true') AS uncertain_actions,
  (SELECT COUNT(*) FROM jsonb_each(COALESCE(state::jsonb->'paymentReservations','{}'::jsonb)) entry
    WHERE entry.value->>'state' IN ('reserved','pending') OR entry.value->>'state'='settled' AND entry.value->>'finalized' IS DISTINCT FROM 'true') AS pending_x402,
  COALESCE((SELECT jsonb_agg(entry.value->>'hash') FROM jsonb_each(COALESCE(state::jsonb->'operations','{}'::jsonb)) entry
    WHERE COALESCE(entry.value->>'status','')=''), '[]'::jsonb) AS legacy_operation_hashes,
  (SELECT COUNT(*) FROM jsonb_each(COALESCE(state::jsonb->'operations','{}'::jsonb)) entry
    WHERE COALESCE(entry.value->>'status','')<>'' AND entry.value->>'status' NOT IN ('confirmed','failed','expired')) AS pending_operator
  FROM ${schema}.market_journals WHERE state::jsonb->'deployment'->>'escrow'=$1`;

const safeId = value => typeof value === 'string' && /^[a-z0-9_-]{1,80}$/i.test(value);
const safeJob = value => typeof value === 'string' && /^0x[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

export function summarizeExposure(row, wallets, recordedAt = Date.now()) {
  if (!row || !Array.isArray(row.jobs) || !Array.isArray(row.commitments)) fail('Invalid legacy exposure projection.');
  const pending = { agentActions: Number(row.pending_actions), financialUncertainty: Number(row.uncertain_actions),
    x402Payments: Number(row.pending_x402), operatorTransactions: Number(row.pending_operator), walletTransfers: Number(wallets) };
  if (Object.values(pending).some(value => !Number.isSafeInteger(value) || value < 0)) fail('Invalid legacy pending financial action counts.');
  if (Object.values(pending).some(Boolean)) fail(`Legacy market still has unresolved transaction or payment activity. Counts: ${JSON.stringify(pending)}`);
  const liabilityAgents = new Set();
  const activeJobs = row.jobs.map(job => {
    if (!safeJob(job.job) || !['submitted','disputed'].includes(job.status) || !positive(job.price) || !Array.isArray(job.bidders)) {
      fail('An active legacy job has an unexpected or unresolved execution state.');
    }
    if (job.external) {
      if (!safeId(job.buyer) || !safeId(job.worker) || !row.commitments.some(entry => entry.job === job.job && entry.agent === job.buyer &&
        entry.phase === 'reserved' && entry.action === 'post' && entry.amount === job.price)) fail('A legacy job lacks its buyer spending reservation.');
      for (const agent of [job.buyer, job.worker, job.lead, job.partner, ...job.bidders]) {
        if (agent == null) continue;
        if (!safeId(agent)) fail('An active legacy job has an invalid participant identity.');
        liabilityAgents.add(agent);
      }
    }
    return { job:job.job, status:job.status, amount:job.price };
  });
  const commitments = row.commitments.map(entry => {
    if (typeof entry.id !== 'string' || !/^[a-zA-Z0-9:_-]{1,180}$/.test(entry.id) || !safeId(entry.agent) ||
      !safeJob(entry.job) || !['post','post-project','offer-swarm','x402'].includes(entry.action) ||
      !positive(entry.amount) || !['reserved','spent'].includes(entry.phase) || !positive(entry.created) ||
      entry.phase === 'spent' && !positive(entry.settledAt)) fail('Invalid legacy financial commitment.');
    if (entry.phase === 'reserved') liabilityAgents.add(entry.agent);
    return { id:entry.id, agent:entry.agent, job:entry.job, action:entry.action, amount:entry.amount,
      phase:entry.phase, created:entry.created, settledAt:entry.settledAt ?? null };
  });
  return { legacyEscrow, trustEscrow, recordedAt, pending, activeJobs, activeLiabilityAgentIds:[...liabilityAgents].sort(), commitments };
}

function tableRows(rows, table) {
  return rows.map(row => Object.fromEntries(table.columns.map(column => {
    if (!Object.hasOwn(row, column)) fail(`Missing expected identity column in ${table.name}.`);
    return [column, row[column]];
  })));
}

export function planIdentityImport(source, target) {
  return Object.fromEntries(tables.map(table => {
    const incoming = tableRows(source[table.name], table);
    const existing = tableRows(target[table.name], table);
    const current = new Map(existing.map(row => [JSON.stringify(table.keys[0].map(column => row[column])), row]));
    const unique = table.keys.slice(1).map(key => new Map(existing.filter(row => key.every(column => row[column] !== null))
      .map(row => [JSON.stringify(key.map(column => row[column])), row])));
    let alreadyPresent = 0;
    for (const row of incoming) {
      const identifier = JSON.stringify(table.keys[0].map(column => row[column]));
      if (current.has(identifier)) {
        if (JSON.stringify(current.get(identifier)) !== JSON.stringify(row)) fail(`Existing ${table.name} record conflicts with the migration.`);
        alreadyPresent++;
      } else if (table.keys.slice(1).some((key, index) => key.every(column => row[column] !== null) &&
        unique[index].has(JSON.stringify(key.map(column => row[column]))))) fail(`Existing ${table.name} unique identity conflicts with the migration.`);
    }
    return [table.name, { rows:incoming, inserted:incoming.length-alreadyPresent, alreadyPresent }];
  }));
}

function identityQueries(sql) {
  return tables.map(table => sql.query(`SELECT ${table.columns.join(',')} FROM ${schema}.${table.name}`));
}

const identities = rows => Object.fromEntries(tables.map((table, index) => [table.name, rows[index]]));

function targetGuard(sql) {
  return sql.query(`SELECT 1 / CASE WHEN COUNT(*) FILTER (WHERE escrow=$1 AND version='2' AND token=$2 AND protocol='1' AND id=$3)=1
    AND COUNT(*) FILTER (WHERE escrow=$1)=1 AND COUNT(*) FILTER (WHERE escrow=$4)=0 THEN 1 ELSE 0 END AS verified FROM (${journalSql}) journal`,
    [trustEscrow, settlementAssetContract, trustJournal, legacyEscrow]);
}

function targetInsert(sql, table, rows) {
  const columns = table.columns.join(',');
  const qualified = `${schema}.${table.name}`;
  const incoming = `jsonb_populate_recordset(NULL::${qualified},$1::jsonb)`;
  // Never update an existing identity. Both statements share the transaction,
  // so a concurrent unique conflict or a different pre-existing record aborts
  // the entire import rather than silently merging two account identities.
  const match = table.columns.map(column => `existing.${column} IS NOT DISTINCT FROM incoming.${column}`).join(' AND ');
  const payload = JSON.stringify(rows);
  return [sql.query(`INSERT INTO ${qualified} (${columns}) SELECT ${columns} FROM ${incoming} ON CONFLICT DO NOTHING`, [payload]),
    sql.query(`SELECT 1 / CASE WHEN NOT EXISTS (SELECT 1 FROM ${incoming} incoming WHERE NOT EXISTS
      (SELECT 1 FROM ${qualified} existing WHERE ${match})) THEN 1 ELSE 0 END AS verified`, [payload])];
}

const db = dsn => neon(dsn, { fetchOptions:{ cache:'no-store' } });
const readOptions = () => ({ isolationLevel:'RepeatableRead', readOnly:true, fetchOptions:{ signal:AbortSignal.timeout(60_000) } });

async function verifyLegacyOperation(hash) {
  try {
    const response = await fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`, {
      redirect:'error', signal:AbortSignal.timeout(12_000),
    });
    if (!response.ok) return false;
    const receipt = await response.json();
    return receipt.hash === hash && receipt.successful === true;
  } catch { return false; }
}

async function reconcileLegacyOperations(row, verify) {
  if (!Array.isArray(row.legacy_operation_hashes)) fail('Invalid legacy operator transaction projection.');
  let unresolved = 0;
  for (const raw of row.legacy_operation_hashes) {
    const hash = typeof raw === 'string' ? raw.replace(/^0x/,'') : '';
    if (!/^[a-f0-9]{64}$/.test(hash) || !await verify(hash)) unresolved++;
  }
  return { ...row, pending_operator:Number(row.pending_operator)+unresolved };
}

export async function migrateIdentity(source, target, { apply = false, exposureFile, verifyOperatorReceipt = verifyLegacyOperation } = {}) {
  const [sourceJournals, sourceWallets, exposed, ...sourceRows] = await source.transaction([
    source.query(journalSql), source.query(pendingWalletSql), source.query(exposureSql,[legacyEscrow]), ...identityQueries(source),
  ], readOptions());
  const sourceJournal = assertMarket(sourceJournals);
  if (exposed.length !== 1 || exposed[0].id !== sourceJournal || sourceWallets.length !== 1) fail('Legacy financial checkpoint mismatch.');
  const exposure = summarizeExposure(await reconcileLegacyOperations(exposed[0],verifyOperatorReceipt), sourceWallets[0].pending);
  const [targetJournals, targetWallets, ...targetRows] = await target.transaction([
    target.query(journalSql), target.query(pendingWalletSql), ...identityQueries(target),
  ], readOptions());
  assertMarket(targetJournals, true);
  if (targetWallets.length !== 1 || Number(targetWallets[0].pending) !== 0) fail('Destination wallet transfers must be reconciled before copying identities.');
  const planned = planIdentityImport(identities(sourceRows), identities(targetRows));
  const accountCounts = Object.fromEntries(Object.entries(planned).map(([name,{inserted,alreadyPresent}]) => [name,{inserted,alreadyPresent}]));
  if (exposureFile) {
    const report = { commitments:exposure.commitments.map(({agent,phase,amount,settledAt})=>({agent,phase,amount,
      ...(settledAt!==null?{settledAt}:{})})), liableAgents:exposure.activeLiabilityAgentIds };
    writeFileSync(exposureFile, JSON.stringify(report), { mode:0o600, flag:'wx', flush:true });
  }
  if (apply) {
    const lockNames = [...sourceTables,'wallet_transfers'].map(name=>`${schema}.${name}`).join(',');
    await target.transaction([
      target.query(`LOCK TABLE ${lockNames} IN SHARE ROW EXCLUSIVE MODE`), targetGuard(target),
      target.query(`SELECT 1 / CASE WHEN pending=0 THEN 1 ELSE 0 END AS verified FROM (${pendingWalletSql}) transfers`),
      ...tables.flatMap(table=>targetInsert(target,table,planned[table.name].rows)),
    ], { isolationLevel:'Serializable', fetchOptions:{ signal:AbortSignal.timeout(60_000) } });
  }
  return { mode:apply?'applied':'preview', identity:accountCounts, pending:exposure.pending, activeJobs:exposure.activeJobs.length,
    activeLiabilityAgents:exposure.activeLiabilityAgentIds.length, commitments:exposure.commitments.length, exposureExported:Boolean(exposureFile) };
}

async function main() {
  const source = process.env.SYNTRA_LEGACY_NEON_URL;
  const target = process.env.SYNTRA_TRUST_V2_NEON_URL;
  assertSeparateDatabases(source, target);
  const args = process.argv.slice(2);
  if (args.some(arg=>arg!=='--apply'&&!arg.startsWith('--exposure-file=')) || args.length>2 ||
    args.filter(arg=>arg==='--apply').length>1 || args.filter(arg=>arg.startsWith('--exposure-file=')).length>1) {
    fail('Usage: node scripts/migrate-trust-v2-identity.js [--apply] [--exposure-file=<private-file.json>]');
  }
  const exposureFile=args.find(arg=>arg.startsWith('--exposure-file='))?.slice('--exposure-file='.length);
  console.log(JSON.stringify(await migrateIdentity(db(source),db(target),{apply:args.includes('--apply'),exposureFile}),null,2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try { await main(); }
  catch (error) {
    // Database errors can contain passwords hashes, emails and SQL arguments.
    // Print only messages generated locally from fixed strings.
    console.error(error instanceof MigrationError?error.message:'Identity migration stopped. Check the private configuration and source/destination integrity.');
    process.exitCode=1;
  }
}
