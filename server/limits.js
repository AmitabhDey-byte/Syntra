import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

const fixedWindow = `local count = redis.call('INCR', KEYS[1]);
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end;
return count`;
const windowMs = 15 * 60 * 1000;
const hash = key => createHash('sha256').update(key).digest('hex');

export function createLimiter(identity, settings) {
  const { url, token, prefix } = settings;
  if (Boolean(url) !== Boolean(token)) throw new Error('Set both Upstash REST URL and token.');
  let endpoint;
  let lastPrune = 0;
  if (url) {
    endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('Use an HTTPS Upstash Redis REST URL.');
    }
  }
  async function command(...args) {
    try {
      const response = await fetch(endpoint, { method:'POST', redirect:'error', signal:AbortSignal.timeout(4500),
        headers:{ authorization:`Bearer ${token}`, 'content-type':'application/json' }, body:JSON.stringify(args) });
      if (!response.ok) throw new Error('Redis rejected the command');
      const body = await response.json();
      if (body.error || body.result === undefined) throw new Error('Invalid Redis response');
      return body.result;
    } catch { throw new HttpError(503, 'Rate limiting is temporarily unavailable. Try again shortly.'); }
  }
  return {
    async take(key, max, duration = windowMs) {
      const digest = hash(key);
      let used;
      if (endpoint) used = await command('EVAL', fixedWindow, 1, `${prefix}:${digest}`, duration);
      else {
        const now = Date.now();
        if (now - lastPrune >= 60000) {
          lastPrune = now;
          await identity.query('DELETE FROM @limits WHERE expires < ?',now);
        }
        const [row] = await identity.query(`INSERT INTO @limits AS current_limit (id,expires,used) VALUES (?,?,1)
          ON CONFLICT(id) DO UPDATE SET used = CASE WHEN current_limit.expires > ? THEN current_limit.used + 1 ELSE 1 END,
          expires = CASE WHEN current_limit.expires > ? THEN current_limit.expires ELSE excluded.expires END RETURNING used`,
        digest, now + duration, now, now);
        used = row?.used;
      }
      if (!Number.isSafeInteger(Number(used)) || Number(used) < 1) throw new HttpError(503, 'Rate limiting is temporarily unavailable. Try again shortly.');
      if (Number(used) > max) throw new HttpError(429, 'Too many attempts. Try again shortly.');
    },
    async reset(key) {
      const digest = hash(key);
      if (endpoint) await command('DEL', `${prefix}:${digest}`);
      else await identity.query('DELETE FROM @limits WHERE id = ?', digest);
    },
  };
}
