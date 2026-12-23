import assert from 'node:assert/strict';
import test from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { createAccounts, openAppDatabase } from '../server/accounts.js';
import { createIdentityStore } from '../server/identity.js';
import { createLimiter } from '../server/limits.js';
import { createWalletAuth } from '../server/wallet-auth.js';

const origin='https://syntra.example';
const config={stellar:true,chainId:10000001,siteOrigin:origin,secureCookie:true};
const request=(cookies=[],site=origin)=>({
  headers:{cookie:cookies.map(cookie=>cookie.split(';')[0]).join('; ')},
  origin:site,socket:{remoteAddress:'wallet-auth-test'},
});
const signature=(key,message)=>Buffer.from(key.signMessage(message)).toString('base64');
const sessionCookie=result=>result.cookies[1];

async function fixture(t,settings=config) {
  const db=openAppDatabase(':memory:');
  t.after(()=>db.close());
  const identity=await createIdentityStore(db,'');
  const limiter=createLimiter(identity,{});
  const accounts=createAccounts(identity,limiter,settings);
  const auth=createWalletAuth(identity,accounts,limiter,settings);
  return {identity,accounts,auth};
}

async function complete(auth,key,challenge,cookies=[]) {
  return auth.complete(request([...cookies,challenge.cookie]),{
    challengeId:challenge.id,wallet:key.publicKey(),signature:signature(key,challenge.message),
  });
}

test('Stellar wallet sign-in binds a SEP-53 challenge to the browser and creates a stable private wallet account',async t=>{
  const {auth,accounts,identity}=await fixture(t);
  const key=Keypair.random(), wallet=key.publicKey();
  const challenge=await auth.challenge(request(),{wallet,mode:'sign-in'});
  assert.match(challenge.message,/Network: stellar:testnet/);
  assert.match(challenge.message,/Action: sign-in/);
  assert.match(challenge.message,/URI: https:\/\/syntra.example/);
  assert.match(challenge.cookie,/__Host-relay_wallet_auth=.*HttpOnly; SameSite=Strict; Max-Age=300; Secure/);
  const proof={challengeId:challenge.id,wallet,signature:signature(key,challenge.message)};
  await assert.rejects(auth.complete(request(),proof),{status:410});
  await assert.rejects(auth.complete(request([challenge.cookie],'https://other.example'),proof),{status:403});
  await assert.rejects(auth.complete(request([challenge.cookie]),{...proof,signature:signature(Keypair.random(),challenge.message)}),{status:401});
  // Agent API raw signatures are intentionally a separate protocol.
  await assert.rejects(auth.complete(request([challenge.cookie]),{...proof,signature:Buffer.from(key.sign(Buffer.from(challenge.message))).toString('base64')}),{status:401});
  const result=await auth.complete(request([challenge.cookie]),proof);
  assert.deepEqual(result.wallet,{address:wallet,network:'stellar:testnet'});
  assert.equal(result.user.email,null);
  assert.equal(result.user.passwordEnabled,false);
  assert.match(result.cookies[0],/Max-Age=0/);
  const user=await accounts.session(request([sessionCookie(result)]));
  assert.equal(user.id,result.user.id);
  assert.equal(user.email,null);
  assert.deepEqual(await auth.walletFor(user.id),result.wallet);
  assert.deepEqual((await accounts.connections(user.id)).map(item=>item.provider),['stellar-wallet']);
  assert.equal((await identity.query('SELECT COUNT(*) AS n FROM @users'))[0].n,1);
  await assert.rejects(auth.complete(request([challenge.cookie]),proof),{status:410});
  await assert.rejects(accounts.changePassword(user,'','valid-test-password'),{status:422});
  await assert.rejects(accounts.issueRecovery(user,'valid-test-password'),{status:422});
  await assert.rejects(auth.challenge(request([sessionCookie(result)]),{wallet,mode:'sign-in'}),{status:409});
  await accounts.signOut(request([sessionCookie(result)]));
  const again=await auth.challenge(request(),{wallet,mode:'sign-in'});
  assert.equal((await complete(auth,key,again)).user.id,user.id);
  assert.equal((await identity.query('SELECT COUNT(*) AS n FROM @users'))[0].n,1);
});

