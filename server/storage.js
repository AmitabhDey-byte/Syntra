import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http.js';

const unavailable = () => new HttpError(503, 'The persistent market journal is unavailable. Financial actions are temporarily paused.');
const freshState = () => ({ protocol: 1, seq: 0, jobs: [], events: [], operations: {}, wallets: {}, deployment: {} });
const record = value => value && typeof value === 'object' && !Array.isArray(value);

function parseState(payload) {
  let state;
  try { state = JSON.parse(payload); }
  catch { throw new Error('Invalid market journal JSON.'); }
  if (state?.protocol !== 1 || !Number.isSafeInteger(state.seq) || state.seq < 0 ||
      !Array.isArray(state.jobs) || !Array.isArray(state.events) ||
      !record(state.operations) || !record(state.wallets) || !record(state.deployment)) {
    throw new Error('Invalid market journal or unsupported version.');
  }
  return state;
}

function readState(file) {
  if (file) {
    try { return parseState(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return freshState();
}

function fileWriter(file) {
  // SQLite's native file lock is released on exit, including an unclean shutdown.
  // Keep the lock in a separate, stable file because the JSON inode is replaced.
  const lock = new DatabaseSync(`${file}.writer.sqlite`);
  try {
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5) throw new Error('The market journal is already open by another process.', { cause: error });
    throw error;
  }
}

function replaceCheckpoint(file, payload) {
  const next = `${file}.${randomUUID()}.next`;
  try {
    writeFileSync(next, payload, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(next, file);
    // Node cannot open a directory for syncing on Windows.
    if (process.platform !== 'win32') {
      const parent = openSync(dirname(file), 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  } catch (error) {
    try { rmSync(next, { force: true }); } catch { /* Preserve the checkpoint error. */ }
    throw error;
  }
}

export function openStore(file) {
  let writer;
  if (file) {
    file = resolve(file);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    file = join(realpathSync(dirname(file)), basename(file));
    try { file = realpathSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    writer = fileWriter(file);
  }
  let state;
  try { state = readState(file); }
  catch (error) { writer?.close(); throw error; }
  let healthy = true;
  let closed = false;
  return {
    state,
    storage: file ? 'file' : 'memory',
    get healthy() { return healthy && !closed; },
    async flush() {
      if (!healthy || closed) throw unavailable();
    },
    async close() {
      if (closed) return;
      closed = true;
      writer?.close();
    },
    save() {
      if (closed) throw unavailable();
      if (!file) return;
      healthy = false;
      replaceCheckpoint(file, JSON.stringify(state));
      healthy = true;
    },
  };
}

/** Neon owns the deployed journal. Existing file data can bootstrap a new row.
 * Active Neon workers never write that file because it cannot carry DB fencing. */
export async function openNeonStore(identity, file, id) {
  const { query } = identity;
  const writer = randomUUID();
  let [claimed] = await query('UPDATE @market_journals SET writer=? WHERE id=? RETURNING state,revision', writer, id);
  if (!claimed) {
    [claimed] = await query(`INSERT INTO @market_journals (id,state,revision,writer,updated)
      VALUES (?,?,0,?,?) ON CONFLICT(id) DO UPDATE SET writer=excluded.writer
      RETURNING state,revision`, id, JSON.stringify(readState(file)), writer, Date.now());
  }
  if (!claimed) throw new Error('Could not acquire the persistent market journal.');
  const state = parseState(claimed.state);
  let revision = Number(claimed.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid market journal revision.');

  let generation = 0;
  let committed = 0;
  let checkpoint;
  let queue = Promise.resolve();
  let background;
  let closing;
  let fenced = false;
  let healthy = true;

  function fail(isFenced = false) {
    fenced ||= isFenced;
    healthy = false;
    throw unavailable();
  }

  async function synchronize() {
    // Keep the same bytes and revision across indeterminate commit responses,
    // even if additional changes have already advanced the in-memory generation.
    checkpoint ||= { target: generation, payload: JSON.stringify(state), base: revision };
    const { target, payload, base } = checkpoint;
    let next;
    try {
      const [row] = await query(`UPDATE @market_journals SET state=?,revision=revision+1,updated=?
        WHERE id=? AND writer=? AND revision=? RETURNING revision`, payload, Date.now(), id, writer, base);
      next = row && Number(row.revision);
    } catch {
      // PostgreSQL may have committed before the response was lost.
    }
    if (next !== base + 1) {
      let current;
      try { [current] = await query('SELECT writer,revision,state FROM @market_journals WHERE id=?', id); }
      catch { fail(); }
      if (!current || current.writer !== writer) fail(true);
      const persisted = Number(current.revision);
      if (persisted !== base + 1 || current.state !== payload) fail(persisted !== base);
      next = persisted;
    }
    revision = next;
    committed = target;
    checkpoint = undefined;
    healthy = true;
  }

  function enqueue({ requireWriter = false } = {}) {
    const target = generation;
    const operation = queue.then(async () => {
      if (fenced) throw unavailable();
      while (committed < target) await synchronize();
      if (!requireWriter) return;
      let current;
      try { [current] = await query('SELECT writer,revision FROM @market_journals WHERE id=?', id); }
      catch { fail(); }
      if (!current || current.writer !== writer || Number(current.revision) !== revision) fail(true);
      healthy = true;
    });
    queue = operation.catch(() => {});
    return operation;
  }

  const timer = setInterval(() => {
    if (!background && !fenced && (committed < generation || !healthy)) {
      background = enqueue({ requireWriter: !healthy }).catch(() => {}).finally(() => { background = undefined; });
    }
  }, 1000).unref();

  return {
    state,
    storage: 'neon',
    get healthy() { return healthy && !fenced && !closing; },
    save() {
      if (closing) throw unavailable();
      generation++;
    },
    async flush(options) {
      if (closing) throw unavailable();
      await enqueue(options);
    },
    async close() {
      clearInterval(timer);
      closing ||= fenced ? queue : enqueue();
      await closing;
    },
  };
}
