import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { getCookie, HttpError, makeCookie } from './http.js';

const derive = promisify(scrypt);
const sessionMs = 7 * 24 * 60 * 60 * 1000;
const saltForMissing = randomBytes(16);
const validPassword = value => typeof value === 'string' && value.length >= 10 && value.length <= 128;
const passwordHash = (password, salt) => derive(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
export const normalizeEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const validEmail = value => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && !/[\p{Cc}\p{Cf}]/u.test(value);
export const checksum = value => createHash('sha256').update(value).digest('hex');
export const stellarWalletProvider = 'stellar-wallet';
export const stellarWalletNetwork = 'stellar:testnet';
const walletEmailPrefix = 'wallet:';

const dbDirMode = 0o700;
const dbFileMode = 0o600;
const dbSuffixes = ['', '-wal', '-shm', '-journal'];

function isPosix() {
  return process.platform !== 'win32';
}

export function verifyDatabasePermissions(path) {
  if (path === ':memory:' || !isPosix()) return;
  const dir = dirname(path);
  const dirMode = statSync(dir).mode & 0o777;
  if (dirMode & 0o077) {
    throw new Error(`Database directory ${dir} must be owner-only (0700), found ${dirMode.toString(8)}.`);
  }
  for (const suffix of dbSuffixes) {
    const file = `${path}${suffix}`;
    if (!existsSync(file)) continue;
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) {
      throw new Error(`Database file ${file} must be owner-only (0600), found ${mode.toString(8)}.`);
    }
  }
}

function restrictDatabasePermissions(path) {
  if (path === ':memory:' || !isPosix()) return;
  const dir = dirname(path);
  if (dir !== '.' && dir !== '/') chmodSync(dir, dbDirMode);
  for (const suffix of dbSuffixes) {
    const file = `${path}${suffix}`;
    if (existsSync(file)) chmodSync(file, dbFileMode);
  }
  verifyDatabasePermissions(path);
}

export function openAppDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: dbDirMode });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  restrictDatabasePermissions(path);
  return db;
}

