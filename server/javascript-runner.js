// Bounded guest runner. Submitted source is evaluated only inside QuickJS WASM.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten';

const validPath = path => typeof path === 'string' && /^[A-Za-z0-9._/-]{1,140}$/.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..');
const namePattern = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

function sourceFor(path, source) {
  if (!/\.(?:m?js|m?ts)$/.test(path)) throw new Error('Unsupported module');
  return /\.m?ts$/.test(path) ? stripTypeScriptTypes(source, { mode: 'transform' }) : source;
}

function jsonValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(jsonValue);
  return value !== null && typeof value === 'object' && Object.values(value).every(jsonValue);
}

async function execute(quickJS, entry) {
  const runtime = quickJS.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 250));
  const vm = runtime.newContext();
  try {
    if (!validPath(entry.path) || !namePattern.test(entry.function) || !Array.isArray(entry.args)) throw new Error('Invalid invocation');
    let value;
    if (entry.project) {
      const files = entry.files;
      runtime.setModuleLoader(name => {
        if (!validPath(name) || !Object.hasOwn(files, name)) return { error: new Error('Module is outside the submitted project') };
        try { return sourceFor(name, files[name]); }
        catch { return { error: new Error('Module cannot be compiled') }; }
      }, (base, requested) => {
        if (!requested.startsWith('./') && !requested.startsWith('../')) return { error: new Error('External dependencies are disabled') };
        const name = posix.normalize(posix.join(posix.dirname(base), requested));
        return validPath(name) ? name : { error: new Error('Module path is outside the project') };
      });
      // An independent module invokes a named export. No host objects or test
      // expected values enter the guest runtime.
      const invocation = `import { ${entry.function} as entry } from ${JSON.stringify('./' + entry.path)}; export const result = entry(...${JSON.stringify(entry.args)});`;
      const namespace = vm.unwrapResult(vm.evalCode(invocation, '__syntra_acceptance__.mjs', { type:'module' }));
      try { value = vm.getProp(namespace, 'result'); }
      finally { namespace.dispose(); }
    } else {
      vm.unwrapResult(vm.evalCode(sourceFor(entry.path, entry.code), entry.path, {type:'global'})).dispose();
      value = vm.unwrapResult(vm.evalCode(`${entry.function}(...${JSON.stringify(entry.args)})`, 'acceptance.js', {type:'global'}));
    }
    try {
      const result = vm.dump(value);
      if (!jsonValue(result)) return {ok:false,reason:'INVALID_RESULT'};
      const serialized = JSON.stringify(result);
      if (serialized === undefined || Buffer.byteLength(serialized) > 16 * 1024) return {ok:false,reason:'RESULT_LIMIT'};
      return {ok:true,result:JSON.parse(serialized)};
    } finally { value.dispose(); }
  } catch {
    // Guest messages may contain hidden inputs. Only bounded host classifications leave the runner.
    return {ok:false,reason:'EXECUTION_REJECTED'};
  } finally { vm.dispose(); runtime.dispose(); }
}

const cases = JSON.parse(readFileSync(0, 'utf8'));
if (!Array.isArray(cases) || cases.length > 8) throw new Error('Invalid verifier batch');
const quickJS = await getQuickJS();
const results = [];
for (const entry of cases) results.push(await execute(quickJS, entry));
process.stdout.write(JSON.stringify(results));
