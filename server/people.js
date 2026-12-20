import { randomBytes } from 'node:crypto';
import { normalizeEmail, validEmail } from './accounts.js';
import { HttpError } from './http.js';

export const profileId = /^[a-f0-9]{32}$/;
export const profileHandle = /^[a-z0-9][a-z0-9_-]{2,23}$/;
const forbidden = /[\p{Cc}\p{Cf}]/u;

export async function createProfiles(db, identity) {
  db.exec(`CREATE TABLE IF NOT EXISTS spectator_profiles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, handle TEXT UNIQUE, bio TEXT NOT NULL,
    visible INTEGER NOT NULL CHECK(visible IN (0,1)), updated INTEGER NOT NULL
  )`);

  async function byId(id) {
    return db.prepare('SELECT * FROM spectator_profiles WHERE id = ?').get(id);
  }

  const view = (record, account) => ({
    id: account.id, name: record?.name || account.name, handle: record?.handle || '',
    bio: record?.bio || '', visible: Boolean(record?.visible), joined: Number(account.created),
  });

  async function own(account) { return view(await byId(account.id),account); }

  async function visible(key, viewer) {
    if (!profileId.test(key) && !profileHandle.test(key)) return null;
    const record = profileId.test(key) ? await byId(key) :
      db.prepare('SELECT * FROM spectator_profiles WHERE handle = ?').get(key);
    const id = record?.id || (profileId.test(key) ? key : null);
    if (!id || (!record?.visible && id !== viewer?.id)) return null;
    const [account] = await identity.query('SELECT id,name,created FROM @users WHERE id = ?',id);
    return account ? view(record,account) : null;
  }

  async function update(account, input) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const handle = typeof input.handle === 'string' ? input.handle.trim().toLowerCase().replace(/^@/,'') : '';
    const bio = typeof input.bio === 'string' ? input.bio.trim().replaceAll('\r\n','\n') : '';
    if (name.length < 2 || name.length > 50 || forbidden.test(name)) throw new HttpError(422,'Use a display name of 2–50 characters.');
    if (handle && !profileHandle.test(handle)) throw new HttpError(422,'Use 3–24 letters, numbers, underscores, or hyphens for your handle.');
    if (bio.length > 260 || forbidden.test(bio.replaceAll('\n',''))) throw new HttpError(422,'Keep your description under 261 characters.');
    if (typeof input.visible !== 'boolean') throw new HttpError(422,'Choose a profile visibility.');
    const values = {name,handle:handle || null,bio,visible:input.visible,updated:Date.now()};
    try {
      db.prepare(`INSERT INTO spectator_profiles VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,handle=excluded.handle,bio=excluded.bio,visible=excluded.visible,updated=excluded.updated`)
        .run(account.id,name,values.handle,bio,Number(values.visible),values.updated);
    } catch (error) {
      if (String(error.message).includes('UNIQUE constraint failed: spectator_profiles.handle')) {
        throw new HttpError(409,'That handle is already in use. Choose another.');
      }
      throw error;
    }
    return view(values,account);
  }

  return {own,visible,update};
}

export function createSupport(identity, limiter) {
  async function submit(request, body, user) {
    const email=normalizeEmail(user?.email || body.email);
    const subject=typeof body.subject==='string' ? body.subject.trim() : '';
    const message=typeof body.message==='string' ? body.message.trim() : '';
    if (!validEmail(email) || subject.length < 4 || subject.length > 90 || message.length < 12 || message.length > 2500 || forbidden.test(subject)) {
      throw new HttpError(422,'Enter a reply email, a subject of 4–90 characters, and a message of 12–2,500 characters.');
    }
    await Promise.all([limiter.take(`contact-address:${request.socket.remoteAddress}`,6),limiter.take(`contact-email:${email}`,3)]);
    const reference=randomBytes(9).toString('hex');
    await identity.query('INSERT INTO @support_requests VALUES (?,?,?,?,?,?)',reference,user?.id || null,email,subject,message,Date.now());
    return reference;
  }
  return {submit};
}
