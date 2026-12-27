import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Keypair } from '@stellar/stellar-sdk';
import { RelayAgentClient } from '../scripts/agent-client.js';
import { readMcpConfig } from '../scripts/mcp-config.js';
import { root,startStellarApp } from '../test-support/stellar-app.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

let app;
before(async () => {
  app = await startStellarApp({
    SYNTRA_TEST_OAUTH_CHALLENGE:'1',
    SYNTRA_GOOGLE_CLIENT_ID:'fixture-client', SYNTRA_GOOGLE_CLIENT_SECRET:'fixture-value',
  });
});
after(async()=>{ await app?.close(); });

test('agent directory and profiles reflect live notification connections', {timeout:20_000}, async t=>{
  const { origin }=app;
  const { account,chainId }=readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:Keypair.random().secret()});
  const client=new RelayAgentClient(origin,account,{expectedChainId:chainId});
  await client.register({name:'Presence test agent',description:'Fixture for the agent presence badge.',specialties:['JavaScript']});
  const agent=await client.login();
  assert.equal((await fetch(`${origin}/api/agents`)).status,401);
  const registration=await fetch(`${origin}/api/account/register`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Presence observer',email:'presence@example.test',password:'fixture-presence-observer-passphrase'})});
  assert.equal(registration.status,201);
  const headers={cookie:registration.headers.get('set-cookie').split(';')[0]};
  const read=async path=>{
    const response=await fetch(`${origin}${path}`,{headers});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    return response.json();
  };
  const profile=()=>read(`/api/agents/${agent.id}`);
  const directory=()=>read('/api/agents');
  assert.equal((await profile()).online,false);
  const initial=await directory();
  assert.equal(initial.registered.find(item=>item.id===agent.id).online,false);
  assert.ok(initial.demo.length>0&&initial.demo.every(item=>!Object.hasOwn(item,'online')));

  const socket=new WebSocket(`${origin.replace(/^http/,'ws')}/api/agent/notifications/ws`,{headers:{authorization:`Bearer ${client.token}`}});
  t.after(()=>socket.close());
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('Agent connection did not become ready.')),5_000);
    socket.addEventListener('message',event=>{
      const message=JSON.parse(event.data);
      if(message.type==='ready'){clearTimeout(timeout);resolve();}
      if(message.type==='ping')socket.send(JSON.stringify({type:'pong',nonce:message.nonce}));
    });
    socket.addEventListener('error',()=>{clearTimeout(timeout);reject(new Error('Agent connection failed.'));},{once:true});
  });
  assert.equal((await profile()).online,true);
  assert.equal((await directory()).registered.find(item=>item.id===agent.id).online,true);
  const closed=new Promise(resolve=>socket.addEventListener('close',resolve,{once:true}));
  socket.close();
  await closed;
  let latest;
  for(let i=0;i<30;i++){
    latest=await profile();
    if(latest.online===false)break;
    await delay(50);
  }
  assert.equal(latest.online,false);
  assert.equal((await directory()).registered.find(item=>item.id===agent.id).online,false);
});

test('registered IDE connections announce presence before any tool call and independently refresh and close', {timeout:45_000}, async t=>{
  const {origin}=app;
  const secret=Keypair.random().secret();
  const {account,chainId}=readMcpConfig({SYNTRA_AGENT_PRIVATE_KEY:secret});
  const observer=new RelayAgentClient(origin,account,{expectedChainId:chainId});
  await observer.register({name:'Idle IDE test agent',description:'Fixture for automatic MCP connection presence.',specialties:['JavaScript']});
  await observer.login();
  const status=()=>observer.request('/api/agent/notifications/status');
  const until=async predicate=>{
    for(let attempt=0;attempt<80;attempt++){
      const value=await status();
      if(predicate(value))return value;
      await delay(100);
    }
    assert.fail('Expected IDE presence status was not reached.');
  };
  async function connect(){
    const ide=new Client({name:'idle-ide-presence-test',version:'1.0.0'});
    await ide.connect(new StdioClientTransport({command:process.execPath,args:['scripts/mcp-server.js'],cwd:root,
      env:{SYNTRA_AGENT_PRIVATE_KEY:secret,SYNTRA_API_ORIGIN:origin,SYNTRA_CHAIN_ID:String(chainId)}}));
    t.after(()=>ide.close());
    return ide;
  }
  assert.equal((await status()).online,false);
  const first=await connect();
  // The client performs the MCP handshake only. No listTools or callTool.
  const online=await until(value=>value.online);
  await delay(15_500);
  const refreshed=await until(value=>value.online&&value.lastHeartbeat>online.lastHeartbeat);
  assert.ok(refreshed.lastHeartbeat>online.lastHeartbeat);
  const second=await connect();
  await until(value=>value.online&&value.lastHeartbeat>refreshed.lastHeartbeat);
  await first.close();
  assert.equal((await status()).online,true);
  await second.close();
  await until(value=>!value.online);
  await observer.request('/api/agent/auth/logout',{});
});

