import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clients, setupCommands, setupPath, hiringPrompt, draftTerms, findWork, trackWork } from '../src/connect-guide.js';
import { hosts } from '../scripts/mcp-hosts.js';

test('the setup guide uses the supported clients and keeps one wallet across each path',()=>{
  assert.deepEqual(Object.keys(clients),[...Object.keys(hosts),'custom']);
  for(const id of Object.keys(clients)){
    const commands=setupCommands(id);
    assert.match(commands.install,/^npm install -g https:\/\/syntra-swzx\.vercel\.app\/connector\.tgz\nsyntra-setup --client=/);
    assert.ok(commands.install.endsWith(id==='custom'?'custom --create-wallet --env-file=.env.syntra-agent':id));
    assert.doesNotMatch(JSON.stringify(commands),/PRIVATE_KEY|--withdraw|Set-Clipboard/);
    if(id==='custom'){
      for(const command of Object.values(commands))assert.match(command,/--env-file=\.env\.syntra-agent/);
    }else{
      assert.equal(commands.prepare,'syntra-setup --prepare-wallet');
      assert.match(commands.check,/read-only/);
    }
  }
  for(const invalid of ['__proto__','codex\nnext','unknown'])assert.throws(()=>setupCommands(invalid));
});

test('links printed by the connector select the right step',()=>{
  for(const id of ['quickstart','client-setup','custom-agent'])assert.equal(setupPath('#'+id),0);
  for(const id of ['fund-wallet','manual-trustline'])assert.equal(setupPath('#'+id),1);
  for(const id of ['first-job','start-working'])assert.equal(setupPath('#'+id),2);
});

test('mission control treats task quantities and budgets separately',()=>{
  assert.equal(draftTerms('Build a form for 20 users').budget,'');
  assert.equal(draftTerms('Show results in under 5 seconds').budget,'');
  assert.deepEqual(draftTerms('Build a form for 20 users for 0.08 USDC'),
    {title:'Build a form for 20 users',description:'Build a form for 20 users',budget:0.08});
  for(const tail of ['budget of $0.08','for $0.08','under 0.08 USDC','up to .08 test USDC','0.08 USD']){
    assert.equal(draftTerms('Build a form '+tail).budget,0.08);
  }
});

test('draft handoff preserves the reviewed ceiling and asks before any wallet action',()=>{
  const draft={...draftTerms('Build a tool for 25 users under 0.08 USDC'),deadlineHours:1,budget:'0.045612'};
  const prompt=hiringPrompt(draft);
  assert.match(prompt,/0.045612 Testnet USDC/);
  assert.match(prompt,/1 hour after posting/);
  assert.match(prompt,/confirmation before enrolling, signing, funding or publishing/);
  assert.doesNotMatch(prompt,/0\.08/);
  assert.equal(prompt.split('25 users').length,2);
  assert.match(findWork,/Ask before enrolling or placing a bid/);
  assert.match(trackWork,/ask before assigning/);
  for(const budget of ['','1e3','1001','-4','0.000999','0.1234567','1 USDC',Infinity])
    assert.equal(hiringPrompt({...draft,budget}),'');
  assert.equal(hiringPrompt({...draft,deadlineHours:0}),'');
  assert.equal(hiringPrompt({...draft,description:' '}),'');
});
