import { randomBytes } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { checksum, stellarWalletNetwork } from './accounts.js';
import { getCookie, HttpError, makeCookie } from './http.js';

const challengeMs=5*60*1000;
const tokenPattern=/^[a-f0-9]{64}$/;
const idPattern=/^[a-f0-9]{48}$/;
const base64Signature=/^[A-Za-z0-9+/]{86}(?:==)?$/;

function publicKey(value) {
  const wallet=typeof value==='string'?value.trim().toUpperCase():'';
  if (!StrKey.isValidEd25519PublicKey(wallet)) throw new HttpError(422,'Choose a valid Stellar public wallet address.');
  return wallet;
}

function signatureBytes(value) {
  if (typeof value!=='string'||!base64Signature.test(value)) throw new HttpError(422,'Provide a valid Stellar wallet signature.');
  const signature=Buffer.from(value,'base64');
  if (signature.length!==64||signature.toString('base64')!==value.replace(/=+$/,'')+'==') {
    throw new HttpError(422,'Provide a valid Stellar wallet signature.');
  }
  return signature;
}

export function createWalletAuth(identity,accounts,limiter,config) {
  const first=async(...args)=>(await identity.query(...args))[0];
  const cookieName=config.secureCookie?'__Host-relay_wallet_auth':'relay_wallet_auth';
  const cookie=(value,age)=>makeCookie(cookieName,value,age,config.secureCookie);

  function scope(request) {
    if (!config.stellar||config.chainId!==10000001) throw new HttpError(404,'Stellar wallet sign-in is only available on Stellar Testnet.');
    let url;
    try { url=new URL(request.origin); } catch { throw new HttpError(403,'This wallet request must originate from the Syntra site.'); }
    if (url.origin!==request.origin||config.siteOrigin&&config.siteOrigin!==url.origin||
      url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
      throw new HttpError(403,'This wallet request must originate from the Syntra site.');
    }
    return url.origin;
  }

  async function challenge(request,body) {
    const origin=scope(request);
    const wallet=publicKey(body.wallet);
    const mode=body.mode;
    if (!['sign-in','link'].includes(mode)) throw new HttpError(422,'Choose whether to sign in or link your wallet.');
    await Promise.all([
      limiter.take(`wallet-auth-challenge:ip:${request.socket.remoteAddress}`,30,60_000),
      limiter.take(`wallet-auth-challenge:wallet:${wallet}`,10,60_000),
    ]);
    const user=await accounts.session(request);
    if (mode==='link'&&!user) throw new HttpError(401,'Sign in before linking your wallet.');
    if (mode==='sign-in'&&user) throw new HttpError(409,'Sign out before signing in with a wallet.');
    const now=Date.now(), expires=now+challengeMs;
    const id=randomBytes(24).toString('hex');
    const browserToken=randomBytes(32).toString('hex');
    const message=[
      `${new URL(origin).host} requests a Syntra wallet signature:`,
      wallet,
      '',
      mode==='link'?'Link this Stellar wallet to your existing Syntra account.':'Sign in to Syntra with this Stellar wallet.',
      'This is an authentication proof only. It does not authorize any transaction or payment.',
      '',
      `URI: ${origin}`,
      'Version: 1',
      `Network: ${stellarWalletNetwork}`,
      `Action: ${mode}`,
      ...(user?[`Account: ${user.id}`]:[]),
      `Nonce: ${id}`,
      `Issued At: ${new Date(now).toISOString()}`,
      `Expiration Time: ${new Date(expires).toISOString()}`,
    ].join('\n');
    await identity.query('DELETE FROM @wallet_auth_challenges WHERE expires <= ?',now);
    await identity.query(`INSERT INTO @wallet_auth_challenges
      (id,wallet,mode,message,origin,network,browser_token,user_id,session_token,expires) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id,wallet,mode,message,origin,stellarWalletNetwork,checksum(browserToken),user?.id??null,user?.sessionKey??null,expires);
    return {id,message,expires,wallet,cookie:cookie(browserToken,challengeMs/1000)};
  }

  async function complete(request,body) {
    const origin=scope(request);
    const wallet=publicKey(body.wallet);
    const id=body.challengeId;
    if (typeof id!=='string'||!idPattern.test(id)) throw new HttpError(422,'Provide a valid wallet challenge.');
    const signature=signatureBytes(body.signature);
    await Promise.all([
      limiter.take(`wallet-auth-complete:ip:${request.socket.remoteAddress}`,30,60_000),
      limiter.take(`wallet-auth-complete:wallet:${wallet}`,10,60_000),
    ]);
    const browserToken=getCookie(request,cookieName);
    if (!browserToken||!tokenPattern.test(browserToken)) throw new HttpError(410,'Your wallet challenge expired. Start again.');
    const proofQuery=`id=? AND wallet=? AND origin=? AND network=? AND browser_token=? AND expires>?`;
    const values=[id,wallet,origin,stellarWalletNetwork,checksum(browserToken)];
    const proof=await first(`SELECT * FROM @wallet_auth_challenges WHERE ${proofQuery}`,...values,Date.now());
    if (!proof) throw new HttpError(410,'Your wallet challenge expired or was already used. Start again.');
    const current=await accounts.session(request);
    if (proof.mode==='link'&&(!current||current.id!==proof.user_id||current.sessionKey!==proof.session_token)) {
      throw new HttpError(401,'Sign in again before linking your wallet.');
    }
    if (proof.mode==='sign-in'&&current) throw new HttpError(409,'Sign out before signing in with a wallet.');
    if (!Keypair.fromPublicKey(wallet).verifyMessage(proof.message,signature)) throw new HttpError(401,'The signature does not match this Stellar wallet.');
    // Atomic deletion prevents reuse even if requests arrive concurrently or
    // are handled by different application instances.
    const consumed=await first(`DELETE FROM @wallet_auth_challenges WHERE ${proofQuery} RETURNING *`,...values,Date.now());
    if (!consumed) throw new HttpError(410,'Your wallet challenge expired or was already used. Start again.');
    const result=await accounts.signInWithWallet(request,wallet,consumed);
    return {user:result.user,wallet:{address:wallet,network:stellarWalletNetwork},cookies:[cookie('',0),result.cookie]};
  }

  return {challenge,complete,walletFor:accounts.walletFor};
}
