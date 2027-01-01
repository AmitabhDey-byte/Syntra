import { readFileSync } from 'node:fs';
import { replayEscrowJournal, compareEscrowReplays } from '../server/escrow-replay.js';
import { recordedJobJournal, rehearsalJournal, replayFaults } from '../test-support/escrow-rehearsal.js';

const args = process.argv.slice(2);
const pair = args.length === 2 && args[0].startsWith('--baseline=') && args[1].startsWith('--candidate=');
if (pair) {
  const report = compareEscrowReplays(JSON.parse(readFileSync(args[0].slice(11), 'utf8')), JSON.parse(readFileSync(args[1].slice(12), 'utf8')));
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'passed') process.exitCode = 2;
} else if (args.length > 1 || args.some(arg => !/^--(?:jobs=\d+|journal=.+)$/.test(arg))) {
  console.error('Usage: node scripts/rehearse-escrow.js [--jobs=1000 | --journal=PATH | --baseline=PATH --candidate=PATH]');
  process.exitCode = 1;
} else {
  const file = args[0]?.startsWith('--journal=') && args[0].slice(10);
  if (file) {
    const report = replayEscrowJournal(JSON.parse(readFileSync(file, 'utf8')));
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = 2;
  } else {
    const count = args[0] ? Number(args[0].slice(7)) : 1_000;
    const { state, expected } = rehearsalJournal(count);
    const control = replayEscrowJournal(state);
    const controlsMatch = control.status === 'passed' && Object.entries(expected).every(([key, value]) => control.amounts[key] === value);
    // At least six standalone jobs exercise every branch used by mutations.
    const mutationState = count >= 6 ? state : rehearsalJournal(6).state;
    const faults = Object.fromEntries(Object.entries(replayFaults(mutationState)).map(([name, candidate]) => {
      const report = replayEscrowJournal(candidate);
      return [name, { detected: report.status === 'attention', incidentCount: report.incidentCount,
        categories: [...new Set(report.incidents.map(item => item.kind))] }];
    }));
    const manifest = JSON.parse(readFileSync(new URL('../docs/evidence/trust-v2-public-job.json', import.meta.url), 'utf8'));
    const recorded = replayEscrowJournal(recordedJobJournal(manifest));
    const recordedMatches = recorded.status === 'passed' && recorded.amounts.workerPaid === String(manifest.price) && recorded.amounts.held === '0';
    const copy = structuredClone(state);
    const awarded = copy.jobs.find(job => job.status === 'settled' && !job.arbitrated && !job.swarm);
    const replacement = awarded.worker + '-changed';
    awarded.worker = replacement;
    copy.events.find(event => event.job === awarded.key && event.type === 'assigned').to = replacement;
    copy.events.find(event => event.job === awarded.key && event.type === 'submitted').actor = replacement;
    const diff = compareEscrowReplays(state, copy);
    const differential = { identicalControlPassed: compareEscrowReplays(state, state).status === 'passed',
      coherentRecipientChangeDetected: diff.status === 'attention' && diff.baseline.status === 'passed' && diff.candidate.status === 'passed' &&
        diff.totalsMatch && diff.changeCount === 1, changes: diff.changes };
    const passed = controlsMatch && recordedMatches && Object.values(faults).every(item => item.detected) &&
      differential.identicalControlPassed && differential.coherentRecipientChangeDetected;
    console.log(JSON.stringify({ passed, mode: 'offline journal replay', synthetic: { standaloneJobs: count, ...control, controlsMatch },
      recordedTestnetManifest: { job: manifest.job, payoutTransaction: manifest.transactions.settle, ...recorded, matches: recordedMatches },
      faults, differential }, null, 2));
    if (!passed) process.exitCode = 2;
  }
}
