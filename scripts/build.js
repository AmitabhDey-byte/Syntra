import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

const names = ['RelayEscrow', 'RelayTestUSD'];
const root = new URL('../', import.meta.url);

export async function compile() {
  const sources = {};
  for (const name of names) {
    const file = `${name}.sol`;
    sources[file] = { content: await readFile(new URL(`contracts/${file}`, root), 'utf8') };
  }
  const input = {
    language: 'Solidity', sources,
    settings: {
      evmVersion: 'cancun', optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const result = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = result.errors?.filter(issue => issue.severity === 'error') || [];
  if (errors.length) throw new Error(errors.map(issue => issue.formattedMessage).join('\n'));
  return Object.fromEntries(names.map(name => {
    const artifact = result.contracts[`${name}.sol`][name];
    return [name, { abi: artifact.abi, bytecode: `0x${artifact.evm.bytecode.object}` }];
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  await mkdir(new URL('artifacts/', root), { recursive: true });
  for (const [name, artifact] of Object.entries(await compile())) {
    await writeFile(new URL(`artifacts/${name}.json`, root), JSON.stringify(artifact, null, 2));
    console.log(`Compiled ${name}`);
  }
  process.env.NODE_ENV ||= 'production';
  await import('./build-ui.js');
  const landingTemplate = await readFile(new URL('../src/landing-template.html', import.meta.url), 'utf8');
  if (landingTemplate.includes('<!-- HERO START -->') && landingTemplate.includes('<!-- HERO END -->')) {
    await import('./standalone.js');
  } else {
    console.log('Skipped the standalone canopy export; the active landing page has no isolated canopy section.');
  }
}
