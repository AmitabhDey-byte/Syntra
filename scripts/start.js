import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { syntraEnv } from '../server/env.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const dev = process.argv.includes('--dev');
const apiOnly = process.argv.includes('--api');
const python = syntraEnv('PYTHON') || (process.platform === 'win32' ? 'python' : 'python3');
const env = { ...process.env };
if (dev || apiOnly) env.PORT = syntraEnv('DEV_API_PORT') || '8000';
const children = [];
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
}

function launch(command, args, childEnv) {
  const child = spawn(command, args, { cwd: root, env: childEnv, stdio: 'inherit', windowsHide: true });
  children.push(child);
  child.once('error', error => { console.error(error.message); stop(1); });
  child.once('exit', code => { if (!stopping) stop(code ?? 0); });
}

process.once('SIGINT', () => stop());
process.once('SIGTERM', () => stop());
launch(python, ['-m', 'backend.run'], env);
if (dev) {
  launch(process.execPath, ['node_modules/vite/bin/vite.js'], { ...env, SYNTRA_DEV_API: `http://127.0.0.1:${env.PORT}` });
}
