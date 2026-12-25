import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';

export const hosts = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function openCodeEntry(connection) {
  return { type: 'local', command: [connection.command, ...connection.args] };
}

export function configureOpenCode(connection, env = process.env, home = homedir()) {
  if (env.OPENCODE_CONFIG_CONTENT) throw new Error('OpenCode is using inline configuration. Add the Syntra entry there.');
  const directory = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const files = env.OPENCODE_CONFIG
    ? [resolve(env.OPENCODE_CONFIG)]
    : [join(directory, 'opencode.jsonc'), join(directory, 'opencode.json')];
  const configs = files.map(file => {
    const exists = existsSync(file);
    const source = exists ? readFileSync(file, 'utf8') : '{}\n';
    const errors = [];
    const config = parse(source, errors, { allowTrailingComma: true });
    if (errors.length || !isObject(config) || (Object.hasOwn(config, 'mcp') && !isObject(config.mcp)) ||
        (Object.hasOwn(config.mcp || {}, 'servers') && !isObject(config.mcp.servers))) {
      throw new Error('OpenCode configuration could not be safely edited. Add the Syntra entry in OpenCode.');
    }
    return { file: exists ? realpathSync(file) : file, exists, source, config };
  });
  if (configs.some(({ config }) => Object.hasOwn(config.mcp || {}, 'syntra') || Object.hasOwn(config.mcp?.servers || {}, 'syntra'))) return 'existing';

  const current = configs.find(config => config.exists) || configs.at(-1);
  // OpenCode V2 accepts the V1 layout. Extend the native V2 layout if present.
  const key = current.config.mcp?.servers ? ['mcp', 'servers', 'syntra'] : ['mcp', 'syntra'];
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: current.source.includes('\r\n') ? '\r\n' : '\n' };
  const updated = applyEdits(current.source, modify(current.source, key, openCodeEntry(connection), { formattingOptions }));
  mkdirSync(dirname(current.file), { recursive: true });
  if (!current.exists) {
    writeFileSync(current.file, updated, { flag: 'wx', mode: 0o600 });
  } else {
    const temporary = `${current.file}.syntra-${randomUUID()}.tmp`;
    writeFileSync(temporary, updated, { flag: 'wx', mode: 0o600 });
    try {
      if (readFileSync(current.file, 'utf8') !== current.source) throw new Error('OpenCode configuration changed. Run setup again.');
      renameSync(temporary, current.file);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }
  return 'installed';
}

export async function installClient(connection, ask, { requested, env = process.env, spawn = spawnSync, editOpenCode = configureOpenCode } = {}) {
  const run = (id, args) => spawn(id, args, { stdio: 'ignore', windowsHide: true, timeout: 10000 }).status === 0;
  const available = id => {
    if (id !== 'opencode') return run(id, ['--version']);
    const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.ps1', ''] : [''];
    return (env.PATH || '').split(delimiter).filter(Boolean).some(folder => extensions.some(extension => existsSync(join(folder, id + extension))));
  };
  const candidates = requested ? [requested] : Object.keys(hosts).filter(available);
  if (!candidates.length) return null;
  const id = candidates.length === 1 ? candidates[0] : (await ask(`Connect to ${candidates.join(', ')} [${candidates[0]}]: `)).trim().toLowerCase() || candidates[0];
  if (!candidates.includes(id)) return null;
  if (id === 'opencode') return { id, status: editOpenCode(connection, env) };
  if (requested && !available(id)) return { id, status: 'unavailable' };
  if (run(id, ['mcp', 'get', 'syntra'])) return { id, status: 'existing' };
  const options = id === 'claude' ? ['--scope', 'user', '--transport', 'stdio'] : [];
  const installed = run(id, ['mcp', 'add', ...options, 'syntra', '--', connection.command, ...connection.args]);
  return { id, status: installed ? 'installed' : 'unavailable' };
}