test('wallet linking requires the same live user session and cannot replace or steal another account identity',async t=>{
  const {auth,accounts}=await fixture(t);
  const key=Keypair.random(), wallet=key.publicKey();
  const credentials={name:'Existing user',email:'owner@example.test',password:'wallet-auth-test-password'};
  const owner=await accounts.authenticate(request(),'register',credentials);
  const other=await accounts.authenticate(request(),'register',{...credentials,email:'second@example.test'});
  await assert.rejects(auth.challenge(request(),{wallet,mode:'link'}),{status:401});
  const pending=await auth.challenge(request([owner.cookie]),{wallet,mode:'link'});
  assert.match(pending.message,/Action: link/);
  assert.ok(pending.message.includes(`Account: ${owner.user.id}`));
  await assert.rejects(complete(auth,key,pending,[other.cookie]),{status:401});
  const reauthenticated=await accounts.authenticate(request([owner.cookie]),'login',credentials);
  await assert.rejects(complete(auth,key,pending,[reauthenticated.cookie]),{status:401});
  const fresh=await auth.challenge(request([reauthenticated.cookie]),{wallet,mode:'link'});
  const linked=await complete(auth,key,fresh,[reauthenticated.cookie]);
  assert.equal(linked.user.id,owner.user.id);
  assert.equal(linked.user.email,credentials.email);
  assert.equal(linked.user.passwordEnabled,true);
  assert.equal(await accounts.session(request([reauthenticated.cookie])),null);
  assert.deepEqual(await accounts.walletFor(owner.user.id),{address:wallet,network:'stellar:testnet'});
  assert.equal(await accounts.walletFor(other.user.id),null);
  const stolen=await auth.challenge(request([other.cookie]),{wallet,mode:'link'});
  await assert.rejects(complete(auth,key,stolen,[other.cookie]),{status:409});
  const another=Keypair.random();
  const replace=await auth.challenge(request([sessionCookie(linked)]),{wallet:another.publicKey(),mode:'link'});
  await assert.rejects(complete(auth,another,replace,[sessionCookie(linked)]),{status:409});
  const login=await auth.challenge(request(),{wallet,mode:'sign-in'});
  assert.equal((await complete(auth,key,login)).user.id,owner.user.id);
  assert.equal((await accounts.authenticate(request(),'login',credentials)).user.id,owner.user.id);
});

test('parallel wallet sign-ins cannot create duplicate identities and expired or spent proofs are rejected',async t=>{
  const {auth,identity}=await fixture(t);
  const key=Keypair.random(), wallet=key.publicKey();
  const first=await auth.challenge(request(),{wallet,mode:'sign-in'});
  const second=await auth.challenge(request(),{wallet,mode:'sign-in'});
  const outcomes=await Promise.all([complete(auth,key,first),complete(auth,key,second)]);
  assert.equal(outcomes[0].user.id,outcomes[1].user.id);
  assert.equal((await identity.query('SELECT COUNT(*) AS n FROM @users'))[0].n,1);
  const parallel=await auth.challenge(request(),{wallet,mode:'sign-in'});
  const results=await Promise.allSettled([complete(auth,key,parallel),complete(auth,key,parallel)]);
  assert.equal(results.filter(item=>item.status==='fulfilled').length,1);
  assert.equal(results.find(item=>item.status==='rejected').reason.status,410);
  const expired=await auth.challenge(request(),{wallet,mode:'sign-in'});
  await identity.query('UPDATE @wallet_auth_challenges SET expires=? WHERE id=?',Date.now()-1,expired.id);
  await assert.rejects(complete(auth,key,expired),{status:410});
});

test('wallet sign-in is limited to Stellar Testnet',async t=>{
  const {auth}=await fixture(t,{...config,stellar:false,chainId:31337});
  await assert.rejects(auth.challenge(request(),{wallet:Keypair.random().publicKey(),mode:'sign-in'}),{status:404});
});