export function createAccounts(identity, limiter, config) {
  const { query } = identity;
  const first = async (...args) => (await query(...args))[0];
  const find = email => first('SELECT * FROM @users WHERE email = ?', email);
  const byId = id => first('SELECT * FROM @users WHERE id = ?', id);
  const userColumns = 'id,name,email,salt,password,created';
  const cookieName = config.secureCookie ? '__Host-relay_session' : 'relay_session';
  const cookie = (value, age) => makeCookie(cookieName, value, age, config.secureCookie);
  const tokenFrom = request => getCookie(request, cookieName);
  const ownerView = ({id,name,email,created,password}) => {
    const hasEmail = !email.startsWith(walletEmailPrefix);
    return {id,name,email:hasEmail?email:null,created:Number(created),passwordEnabled:hasEmail&&Boolean(password)};
  };

  function sessionFromHash(key) {
    return first(`SELECT u.* FROM @sessions AS s JOIN @users AS u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires > ? AND s.auth_version = u.auth_version`, key, Date.now());
  }

  async function session(request) {
    const token = tokenFrom(request);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const sessionKey = checksum(token);
    const record = await sessionFromHash(sessionKey);
    return record ? { ...ownerView(record), sessionKey } : null;
  }

  async function requireUser(request) {
    const user = await session(request);
    if (!user) throw new HttpError(401, 'Sign in to continue.');
    return user;
  }

  async function issueSession(account, request) {
    const old = tokenFrom(request);
    if (old && /^[a-f0-9]{64}$/.test(old)) await query('DELETE FROM @sessions WHERE token = ?', checksum(old));
    const now = Date.now();
    await query('DELETE FROM @sessions WHERE expires <= ?', now);
    const token = randomBytes(32).toString('hex');
    await query('INSERT INTO @sessions (token,user_id,expires,auth_version) VALUES (?,?,?,?)',
      checksum(token), account.id, now + sessionMs, account.auth_version);
    return { user: ownerView(account), cookie: cookie(token, sessionMs / 1000) };
  }

  async function authenticate(request, operation, body) {
    const email = normalizeEmail(body.email);
    const password = body.password;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!validEmail(email) || !validPassword(password) ||
      (operation === 'register' && (name.length < 2 || name.length > 50 || /[\p{Cc}\p{Cf}]/u.test(name)))) {
      throw new HttpError(422, 'Enter a valid email, a password of 10–128 characters, and a name of 2–50 characters when registering.');
    }
    await Promise.all([limiter.take(`auth-address:${request.socket.remoteAddress}`,60),limiter.take(`auth-account:${email}`,7)]);
    let account = operation === 'login' ? await find(email) : null;
    const salt = operation === 'register' ? randomBytes(16) : account?.password ? Buffer.from(account.salt, 'hex') : saltForMissing;
    const result = await passwordHash(password, salt);
    if (operation === 'register') {
      account = await first(`INSERT INTO @users (${userColumns}) VALUES (?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING RETURNING *`,
        randomBytes(16).toString('hex'), name, email, salt.toString('hex'), result.toString('hex'), Date.now());
      if (!account) throw new HttpError(409, 'An account already uses that email. Try signing in.');
    } else if (!account?.password || !timingSafeEqual(result, Buffer.from(account.password, 'hex')) ||
      (await find(email))?.auth_version !== account.auth_version) {
      throw new HttpError(401, 'Email or password is incorrect.');
    }
    const resultSession = await issueSession(account, request);
    await limiter.reset(`auth-account:${email}`).catch(() => {});
    return resultSession;
  }

  async function signOut(request) {
    const token = tokenFrom(request);
    if (token && /^[a-f0-9]{64}$/.test(token)) await query('DELETE FROM @sessions WHERE token = ?', checksum(token));
    return cookie('', 0);
  }

  const following = id => query('SELECT kind,item FROM @follows WHERE user_id = ? ORDER BY created DESC,item', id);

  async function follow(id, kind, item, enabled) {
    if (enabled) {
      const items = await following(id);
      if (items.length >= 100 && !items.some(entry => entry.kind === kind && entry.item === item)) throw new HttpError(422, 'Your watchlist can hold up to 100 items.');
      await query('INSERT INTO @follows VALUES (?,?,?,?) ON CONFLICT DO NOTHING', id, kind, item, Date.now());
    } else await query('DELETE FROM @follows WHERE user_id = ? AND kind = ? AND item = ?', id, kind, item);
    return following(id);
  }

  async function confirmPassword(user, password) {
    if (!validPassword(password)) throw new HttpError(422, 'Enter your current password.');
    await limiter.take(`account-security:${user.id}`,10);
    const record = await byId(user.id);
    if (!record?.password) throw new HttpError(422, 'Set a password before creating a recovery key.');
    const result = await passwordHash(password, Buffer.from(record.salt,'hex'));
    if (!timingSafeEqual(result, Buffer.from(record.password,'hex'))) throw new HttpError(401, 'Current password is incorrect.');
    return record;
  }

  async function updatePassword(record, hash, salt, recoveryHash = null) {
    const password = hash.toString('hex');
    const saltHex = salt.toString('hex');
    const update = `UPDATE @users SET salt = ?, password = ?, auth_version = auth_version + 1
      WHERE id = ? AND auth_version = ? RETURNING id`;
    if (identity.remote) {
      const guarded = update.replace(' RETURNING', recoveryHash ? ' AND EXISTS (SELECT 1 FROM @recovery_keys WHERE user_id = ? AND token = ?) RETURNING' : ' RETURNING');
      const [row] = await query(`WITH changed AS (${guarded}),
        revoked AS (DELETE FROM @sessions AS s USING changed WHERE s.user_id = changed.id),
        consumed AS (DELETE FROM @recovery_keys AS r USING changed WHERE r.user_id = changed.id)
        SELECT id FROM changed`, saltHex, password, record.id, record.auth_version, ...(recoveryHash ? [record.id,recoveryHash] : []));
      if (!row) throw new HttpError(recoveryHash ? 401 : 409, recoveryHash ? 'Email or recovery key is incorrect.' : 'Your credentials changed. Sign in and try again.');
      return;
    }
    identity.transaction(() => {
      if (recoveryHash && !query('DELETE FROM @recovery_keys WHERE user_id = ? AND token = ? RETURNING user_id',record.id,recoveryHash).length) {
        throw new HttpError(401, 'Email or recovery key is incorrect.');
      }
      if (!query(update,saltHex,password,record.id,record.auth_version).length) throw new HttpError(409, 'Your credentials changed. Sign in and try again.');
      query('DELETE FROM @sessions WHERE user_id = ?',record.id);
      query('DELETE FROM @recovery_keys WHERE user_id = ?',record.id);
    });
  }

  async function changePassword(user, current, replacement) {
    if (!user.email) throw new HttpError(422,'This wallet account has no email address. Use your wallet to sign in.');
    if (!validPassword(replacement) || replacement === current) throw new HttpError(422, 'Choose a different password of 10–128 characters.');
    const record = user.passwordEnabled ? await confirmPassword(user, current) : await sessionFromHash(user.sessionKey);
    if (!record || (!user.passwordEnabled && record.password)) throw new HttpError(401,'Sign in again before updating your password.');
    const salt = randomBytes(16);
    await updatePassword(record,await passwordHash(replacement,salt),salt);
  }

  async function issueRecovery(user, password) {
    if (!user.email) throw new HttpError(422,'This wallet account has no email recovery method.');
    const record = await confirmPassword(user,password);
    const raw = randomBytes(24).toString('hex');
    const [updated] = await query(`INSERT INTO @recovery_keys (user_id,token) SELECT id,? FROM @users WHERE id = ? AND auth_version = ?
      ON CONFLICT(user_id) DO UPDATE SET token = excluded.token RETURNING user_id`,checksum(raw),user.id,record.auth_version);
    if (!updated) throw new HttpError(409,'Your credentials changed. Sign in and try again.');
    return raw.match(/.{1,8}/g).join('-');
  }

  async function recover(request, body) {
    const email = normalizeEmail(body.email);
    const key = typeof body.key === 'string' ? body.key.trim().toLowerCase().replaceAll('-','') : '';
    if (!validEmail(email) || !/^[a-f0-9]{48}$/.test(key) || !validPassword(body.password)) {
      throw new HttpError(422,'Enter your email, recovery key, and a password of 10–128 characters.');
    }
    await Promise.all([limiter.take(`recovery-address:${request.socket.remoteAddress}`,20),limiter.take(`recovery-account:${email}`,7)]);
    const record = await find(email);
    const backup = record ? await first('SELECT token FROM @recovery_keys WHERE user_id = ?',record.id) : null;
    const hashed = checksum(key);
    if (!backup || !timingSafeEqual(Buffer.from(backup.token,'hex'),Buffer.from(hashed,'hex'))) {
      throw new HttpError(401,'Email or recovery key is incorrect.');
    }
    const salt = randomBytes(16);
    await updatePassword(record,await passwordHash(body.password,salt),salt,hashed);
  }

  const external = (provider,subject) => first(`SELECT u.* FROM @users AS u JOIN @external_identities AS e ON e.user_id = u.id
    WHERE e.provider = ? AND e.subject = ?`,provider,subject);
  const connections = id => query('SELECT provider FROM @external_identities WHERE user_id = ? ORDER BY provider',id);

  async function walletFor(userId) {
    const record=await first('SELECT subject FROM @external_identities WHERE provider = ? AND user_id = ?',stellarWalletProvider,userId);
    if (!record?.subject.startsWith(`${stellarWalletNetwork}:`)) return null;
    return {address:record.subject.slice(stellarWalletNetwork.length+1),network:stellarWalletNetwork};
  }

  // Wallet ownership has been proved by the single-use wallet challenge before
  // this method is called. Keep wallet identities and email identities distinct.
  async function signInWithWallet(request, address, attempt) {
    const subject=`${stellarWalletNetwork}:${address}`;
    let owner=await external(stellarWalletProvider,subject);
    if (attempt.mode==='link') {
      const initiator=await sessionFromHash(attempt.session_token);
      const current=await session(request);
      if (!initiator || current?.sessionKey!==attempt.session_token || initiator.id!==attempt.user_id) {
        throw new HttpError(401,'Sign in again before linking your wallet.');
      }
      if (owner?.id!==initiator.id) {
        if (owner) throw new HttpError(409,'This wallet is already linked to another Syntra account.');
        // Recheck the exact session in the same database statement as the link.
        const linked=await first(`INSERT INTO @external_identities (provider,subject,user_id)
          SELECT ?,?,u.id FROM @sessions s JOIN @users u ON u.id=s.user_id
          WHERE s.token=? AND u.id=? AND s.expires>? AND s.auth_version=u.auth_version
          ON CONFLICT DO NOTHING RETURNING user_id`,stellarWalletProvider,subject,attempt.session_token,initiator.id,Date.now());
        if (!linked) {
          if (!(await sessionFromHash(attempt.session_token))) throw new HttpError(401,'Sign in again before linking your wallet.');
          owner=await external(stellarWalletProvider,subject);
          if (owner?.id!==initiator.id) throw new HttpError(409,'A different wallet or account is already linked.');
        }
      }
      return issueSession(initiator,request);
    }
    if (await session(request)) throw new HttpError(409,'Sign out before signing in with a different account.');
    if (!owner) {
      const id=randomBytes(16).toString('hex');
      // An intentionally non-email value satisfies existing NOT NULL/UNIQUE
      // schemas, cannot enter the email authentication path, and is never
      // returned to clients. This avoids altering existing user records.
      const email=`${walletEmailPrefix}${subject}`;
      const name=`Stellar wallet ${address.slice(0,6)}…${address.slice(-4)}`;
      const insert=`INSERT INTO @users (${userColumns}) VALUES (?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING RETURNING *`;
      const values=[id,name,email,'','',Date.now()];
      try {
        if (identity.remote) {
          const linked=await first(`WITH created AS (${insert})
            INSERT INTO @external_identities (provider,subject,user_id)
            SELECT ?,?,id FROM created RETURNING user_id`,...values,stellarWalletProvider,subject);
          if (linked) owner=await byId(linked.user_id);
        } else {
          owner=identity.transaction(()=>{
            const [record]=query(insert,...values);
            if (record) query('INSERT INTO @external_identities (provider,subject,user_id) VALUES (?,?,?)',
              stellarWalletProvider,subject,id);
            return record;
          });
        }
      } catch (error) {
        if (error.code!=='23505'&&!String(error.message).includes('UNIQUE constraint failed')) throw error;
        // A concurrent successful link/sign-in wins. The transaction rolls
        // back the prospective user, so no orphan wallet accounts remain.
      }
      owner ||= await external(stellarWalletProvider,subject);
      if (!owner) throw new HttpError(409,'Your wallet account could not be linked. Try signing in again.');
    }
    return issueSession(owner,request);
  }

  async function signInWithProvider(request, provider, profile, attempt) {
    const { subject,email,name } = profile;
    let owner = await external(provider,subject);
    if (attempt.identity) {
      const initiator = await sessionFromHash(attempt.session_token);
      if (!initiator || initiator.id !== attempt.identity) throw new HttpError(401,'Sign in again before linking a provider.');
      if (initiator.email !== email) throw new HttpError(422,'Use a provider account with the same email as your Relay account.');
      if (owner?.id === initiator.id) return null;
      if (owner) throw new HttpError(409,'This sign-in provider is already linked to another Relay account.');
      const [linked] = await query('INSERT INTO @external_identities VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING user_id',provider,subject,initiator.id);
      if (!linked) throw new HttpError(409,'This Relay account already has a different identity for that provider.');
      return null;
    }
    if (!owner) {
      const id = randomBytes(16).toString('hex');
      const insert = `INSERT INTO @users (${userColumns}) VALUES (?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING RETURNING *`;
      const values = [id,name,email,'','',Date.now()];
      if (identity.remote) {
        const [written] = await query(`WITH created AS (${insert})
          INSERT INTO @external_identities SELECT ?,?,id FROM created RETURNING user_id`,...values,provider,subject);
        owner = written ? await byId(written.user_id) : await external(provider,subject);
      } else {
        owner = identity.transaction(() => {
          const [record] = query(insert,...values);
          if (record) query('INSERT INTO @external_identities VALUES (?,?,?)',provider,subject,id);
          return record;
        }) || await external(provider,subject);
      }
      if (!owner) throw new HttpError(409,'Sign in with your existing account first, then link this provider in account settings.');
    }
    return issueSession(owner,request);
  }

  return { session,requireUser,authenticate,signOut,following,follow,changePassword,issueRecovery,recover,signInWithProvider,signInWithWallet,walletFor,connections,ownerView };
}