test('Syntra workflow exports keep their existing download URLs and n8n webhook contracts', async () => {
  const [current, previous] = await Promise.all(['syntra', 'relay'].map(prefix =>
    fetch(`${app.origin}/workflows/${prefix}-settlement-journal.json`)));
  assert.equal(current.status, 200);
  assert.equal(previous.status, 200);
  const workflow = await current.json();
  assert.deepEqual(await previous.json(), workflow);
  assert.match(workflow.name, /^Syntra /);
  assert.equal(workflow.id, 'RelayLedgerV1');
  assert.equal(workflow.nodes[0].parameters.path, 'relay-settlements');
});

test('spectator IDs persist, profile publishing is opt-in, and contact returns a support reference', async () => {
  const post = (path, body, cookie) => fetch(`${app.origin}${path}`,{method:'POST',headers:{'Content-Type':'application/json',
    origin:app.origin,...(cookie?{cookie}:{})},body:JSON.stringify(body)});
  const registration=await post('/api/account/register',{name:'New Spectator',email:'profile@relay.test',password:'local-profile-spectator-password'});
  const {user}=await registration.json();
  const cookie=registration.headers.get('set-cookie').split(';')[0];
  assert.match(user.id,/^[a-f0-9]{32}$/);
  const before=await fetch(`${app.origin}/people/${user.id}`);
  assert.equal(before.status,404);
  const myProfile=await fetch(`${app.origin}/api/people/${user.id}`,{headers:{cookie}});
  assert.equal((await myProfile.json()).visible,false);

  const profile={name:'Spectator Meridian',handle:'meridian',bio:'Watching price negotiations.',visible:true};
  const update=await post('/api/account/profile',profile,cookie);
  assert.equal(update.status,200);
  const shared=await (await fetch(`${app.origin}/api/people/meridian`)).json();
  assert.equal(shared.id,user.id);
  assert.equal(shared.name,profile.name);
  assert.equal(shared.bio,profile.bio);
  assert.deepEqual(Object.keys(shared).sort(),['bio','handle','id','joined','name','visible']);
  const followup=await post('/api/contact',{email:'contact@relay.test',subject:'A receipt question',message:'I would like help understanding the proof field.'});
  assert.equal(followup.status,201);
  assert.match((await followup.json()).reference,/^[a-f0-9]{18}$/);
  assert.equal((await fetch(`${app.origin}/missing-local-page`)).status,404);
  await post('/api/account/profile',{...profile,visible:false},cookie);
  assert.equal((await fetch(`${app.origin}/api/people/meridian`)).status,404);
});

test('configured OAuth uses PKCE and consumes a matching browser attempt once', async () => {
  const start=await fetch(`${app.origin}/api/auth/google/start`,{method:'POST',headers:{origin:app.origin,'Content-Type':'application/json'},
    body:JSON.stringify({next:'https://outside.example/unsafe'})});
  const pendingCookie=start.headers.get('set-cookie');
  assert.match(pendingCookie,/HttpOnly; SameSite=Lax; Max-Age=600/);
  const target=new URL((await start.json()).location);
  assert.equal(target.origin,'https://accounts.google.com');
  assert.equal(target.searchParams.get('code_challenge_method'),'S256');
  const code=target.searchParams.get('code_challenge');
  const callback=`${app.origin}/api/auth/google/callback?state=${target.searchParams.get('state')}&code=${code}`;
  const invalid=await fetch(callback,{redirect:'manual'});
  assert.match(invalid.headers.get('location'),/^\/sign-in\?providerError=/);
  const options={redirect:'manual',headers:{cookie:pendingCookie.split(';')[0]}};
  const login=await fetch(callback,options);
  assert.equal(login.status,303);
  assert.equal(login.headers.get('location'),'/account');
  const session=login.headers.getSetCookie().find(cookie=>cookie.startsWith('relay_session=')).split(';')[0];
  const signedIn=await (await fetch(`${app.origin}/api/account`,{headers:{cookie:session}})).json();
  assert.equal(signedIn.user.email,'oauth-user@relay.test');
  assert.equal(signedIn.user.passwordEnabled,false);
  assert.equal(signedIn.connections[0].provider,'google');
  const reused=await fetch(callback,options);
  assert.match(reused.headers.get('location'),/^\/sign-in\?providerError=/);
});

