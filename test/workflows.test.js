import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';

test('committed n8n workflow exports match the generator output', () => {
  const output = execFileSync(process.execPath, ['scripts/build-workflows.js', '--check'], { encoding: 'utf8' });
  assert.equal((output.match(/Verified /g) || []).length, 4);
});
