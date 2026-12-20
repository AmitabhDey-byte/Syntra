import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { checksum, normalizeEmail, validEmail } from './accounts.js';
import { getCookie, HttpError, makeCookie } from './http.js';

const providers = {
  google: { name:'Google', authorization:'https://accounts.google.com/o/oauth2/v2/auth', token:'https://oauth2.googleapis.com/token', scope:'openid email profile' },
  github: { name:'GitHub', authorization:'https://github.com/login/oauth/authorize', token:'https://github.com/login/oauth/access_token', scope:'read:user user:email' },
};
const duration=600;
const randomToken=()=>randomBytes(32).toString('base64url');
const allowedPath=/^\/(?:arena|account|jobs|agents|ledger|integrations|connect|rules|people|privacy|contact)(?:\/|$)/;

function safePath(value, origin) {
  if (typeof value === 'string' && value.startsWith('/') && value.length <= 500) {
    try {
      const url=new URL(value,origin);
      if (url.origin === origin && allowedPath.test(url.pathname)) return url.pathname + url.search;
    } catch { /* Use the account overview. */ }
  }
  return '/account';
}

async function providerJson(url, options) {
  const response = await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(7000)});
  if (!response.ok) throw new HttpError(502,'The sign-in provider could not complete the request.');
  return response.json();
}

async function providerProfile(provider, token) {
  const headers={authorization:`Bearer ${token}`,accept:'application/json','user-agent':'RelayMarket'};
  let source;
  if (provider === 'google') {
    const user = await providerJson('https://openidconnect.googleapis.com/v1/userinfo',{headers});
    source = {subject:user.sub,email:user.email_verified === true ? user.email : '',name:user.name};
  } else {
    const [user,emails] = await Promise.all([
      providerJson('https://api.github.com/user',{headers}),
      providerJson('https://api.github.com/user/emails?per_page=100',{headers}),
    ]);
    const primary = Array.isArray(emails) && emails.find(entry => entry.primary === true && entry.verified === true);
    source = {subject:Number.isSafeInteger(user.id) ? String(user.id) : '',email:primary?.email,name:user.name || user.login};
  }
  const email=normalizeEmail(source.email);
  const cleaned=typeof source.name==='string' ? source.name.replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,50) : '';
  if (!validEmail(email) || typeof source.subject!=='string' || !source.subject || source.subject.length>150) {
    throw new HttpError(422,'The provider must return a verified email address.');
  }
  return {email,subject:source.subject,name:cleaned.length>=2?cleaned:'Relay spectator'};
}

export function createOAuth(identity,accounts,limiter,config) {
  for (const [id,credentials] of Object.entries(config.oauth)) {
    if (Boolean(credentials.id)!==Boolean(credentials.secret)) throw new Error(`Set both OAuth client ID and secret for ${providers[id].name}.`);
  }
  const cookieName=config.secureCookie?'__Host-relay_oauth':'relay_oauth';
  const cookie=(state,age)=>makeCookie(cookieName,state,age,config.secureCookie,'Lax');
  const enabled=Object.keys(providers).filter(id=>config.oauth[id].id && config.oauth[id].secret);
  const enabledProvider=id=>enabled.includes(id);

  async function start(request,id,origin,body,user) {
    if (!enabledProvider(id)) throw new HttpError(404,'This sign-in provider is not configured.');
    if (body.link === true && !user) throw new HttpError(401,'Sign in before linking a provider.');
    await limiter.take(`oauth:${request.socket.remoteAddress}`,22);
    const now=Date.now();
    const state=randomToken();
    const verifier=randomToken();
    const connected=body.link === true ? user : null;
    await identity.query('DELETE FROM @oauth_attempts WHERE expires <= ?',now);
    await identity.query('INSERT INTO @oauth_attempts VALUES (?,?,?,?,?,?,?,?)',
      checksum(state),id,verifier,origin,connected?'/account':safePath(body.next,origin),connected?.id || null,connected?.sessionKey || null,now+duration*1000);
    const url=new URL(providers[id].authorization);
    url.search=new URLSearchParams({client_id:config.oauth[id].id,response_type:'code',scope:providers[id].scope,
      redirect_uri:`${origin}/api/auth/${id}/callback`,state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
    return {location:url.toString(),cookie:cookie(state,duration)};
  }

  async function complete(request,id,origin,query) {
    const state=query.get('state');
    const browser=getCookie(request,cookieName);
    if (!enabledProvider(id) || !state || !browser || !/^[a-zA-Z0-9_-]{43}$/.test(state) ||
      !/^[a-zA-Z0-9_-]{43}$/.test(browser) || !timingSafeEqual(Buffer.from(state),Buffer.from(browser))) {
      throw new HttpError(400,'Your sign-in request expired. Start again.');
    }
    const [attempt]=await identity.query(`DELETE FROM @oauth_attempts WHERE nonce = ? AND provider = ? AND client_origin = ?
      AND expires > ? RETURNING *`,checksum(state),id,origin,Date.now());
    if (!attempt) throw new HttpError(400,'Your sign-in request expired. Start again.');
    if (query.has('error') || !query.get('code') || query.get('code').length > 512) throw new HttpError(400,'Sign-in was cancelled.');
    const provider=providers[id];
    const credentials=config.oauth[id];
    const token=await providerJson(provider.token,{method:'POST',headers:{accept:'application/json'},body:new URLSearchParams({
      client_id:credentials.id,client_secret:credentials.secret,code:query.get('code'),code_verifier:attempt.verifier,
      grant_type:'authorization_code',redirect_uri:`${origin}/api/auth/${id}/callback`,
    })});
    if (!token.access_token) throw new HttpError(502,'The sign-in provider rejected the authorization code.');
    const profile=await providerProfile(id,token.access_token);
    const result=await accounts.signInWithProvider(request,id,profile,attempt);
    return {location:attempt.destination,cookies:[cookie('',0),...(result ? [result.cookie] : [])]};
  }

  return { start,complete,clear:()=>cookie('',0),options:()=>enabled.map(id=>({id,name:providers[id].name})) };
}
