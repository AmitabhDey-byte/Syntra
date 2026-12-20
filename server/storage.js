import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function openStore(file) {
  const fresh = { protocol: 1, seq: 0, jobs: [], events: [], operations: {}, wallets: {}, deployment: {} };
  let state = fresh;
  if (file) {
    try {
      state = JSON.parse(readFileSync(file, 'utf8'));
      if (state.protocol !== fresh.protocol) throw new Error('Unsupported market state version.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  return {
    state,
    save() {
      if (!file) return;
      const next = `${file}.${process.pid}.next`;
      writeFileSync(next, JSON.stringify(state), { mode: 0o600 });
      renameSync(next, file);
    },
  };
}
