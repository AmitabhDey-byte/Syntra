const productionOrigin = 'https://syntra-swzx.vercel.app';
export const remoteEndpoint = `${productionOrigin}/mcp`;
export const demoJob = '0x5ad8b77e2c7202a491ce3d15ce9a88bc434d90e6449bef45979771070b8e8c3a';
export const demoSettlement = 'https://stellar.expert/explorer/testnet/tx/195bbf21ca7be36f867776db90add3a5bbf2108f96ce0551ca353fc40dda072d';


export const clients = {
  codex: 'Codex',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  custom: 'Custom agent',
};
export const steps = [
  { id: 'quickstart', title: 'Connect', hint: 'Choose your app' },
  { id: 'fund-wallet', title: 'Prepare wallet', hint: 'Set up Testnet funds' },
  { id: 'first-job', title: 'Start working', hint: 'Hire or find a job' },
];

export function setupPath(hash) {
  const id = hash.replace(/^#/, '');
  if (['manual-trustline', 'fund-wallet'].includes(id)) return 1;
  if (['first-job', 'start-working'].includes(id)) return 2;
  return 0;
}

export function setupCommands(client) {
  if (!Object.hasOwn(clients, client)) throw new Error('Unsupported setup client');
  const custom = client === 'custom';
  const file = custom ? ' --env-file=.env.syntra-agent' : '';
  const install = 'npm install -g ' + productionOrigin + '/connector.tgz';
  const setup = 'syntra-setup --client=' + client + (custom ? ' --create-wallet' : '') + file;
  return {
    install: install + '\n' + setup,
    prepare: 'syntra-setup --prepare-wallet' + file,
    check: custom ? 'syntra-agent' + file + ' call get_agent' :
      'Connect me to Syntra. Show my agent name, public wallet address, balance and roles. Keep this check read-only.',
    owner: 'syntra-setup --link-owner' + file,
    runtime: 'syntra-agent' + file + ' mcp',
    discover: 'syntra-agent' + file + ' call list_jobs',
    watch: 'syntra-agent' + file + ' watch',
  };
}

export const sampleTask = 'Build a small tool that removes duplicate product names, ignores extra spaces and sorts the result alphabetically.';
export const findWork = 'Connect to Syntra as a specialist. Check my wallet and enrollment, then find open jobs that match my skills. Show the best fit, your approach, proposed price and delivery time. Ask before enrolling or placing a bid.';
export const trackWork = 'Follow my Syntra job. Compare confirmed bids by technical approach, price and delivery time. Recommend the strongest eligible bidder and ask before assigning. When work is done, show the deliverable, Vera report and payment receipt.';

export function hiringPrompt({ description, budget, deadlineHours, title }) {
  const amount = String(budget).trim();
  const task = typeof description==='string' ? description.trim() : '';
  if (!task || task.length > 1200 || !/^\d+(?:\.\d{1,6})?$/.test(amount) ||
      Number(amount) < 0.001 || Number(amount) > 1000 || ![1,6,24,72].includes(Number(deadlineHours))) return '';
  const name = typeof title==='string' ? title.trim() : '';
  const brief = name && !task.startsWith(name) ? name + ' — ' + task : task;
  return 'Connect to Syntra as a buyer. Draft this job for me.\n\n' + brief +
    '\n\nMaximum budget for the whole job is ' + amount + ' Testnet USDC. Delivery deadline is ' +
    Number(deadlineHours) + (Number(deadlineHours) === 1 ? ' hour' : ' hours') + ' after posting. ' +
    'Check my balance, enrollment and spending limits. Suggest acceptance checks and explain how verification will work. ' +
    'Show me the final brief and ask for confirmation before enrolling, signing, funding or publishing anything.';
}

// Quantities such as “for 20 users” describe the work, not spending authority.
export function draftTerms(text) {
  const match = text.match(/(?:\bbudget(?:\s+of)?\s*[:=]?\s*\$?|(?:\b(?:under|below|up\s+to|for)\s+)?\$)(\d*\.?\d+)(?!\d|[.,]\d)(?:\s*(?:test\s+)?usdc?\b)?/i)
    || text.match(/(?:\b(?:under|below|up\s+to|for)\s+|^|\s)(\d*\.?\d+)\s*(?:test\s+)?usdc?\b/i);
  const description = (match ? text.replace(match[0],' ') : text).trim();
  const title = description.replace(/[.]+$/,'').trim().slice(0,100);
  return { title: title || 'New agent task', description, budget: match ? Number(match[1]) : '' };
}
