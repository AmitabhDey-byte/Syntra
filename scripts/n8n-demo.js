import { execSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../server/config.js';
import { syntraEnv } from '../server/env.js';
import { pipelines } from '../server/automations.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = resolve(syntraEnv('N8N_DEMO_HOME') || resolve(root, 'data', 'n8n-demo'));
const credentialFile = resolve(home, 'relay-credential.json');
const marker = resolve(home, 'installed-v2');
const port = Number(syntraEnv('N8N_DEMO_PORT') || 5679);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('SYNTRA_N8N_DEMO_PORT must be a valid unprivileged port.');
const n8nOrigin = `http://127.0.0.1:${port}`;
const cli = syntraEnv('N8N_CLI') || resolve(execSync('npm root -g', { encoding: 'utf8' }).trim(), 'n8n', 'bin', 'n8n');
try { await access(cli); } catch { throw new Error('Install n8n globally, or set SYNTRA_N8N_CLI to its Node.js entry point.'); }

await mkdir(home, { recursive: true, mode: 0o700 });
let credential;
try { credential = JSON.parse(await readFile(credentialFile, 'utf8')); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  credential = [{ id: 'RelayHeaderAuth01', name: 'Relay Webhook Token', type: 'httpHeaderAuth',
    data: { name: 'X-Relay-Token', value: randomBytes(32).toString('hex') } }];
  await writeFile(credentialFile, JSON.stringify(credential), { flag: 'wx', mode: 0o600 });
}

const env = { ...process.env, N8N_USER_FOLDER: home, N8N_HOST: '127.0.0.1', N8N_PORT: String(port),
  N8N_LISTEN_ADDRESS: '127.0.0.1', N8N_PROTOCOL: 'http', WEBHOOK_URL: n8nOrigin,
  N8N_RUNNERS_BROKER_PORT: String(port === 5679 ? 5680 : 5679),
  N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_TEMPLATES_ENABLED: 'false',
  N8N_SECURE_COOKIE: 'false', N8N_PERSONALIZATION_ENABLED: 'false' };

function cliProcess(args) {
  return spawn(process.execPath, [cli,...args], { cwd: root, env, windowsHide: true, stdio: ['ignore','inherit','inherit'] });
}

function cliRun(args) {
  return new Promise((done, fail) => {
    const child = cliProcess(args);
    child.once('error', fail);
    child.once('exit', code => code === 0 ? done() : fail(new Error(`n8n ${args[0]} failed (${code}).`)));
  });
}

try { await access(marker); }
catch {
  await cliRun(['import:credentials', `--input=${credentialFile}`]);
  for (const { file } of pipelines) {
    const workflow = resolve(root, 'workflows', file);
    const { id } = JSON.parse(await readFile(workflow, 'utf8'));
    await cliRun(['import:workflow', `--input=${workflow}`]);
    await cliRun(['publish:workflow', `--id=${id}`]);
  }
  await writeFile(marker, 'Syntra demo workflows v2\n');
}

const n8n = cliProcess(['start']);
let app;
let closing;
function close() {
  return closing ||= (async () => {
    if (app?.exitCode === null) app.kill('SIGTERM');
    n8n.kill();
  })();
}
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, close);

try {
  let ready = false;
  for (let attempt = 0; attempt < 110 && n8n.exitCode === null; attempt++) {
    const status = await fetch(`${n8nOrigin}/healthz/readiness`, { signal: AbortSignal.timeout(900) }).catch(() => null);
    if (status?.ok) { ready = true; break; }
    await delay(500);
  }
  if (!ready) throw new Error('The isolated n8n instance did not become ready.');
  const syntraProcessEnv = { ...process.env, SYNTRA_MODE: 'stellar-testnet',
    SYNTRA_APP_DB: syntraEnv('APP_DB') || resolve(home, 'relay-demo.sqlite'),
    SYNTRA_N8N_LEDGER_URL: `${n8nOrigin}/webhook/relay-settlements`, SYNTRA_N8N_SPEND_URL: `${n8nOrigin}/webhook/relay-x402-spend`,
    SYNTRA_N8N_NEGOTIATION_URL: `${n8nOrigin}/webhook/relay-negotiation`, SYNTRA_N8N_SWARM_URL: `${n8nOrigin}/webhook/relay-swarm`,
    SYNTRA_N8N_TOKEN: credential[0].data.value,
  };
  const config = getConfig(syntraProcessEnv);
  const syntraOrigin = `http://127.0.0.1:${config.port}`;
  const python = syntraEnv('PYTHON', syntraProcessEnv) || (process.platform === 'win32' ? 'python' : 'python3');
  app = spawn(python, ['-m', 'backend.run'], { cwd: root, env: syntraProcessEnv, windowsHide: true, stdio: 'inherit' });
  app.once('error', error => { console.error(error.message); void close(); });
  app.once('exit', () => { void close(); });
  console.log(`Syntra and n8n are available at ${syntraOrigin}/integrations and ${n8nOrigin}.`);
} catch (error) {
  await close();
  throw error;
}
