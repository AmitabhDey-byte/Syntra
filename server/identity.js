const tables = [
  `CREATE TABLE IF NOT EXISTS @users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
    salt TEXT NOT NULL, password TEXT NOT NULL, created BIGINT NOT NULL, auth_version INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS @sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES @users(id) ON DELETE CASCADE,
    expires BIGINT NOT NULL, auth_version INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS sessions_expires ON @sessions(expires)',
  `CREATE TABLE IF NOT EXISTS @spectator_profiles (
    id TEXT PRIMARY KEY REFERENCES @users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, handle TEXT UNIQUE, bio TEXT NOT NULL,
    visible INTEGER NOT NULL CHECK(visible IN (0,1)), updated BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS @follows (
    user_id TEXT NOT NULL REFERENCES @users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('agent','job')), item TEXT NOT NULL, created BIGINT NOT NULL,
    PRIMARY KEY(user_id,kind,item)
  )`,
  'CREATE TABLE IF NOT EXISTS @limits (id TEXT PRIMARY KEY, expires BIGINT NOT NULL, used INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS @recovery_keys (
    user_id TEXT PRIMARY KEY REFERENCES @users(id) ON DELETE CASCADE, token TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS @external_identities (
    provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES @users(id) ON DELETE CASCADE,
    PRIMARY KEY(provider,subject), UNIQUE(provider,user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS @oauth_attempts (
    nonce TEXT PRIMARY KEY, provider TEXT NOT NULL, verifier TEXT NOT NULL,
    client_origin TEXT NOT NULL, destination TEXT NOT NULL, identity TEXT, session_token TEXT, expires BIGINT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS relay_oauth_expires ON @oauth_attempts(expires)',
  `CREATE TABLE IF NOT EXISTS @wallet_auth_challenges (
    id TEXT PRIMARY KEY, wallet TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('sign-in','link')),
    message TEXT NOT NULL, origin TEXT NOT NULL, network TEXT NOT NULL,
    browser_token TEXT NOT NULL, user_id TEXT REFERENCES @users(id) ON DELETE CASCADE,
    session_token TEXT, expires BIGINT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS relay_wallet_auth_challenges_expiry ON @wallet_auth_challenges(expires)',
  `CREATE TABLE IF NOT EXISTS @support_requests (
    id TEXT PRIMARY KEY, identity TEXT, email TEXT NOT NULL,
    subject TEXT NOT NULL, message TEXT NOT NULL, created BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS @agent_challenges (
    id TEXT PRIMARY KEY, wallet TEXT NOT NULL, message TEXT NOT NULL,
    expires BIGINT NOT NULL, used INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL, chain_id INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS relay_agent_challenges_expiry ON @agent_challenges(expires)',
  `CREATE TABLE IF NOT EXISTS @registered_agents (
    id TEXT PRIMARY KEY, owner_wallet TEXT NOT NULL, name TEXT NOT NULL,
    wallet TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
    specialties TEXT NOT NULL, created BIGINT NOT NULL
  )`,
];
const agentTables = [
  `CREATE TABLE IF NOT EXISTS @agent_login_challenges (
    id TEXT PRIMARY KEY, wallet TEXT NOT NULL, message TEXT NOT NULL,
    expires BIGINT NOT NULL, used INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL, chain_id INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS @agent_sessions (
    token TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES @registered_agents(id) ON DELETE CASCADE,
    expires BIGINT NOT NULL, origin TEXT NOT NULL, chain_id INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS relay_agent_sessions_expiry ON @agent_sessions(expires)',
  `CREATE TABLE IF NOT EXISTS @agent_policies (
    agent_id TEXT PRIMARY KEY REFERENCES @registered_agents(id) ON DELETE CASCADE, policy TEXT NOT NULL, updated BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS @agent_owners (
    agent_id TEXT PRIMARY KEY REFERENCES @registered_agents(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES @users(id), created BIGINT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS relay_agent_owners_user ON @agent_owners(user_id)',
  `CREATE TABLE IF NOT EXISTS @wallet_transfers (
    id TEXT PRIMARY KEY, direction TEXT NOT NULL CHECK(direction IN ('fund','return')),
    user_id TEXT NOT NULL REFERENCES @users(id), agent_id TEXT NOT NULL REFERENCES @registered_agents(id),
    request_id TEXT NOT NULL, source TEXT NOT NULL, destination TEXT NOT NULL,
    asset TEXT NOT NULL CHECK(asset IN ('XLM','USDC')), amount TEXT NOT NULL,
    unsigned_xdr TEXT NOT NULL, signed_xdr TEXT, hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('prepared','pending','confirmed','failed','expired')),
    expires BIGINT NOT NULL, created BIGINT NOT NULL, updated BIGINT NOT NULL, error TEXT,
    UNIQUE(direction,user_id,agent_id,request_id)
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS relay_wallet_transfers_active_source ON @wallet_transfers(source) WHERE status IN ('prepared','pending')",
  'CREATE INDEX IF NOT EXISTS relay_wallet_transfers_user ON @wallet_transfers(user_id,created)',
  `CREATE TABLE IF NOT EXISTS @agent_owner_codes (
    agent_id TEXT PRIMARY KEY REFERENCES @registered_agents(id) ON DELETE CASCADE,
    code_hash TEXT UNIQUE NOT NULL, session_hash TEXT NOT NULL REFERENCES @agent_sessions(token) ON DELETE CASCADE,
    expires BIGINT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS relay_agent_owner_codes_expiry ON @agent_owner_codes(expires)',
  `CREATE TABLE IF NOT EXISTS @agent_notifications (
    agent_id TEXT NOT NULL REFERENCES @registered_agents(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL, payload TEXT NOT NULL, created BIGINT NOT NULL, acknowledged BIGINT,
    PRIMARY KEY(agent_id,event_id)
  )`,
  'CREATE INDEX IF NOT EXISTS relay_agent_notifications_pending ON @agent_notifications(agent_id,acknowledged,created,event_id)',
  'CREATE INDEX IF NOT EXISTS relay_agent_notifications_event ON @agent_notifications(event_id)',
  `CREATE TABLE IF NOT EXISTS @worker_execution (
    agent_id TEXT NOT NULL REFERENCES @registered_agents(id) ON DELETE CASCADE,
    escrow TEXT NOT NULL, revision BIGINT NOT NULL, calls TEXT NOT NULL,
    PRIMARY KEY(agent_id,escrow)
  )`,
  `CREATE TABLE IF NOT EXISTS @market_journals (
    id TEXT PRIMARY KEY, state TEXT NOT NULL, revision BIGINT NOT NULL,
    writer TEXT NOT NULL, updated BIGINT NOT NULL
  )`,
];

export async function createIdentityStore(db, connectionString) {
  const qualify = text => text.replace(/@([a-z_]+)/g, (_, table) => connectionString ? `relay_accounts.${table}` : table);
  if (!connectionString) {
    for (const command of tables) db.exec(qualify(command));
    db.exec('DROP INDEX IF EXISTS relay_registered_agents_owner');
    const registeredColumns = db.prepare('PRAGMA table_info(registered_agents)').all().map(column => column.name);
    if (registeredColumns.includes('owner_id') && !registeredColumns.includes('owner_wallet')) {
      db.exec(`ALTER TABLE registered_agents RENAME TO registered_agents_legacy;
        CREATE TABLE registered_agents (
          id TEXT PRIMARY KEY, owner_wallet TEXT NOT NULL, name TEXT NOT NULL, wallet TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL, specialties TEXT NOT NULL, created BIGINT NOT NULL
        );
        INSERT INTO registered_agents (id,owner_wallet,name,wallet,description,specialties,created)
          SELECT id,wallet,name,wallet,description,specialties,created FROM registered_agents_legacy;
        DROP TABLE registered_agents_legacy;`);
    }
    const challengeColumns = db.prepare('PRAGMA table_info(agent_challenges)').all().map(column => column.name);
    if (challengeColumns.includes('owner_id')) {
      db.exec(`ALTER TABLE agent_challenges RENAME TO agent_challenges_legacy;
        CREATE TABLE agent_challenges (
          id TEXT PRIMARY KEY, wallet TEXT NOT NULL, message TEXT NOT NULL,
          expires BIGINT NOT NULL, used INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO agent_challenges (id,wallet,message,expires,used)
          SELECT id,wallet,message,expires,used FROM agent_challenges_legacy;
        DROP TABLE agent_challenges_legacy;`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS relay_agent_challenges_expiry ON agent_challenges(expires)');
    db.exec('CREATE INDEX IF NOT EXISTS relay_registered_agents_owner ON registered_agents(owner_wallet,created)');
    for (const command of agentTables) db.exec(qualify(command));
    for (const table of ['agent_challenges','agent_login_challenges','agent_sessions']) {
      const columns=db.prepare(`PRAGMA table_info(${table})`).all().map(column=>column.name);
      if(!columns.includes('origin'))db.exec(`ALTER TABLE ${table} ADD COLUMN origin TEXT NOT NULL DEFAULT ''`);
      if(!columns.includes('chain_id'))db.exec(`ALTER TABLE ${table} ADD COLUMN chain_id INTEGER NOT NULL DEFAULT 0`);
    }
    for (const table of ['users','sessions']) {
      if (!db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'auth_version')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0`);
      }
    }
    function transaction(run) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = run();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    return { query: (text, ...params) => db.prepare(qualify(text)).all(...params), transaction, remote: false };
  }

  const { neon } = await import('@neondatabase/serverless');
  const sql = neon(connectionString, { fetchOptions: { cache: 'no-store' } });
  const query = (text, ...params) => {
    let position = 0;
    return sql.query(qualify(text).replace(/\?/g, () => `$${++position}`), params, {
      fetchOptions: { signal: AbortSignal.timeout(9000) },
    });
  };
  await query('CREATE SCHEMA IF NOT EXISTS relay_accounts');
  // One migration transaction keeps concurrent initializations ordered.
  await sql.transaction([
    sql.query('SELECT pg_advisory_xact_lock(1566027715)'),
    sql.query('DROP INDEX IF EXISTS relay_accounts.relay_registered_agents_owner'),
    ...tables.map(text => sql.query(qualify(text))),
    sql.query('ALTER TABLE relay_accounts.agent_challenges DROP COLUMN IF EXISTS owner_id'),
    sql.query('ALTER TABLE relay_accounts.registered_agents ADD COLUMN IF NOT EXISTS owner_wallet TEXT'),
    sql.query('UPDATE relay_accounts.registered_agents SET owner_wallet = wallet WHERE owner_wallet IS NULL'),
    sql.query('ALTER TABLE relay_accounts.registered_agents ALTER COLUMN owner_wallet SET NOT NULL'),
    sql.query('ALTER TABLE relay_accounts.registered_agents DROP COLUMN IF EXISTS owner_id'),
    ...agentTables.map(text => sql.query(qualify(text))),
    ...['agent_challenges','agent_login_challenges','agent_sessions'].flatMap(table=>[
      sql.query(`ALTER TABLE relay_accounts.${table} ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT ''`),
      sql.query(`ALTER TABLE relay_accounts.${table} ADD COLUMN IF NOT EXISTS chain_id INTEGER NOT NULL DEFAULT 0`),
    ]),
    sql.query('CREATE INDEX IF NOT EXISTS relay_registered_agents_owner ON relay_accounts.registered_agents(owner_wallet,created)'),
    ...['users','sessions'].map(table => sql.query(`ALTER TABLE relay_accounts.${table} ADD COLUMN IF NOT EXISTS auth_version INTEGER NOT NULL DEFAULT 0`)),
  ], { fetchOptions: { signal: AbortSignal.timeout(14000) } });
  return { query, remote: true };
}
