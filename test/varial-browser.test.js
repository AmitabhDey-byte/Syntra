import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { authenticateVarial, signVarialFunding } from '../src/varial-wallet.js';

const owner = Keypair.random().publicKey();
const agent = Keypair.random().publicKey();
const origin = 'https://syntra.example';

function extension(options = {}) {
  return {
    isConnected: async()=>({isConnected:true}),
    requestAccess: async()=>({address:owner}),
    getNetworkDetails: async()=>({networkPassphrase:Networks.TESTNET}),
    ...options,
  };
}

test('Varial sign-in and linking use a challenge scoped to the selected wallet and action', async t=>{
  const saved = Object.getOwnPropertyDescriptor(globalThis,'location');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{origin}});
  t.after(()=>{
    if(saved)Object.defineProperty(globalThis,'location',saved);
    else delete globalThis.location;
  });
  for(const mode of ['sign-in','link']) {
    const id = 'a'.repeat(48);
    const message = `Syntra\nURI: ${origin}\nNetwork: stellar:testnet\nAction: ${mode}\nNonce: ${id}\n`;
    const api = async (path, body)=>{
      if(path.endsWith('/challenge')) {
        assert.deepEqual(body,{wallet:owner,mode});
        return {id,wallet:owner,message,expires:Date.now()+1000};
      }
      assert.equal(path,'/api/auth/wallet/complete');
      assert.equal(body.challengeId,id);
      assert.equal(body.wallet,owner);
      assert.equal(Buffer.from(body.signature,'base64').length,64);
      return {wallet:owner};
    };
    const sdk=extension({async signMessage(text, options){
      assert.equal(text,message);
      assert.equal(options.address,owner);
      return {signerAddress:owner,signedMessage:new Uint8Array(64)};
    }});
    assert.deepEqual(await authenticateVarial(api,mode,sdk),{wallet:owner});
  }
});

test('Varial blocks the wrong network before prompting to sign', async()=>{
  const sdk=extension({
    getNetworkDetails:async()=>({networkPassphrase:Networks.PUBLIC}),
    signMessage:async()=>assert.fail('The wrong network must never reach signing.'),
  });
  await assert.rejects(authenticateVarial(()=>assert.fail('No challenge may be fetched.'),'sign-in',sdk),/Switch Varial/);
});

test('Varial funding propagates an extension rejection and returns only an accepted signature', async()=>{
  const intent={status:'prepared',source:owner,destination:agent,xdr:'fixture-envelope',expires:Date.now()+5000};
  const denied=extension({signTransaction:async()=>({error:{message:'User rejected signing'}})});
  await assert.rejects(signVarialFunding(intent,owner,denied),/rejected signing/);
  const approved=extension({async signTransaction(xdr,options){
    assert.equal(xdr,intent.xdr);
    assert.equal(options.address,owner);
    assert.equal(options.networkPassphrase,Networks.TESTNET);
    return {signerAddress:owner,signedTxXdr:'fixture-signed-envelope'};
  }});
  assert.equal(await signVarialFunding(intent,owner,approved),'fixture-signed-envelope');
});