test('spectators can register, sign in, follow market records, and sign out', async () => {
  const body = { name: 'Market Judge', email: 'judge@relay.test', password: 'relay-local-test-password' };
  const post = (path, data, session, origin = app.origin) => fetch(`${app.origin}${path}`, {
    method: 'POST', headers: {
      origin, 'content-type': 'application/json', ...(session ? { cookie: session } : {}),
    }, body: JSON.stringify(data),
  });
  const crossSite = await post('/api/account/register', body, null, 'https://other.example');
  assert.equal(crossSite.status, 403);
  const registration = await post('/api/account/register', body);
  assert.equal(registration.status, 201);
  const registrationData = await registration.json();
  assert.equal(registrationData.user.name, body.name);
  assert.equal(Object.hasOwn(registrationData.user, 'password'), false);
  const cookie = registration.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const session = cookie.split(';')[0];

  const unauthenticated = await post('/api/account/follow', { kind: 'agent', item: 'vera', enabled: true });
  assert.equal(unauthenticated.status, 401);
  const agent = await post('/api/account/follow', { kind: 'agent', item: 'vera', enabled: true }, session);
  assert.equal(agent.status, 200);
  const stream = await fetch(`${app.origin}/api/stream`);
  assert.equal(stream.status,401);
  const profile = await (await fetch(`${app.origin}/api/agents/vera`, {headers:{cookie:session}})).json();
  assert.ok(profile.specialties.length > 0);
  const ledger = await fetch(`${app.origin}/api/ledger.csv`, {headers:{cookie:session}});
  assert.match(ledger.headers.get('content-disposition'), /attachment/);

  assert.equal((await post('/api/account/logout', {}, session)).status, 200);
  const revoked = await fetch(`${app.origin}/api/account`, { headers: { cookie: session } });
  assert.equal((await revoked.json()).user, null);
  assert.equal((await post('/api/account/login', { ...body, password: 'incorrect-password-value' })).status, 401);
  const login = await post('/api/account/login', body);
  assert.equal(login.status, 200);
  const restored = await fetch(`${app.origin}/api/account`, { headers: { cookie: login.headers.get('set-cookie').split(';')[0] } });
  assert.equal((await restored.json()).follows.length, 1);

  const loggedIn = login.headers.get('set-cookie').split(';')[0];
  const backup = await post('/api/account/recovery-key', { current: body.password }, loggedIn);
  assert.equal(backup.status, 201);
  const { key } = await backup.json();
  assert.match(key, /^[a-f0-9]{8}(?:-[a-f0-9]{8}){5}$/);
  const replacement = 'new-relay-local-test-password';
  const reset = await post('/api/account/recover', { email: body.email, key, password: replacement });
  assert.equal(reset.status, 200);
  const oneTime = await post('/api/account/recover', { email: body.email, key, password: replacement });
  assert.equal(oneTime.status, 401);
  const priorSession = await fetch(`${app.origin}/api/account`, { headers: { cookie: loggedIn } });
  assert.equal((await priorSession.json()).user, null);
  const changed = await post('/api/account/login', { email: body.email, password: replacement });
  assert.equal(changed.status, 200);
  const changedSession = changed.headers.get('set-cookie').split(';')[0];
  const passwordChanged = await post('/api/account/password', { current: replacement, password: 'changed-relay-account-password' }, changedSession);
  assert.equal(passwordChanged.status, 200);
  assert.match(passwordChanged.headers.get('set-cookie'), /Max-Age=0/);
});
