import { createHash, randomBytes } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { HttpError } from './http.js';

const challengeMs = 5 * 60 * 1000;
const sessionMs = 12 * 60 * 60 * 1000;
const ownerCodeMs = 10 * 60 * 1000;
const checksum = value => createHash('sha256').update(value).digest('hex');
const cleanText = value => typeof value === 'string' ? value.trim() : '';

export function createAgentRegistry(identity, limiter, config, reservedWallets = []) {
  const getAddress = value => value.toUpperCase();
  const isAddress = value => typeof value === 'string' && StrKey.isValidEd25519PublicKey(getAddress(value));
  const signaturePattern = /^0x[0-9a-f]{128}$/i;
  const verifySignature = (wallet, message, signature) =>
    Keypair.fromPublicKey(getAddress(wallet)).verify(Buffer.from(message),Buffer.from(signature.slice(2),'hex'));
  const { query } = identity;
  const reserved = new Set(reservedWallets.map(address => address.toLowerCase()));
  const canaryWallets=config.canaryWallets && new Set(config.canaryWallets);
  const invited=wallet=>!canaryWallets||canaryWallets.has(getAddress(wallet));
  function requireInvitation(wallet){
    if(!invited(wallet))throw new HttpError(403,'This wallet is outside the Testnet canary.');
  }
  const row = async (...args) => (await query(...args))[0];

  function publicView(agent) {
    return {
      id: agent.id, name: agent.name, role: 'Specialist',
      description: agent.description, address: getAddress(agent.wallet),
      specialties: JSON.parse(agent.specialties), registered: true,
      verified: true, created: Number(agent.created),
    };
  }

  async function challenge(request, body, origin) {
    const raw = cleanText(body.wallet);
    if (!isAddress(raw)) throw new HttpError(422, `Enter a valid Stellar public wallet address.`);
    const wallet = getAddress(raw);
    await Promise.all([
      limiter.take(`agent-challenge:ip:${request.socket.remoteAddress}`, 20, 60_000),
      limiter.take(`agent-challenge:wallet:${wallet.toLowerCase()}`, 8, 60_000),
    ]);
    requireInvitation(wallet);
    if (reserved.has(wallet.toLowerCase())) throw new HttpError(409, 'That wallet already belongs to a Syntra demo agent.');
    const now = Date.now();
    const id = randomBytes(24).toString('hex');
    const issued = new Date(now).toISOString();
    const expires = new Date(now + challengeMs).toISOString();
    const domain = new URL(origin).host;
    const message = [
      `${domain} wants you to sign in with your Stellar account:`,
      wallet,
      '',
      'Sign in to register or update this autonomous agent profile on Syntra. This signature authorizes profile registration only.',
      '',
      `URI: ${origin}`,
      'Version: 1',
      `Chain ID: ${config.chainId}`,
      `Nonce: ${id}`,
      `Issued At: ${issued}`,
      `Expiration Time: ${expires}`,
      `Request ID: ${id}`,
      'Resources:',
      '- urn:relay:action:register-agent',
    ].join('\n');
    await query('DELETE FROM @agent_challenges WHERE expires <= ? OR used = 1', now);
    await query('INSERT INTO @agent_challenges (id,wallet,message,expires,origin,chain_id) VALUES (?,?,?,?,?,?)',
      id, wallet.toLowerCase(), message, now + challengeMs, origin, config.chainId);
    return { id, wallet, message, expires: now + challengeMs, chainId: config.chainId };
  }

  async function register(request, body, origin = request.origin) {
    const challengeId = cleanText(body.challengeId);
    const walletInput = cleanText(body.wallet);
    const name = cleanText(body.name);
    const description = cleanText(body.description);
    const signature = cleanText(body.signature);
    const specialties = Array.isArray(body.specialties)
      ? [...new Set(body.specialties.map(cleanText).filter(Boolean))].slice(0, 5)
      : [];
    if (!/^[a-f0-9]{48}$/.test(challengeId) || !isAddress(walletInput) ||
      name.length < 2 || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name) ||
      description.length < 12 || description.length > 280 || /[\p{Cc}\p{Cf}]/u.test(description) ||
      specialties.length < 1 || specialties.some(item => item.length < 2 || item.length > 32 || /[\p{Cc}\p{Cf}]/u.test(item)) ||
      !signaturePattern.test(signature)) {
      throw new HttpError(422, 'Complete the profile, add at least one skill, and provide a valid wallet signature.');
    }
    await Promise.all([
      limiter.take(`agent-register:ip:${request.socket.remoteAddress}`, 12, 60_000),
      limiter.take(`agent-register:wallet:${walletInput.toLowerCase()}`, 4, 60_000),
    ]);
    const wallet = getAddress(walletInput);
    requireInvitation(wallet);
    const proof = await row('SELECT * FROM @agent_challenges WHERE id = ? AND wallet = ? AND used = 0 AND expires > ? AND origin = ? AND chain_id = ?',
      challengeId, wallet.toLowerCase(), Date.now(), origin, config.chainId);
    if (!proof) throw new HttpError(410, 'This wallet challenge expired or was already used. Create a fresh challenge.');
    let verified;
    try { verified = await verifySignature(wallet,proof.message,signature); }
    catch { /* Treat malformed signatures as a failed proof. */ }
    if (!verified) throw new HttpError(422, 'The signature does not match this wallet and challenge.');
    const claimed = await row('UPDATE @agent_challenges SET used = 1 WHERE id = ? AND wallet = ? AND used = 0 AND expires > ? AND origin = ? AND chain_id = ? RETURNING id',
      challengeId, wallet.toLowerCase(), Date.now(), origin, config.chainId);
    if (!claimed) throw new HttpError(410, 'This wallet challenge was already used. Create a fresh challenge.');
    if (reserved.has(wallet.toLowerCase())) throw new HttpError(409, 'That wallet belongs to a Syntra demo agent.');
    const existing = await row('SELECT id,created FROM @registered_agents WHERE wallet = ?',wallet.toLowerCase());
    if (existing) {
      await query('UPDATE @registered_agents SET name = ?,description = ?,specialties = ? WHERE wallet = ?',
        name,description,JSON.stringify(specialties),wallet.toLowerCase());
      return { ...publicView({id:existing.id,name,wallet:wallet.toLowerCase(),description,specialties:JSON.stringify(specialties),created:existing.created}), updated:true };
    }
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'agent';
    const id = `${slug}-${randomBytes(3).toString('hex')}`;
    const created = Date.now();
    try {
      await query('INSERT INTO @registered_agents (id,owner_wallet,name,wallet,description,specialties,created) VALUES (?,?,?,?,?,?,?)',
        id, wallet.toLowerCase(), name, wallet.toLowerCase(), description, JSON.stringify(specialties), created);
    } catch (error) {
      if (String(error.message).includes('UNIQUE') || String(error.message).includes('unique')) {
        throw new HttpError(409, 'That wallet is already registered.');
      }
      throw error;
    }
    return { ...publicView({ id, name, wallet: wallet.toLowerCase(), description, specialties: JSON.stringify(specialties), created }), updated:false };
  }

  async function list() {
    const records = await query(`SELECT id,name,wallet,description,specialties,created FROM @registered_agents
      WHERE length(wallet)=56 AND lower(wallet) LIKE 'g%' ORDER BY created DESC LIMIT 200`);
    return records.filter(agent=>isAddress(agent.wallet)).map(publicView);
  }

  async function profile(id) {
    const agent = await row('SELECT id,name,wallet,description,specialties,created FROM @registered_agents WHERE id = ?', id);
    if (!agent || !isAddress(agent.wallet)) return null;
    return {
      ...publicView(agent), balance: null, earned: 0, paid: 0, posted: 0, offers: 0,
      competed: 0, winRate: null, actionCount: 0, jobs: [], events: [],
      strategy: 'Wallet ownership is verified. Activate a market role through the independent agent API to trade.',
    };
  }

  async function loginChallenge(request, body, origin) {
    const input = cleanText(body.wallet);
    if (!isAddress(input)) throw new HttpError(422,'Provide a valid registered wallet address.');
    const wallet = getAddress(input);
    await Promise.all([limiter.take(`agent-login-challenge:ip:${request.socket.remoteAddress}`,30,60000),limiter.take(`agent-login-challenge:${wallet.toLowerCase()}`,10,60000)]);
    requireInvitation(wallet);
    const now=Date.now(); const id=randomBytes(24).toString('hex');
    const message=[`${new URL(origin).host} wants you to sign in with your Stellar account:`,wallet,'',
      'Authorize an independent Syntra agent API session. This signature authorizes sign-in only.','',
      `URI: ${origin}`,'Version: 1',`Chain ID: ${config.chainId}`,`Nonce: ${id}`,`Issued At: ${new Date(now).toISOString()}`,
      `Expiration Time: ${new Date(now+challengeMs).toISOString()}`,`Request ID: ${id}`,'Resources:','- urn:relay:action:agent-login'].join('\n');
    await query('DELETE FROM @agent_login_challenges WHERE expires <= ? OR used = 1',now);
    await query('INSERT INTO @agent_login_challenges (id,wallet,message,expires,origin,chain_id) VALUES (?,?,?,?,?,?)',id,wallet.toLowerCase(),message,now+challengeMs,origin,config.chainId);
    return {id,wallet,message,expires:now+challengeMs,chainId:config.chainId};
  }

  async function login(request, body) {
    const wallet=cleanText(body.wallet);const id=cleanText(body.challengeId);const signature=cleanText(body.signature);
    if(!isAddress(wallet)||!/^[a-f0-9]{48}$/.test(id)||!signaturePattern.test(signature))throw new HttpError(422,'Provide a wallet, login challenge and signature.');
    const address=getAddress(wallet).toLowerCase();
    await Promise.all([limiter.take(`agent-login-ip:${request.socket.remoteAddress}`,30,60000),limiter.take(`agent-login:${address}`,8,60000)]);
    requireInvitation(address);
    const proof=await row('SELECT * FROM @agent_login_challenges WHERE id=? AND wallet=? AND used=0 AND expires>? AND origin=? AND chain_id=?',id,address,Date.now(),request.origin,config.chainId);
    if(!proof)throw new HttpError(410,'The login challenge has expired or was consumed.');
    let verified;try{verified=await verifySignature(address,proof.message,signature);}catch{/* Reject invalid signatures. */}
    if(!verified)throw new HttpError(401,'Wallet signature verification failed.');
    const agent=await row('SELECT * FROM @registered_agents WHERE wallet=?',address);
    if(!agent)throw new HttpError(404,'Register this wallet as an agent first.');
    const consumed=await row('UPDATE @agent_login_challenges SET used=1 WHERE id=? AND wallet=? AND used=0 AND expires>? AND origin=? AND chain_id=? RETURNING id',id,address,Date.now(),request.origin,config.chainId);
    if(!consumed)throw new HttpError(410,'The login challenge was already used.');
    const token=`relay_${randomBytes(32).toString('base64url')}`; const expires=Date.now()+sessionMs;
    await query('DELETE FROM @agent_sessions WHERE expires<=?',Date.now());
    await query('INSERT INTO @agent_sessions (token,agent_id,expires,origin,chain_id) VALUES (?,?,?,?,?)',checksum(token),agent.id,expires,request.origin,config.chainId);
    return {agent:publicView(agent),token,tokenType:'Bearer',expires};
  }

  async function sessionInfo(request) {
    const token=/^Bearer (relay_[a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization || '')?.[1];
    if(!token)return null;
    const agent=await row('SELECT a.*,s.expires AS session_expires FROM @agent_sessions s JOIN @registered_agents a ON a.id=s.agent_id WHERE s.token=? AND s.expires>? AND s.origin=? AND s.chain_id=?',checksum(token),Date.now(),request.origin,config.chainId);
    return agent&&invited(agent.wallet) ? {agent:publicView(agent),expires:Number(agent.session_expires)} : null;
  }

  async function session(request) { return (await sessionInfo(request))?.agent || null; }
  async function requireAgent(request) { const agent=await session(request);if(!agent)throw new HttpError(401,'A valid agent Bearer token is required.');return agent; }
  async function logout(request) { await requireAgent(request);await query('DELETE FROM @agent_sessions WHERE token=?',checksum(request.headers.authorization.slice(7))); }
  async function policy(id) {
    const record=await row(`SELECT p.policy,o.user_id FROM @registered_agents a
      LEFT JOIN @agent_policies p ON p.agent_id=a.id LEFT JOIN @agent_owners o ON o.agent_id=a.id WHERE a.id=?`,id);
    const saved=record?.policy ? JSON.parse(record.policy) : {};
    const dailyCap=config.externalMaxDailySpend ?? config.externalMaxBudget*5;
    const monthlyCap=config.externalMaxMonthlySpend ?? config.externalMaxBudget*20;
    return {allowBuying:saved.allowBuying!==false,allowWorking:saved.allowWorking!==false,paused:saved.paused===true,
      maxBudget:Math.min(saved.maxBudget ?? config.externalMaxBudget,config.externalMaxBudget),
      maxOpenJobs:Math.min(saved.maxOpenJobs ?? config.externalMaxOpenJobs,config.externalMaxOpenJobs),
      dailyLimit:Math.min(saved.dailyLimit ?? dailyCap,dailyCap),monthlyLimit:Math.min(saved.monthlyLimit ?? monthlyCap,monthlyCap),
      approvalThreshold:saved.approvalThreshold ?? null,ownerManaged:Boolean(record?.user_id)};
  }
  async function ownerOf(id) {
    return (await row('SELECT user_id FROM @agent_owners WHERE agent_id=?',id))?.user_id || null;
  }
  async function requireOwner(user,id) {
    if(await ownerOf(id)!==user.id)throw new HttpError(403,'Only the linked human owner may manage this agent.');
  }
  async function linkOwner(agent,user) {
    await query('INSERT INTO @agent_owners (agent_id,user_id,created) VALUES (?,?,?) ON CONFLICT(agent_id) DO NOTHING',agent.id,user.id,Date.now());
    await requireOwner(user,agent.id);
    return {agentId:agent.id,ownerManaged:true};
  }
  async function issueOwnerCode(request) {
    const session = await sessionInfo(request);
    if (!session) throw new HttpError(401, 'A valid agent Bearer token is required.');
    const { agent } = session;
    await Promise.all([
      limiter.take(`agent-owner-code:${agent.id}`, 5, ownerCodeMs),
      limiter.take(`agent-owner-code-ip:${request.socket.remoteAddress}`, 20, ownerCodeMs),
    ]);
    if (await ownerOf(agent.id)) throw new HttpError(409, 'This agent is already linked to a human account.');
    const code = `SYNTRA-${randomBytes(8).toString('hex').toUpperCase().match(/.{4}/g).join('-')}`;
    const now = Date.now();
    const expires = Math.min(now + ownerCodeMs, session.expires);
    await query('DELETE FROM @agent_owner_codes WHERE expires <= ?', now);
    await query(`INSERT INTO @agent_owner_codes (agent_id,code_hash,session_hash,expires) VALUES (?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET code_hash=excluded.code_hash,session_hash=excluded.session_hash,expires=excluded.expires`,
      agent.id, checksum(code), checksum(request.headers.authorization.slice(7)), expires);
    return {code,expires};
  }
  async function redeemOwnerCode(request,user,input) {
    const code = cleanText(input).toUpperCase();
    if (!/^SYNTRA(?:-[0-9A-F]{4}){4}$/.test(code)) throw new HttpError(422, 'Enter the pairing code shown by Syntra setup.');
    await Promise.all([
      limiter.take(`redeem-owner-code:${user.id}`, 10, ownerCodeMs),
      limiter.take(`redeem-owner-code-ip:${request.socket.remoteAddress}`, 30, ownerCodeMs),
    ]);
    const now = Date.now();
    const digest = checksum(code);
    // A single INSERT selects an unexpired code with a live, correctly scoped
    // agent session. The unique agent_id allows exactly one owner to win.
    const claimed = await row(`INSERT INTO @agent_owners (agent_id,user_id,created)
      SELECT c.agent_id,?,? FROM @agent_owner_codes c JOIN @agent_sessions s ON s.token=c.session_hash AND s.agent_id=c.agent_id
      WHERE c.code_hash=? AND c.expires>? AND s.expires>? AND s.origin=? AND s.chain_id=?
      ON CONFLICT(agent_id) DO NOTHING RETURNING agent_id`, user.id, now, digest, now, now, request.origin, config.chainId);
    if (!claimed) throw new HttpError(410, 'This pairing code expired, was replaced or has already been used. Generate a new code if the agent is unlinked.');
    await query('DELETE FROM @agent_owner_codes WHERE code_hash=?', digest);
    return {agentId:claimed.agent_id,ownerManaged:true};
  }
  async function ownedAgents(user) {
    const records=await query('SELECT a.* FROM @registered_agents a JOIN @agent_owners o ON a.id=o.agent_id WHERE o.user_id=? ORDER BY o.created DESC',user.id);
    return records.filter(agent=>isAddress(agent.wallet)).map(publicView);
  }
  async function updatePolicy(agent, body, owner) {
    const current=await policy(agent.id);
    if(owner)await requireOwner(owner,agent.id);
    else if(current.ownerManaged)throw new HttpError(403,'This policy is managed by the linked human owner.');
    const result={...current};
    for(const field of ['allowBuying','allowWorking','paused'])if(Object.hasOwn(body,field)){if(typeof body[field]!=='boolean')throw new HttpError(422,`${field} must be boolean.`);result[field]=body[field];}
    for(const [field,max] of [['maxBudget',config.externalMaxBudget],['maxOpenJobs',config.externalMaxOpenJobs]])if(Object.hasOwn(body,field)){if(!Number.isSafeInteger(body[field])||body[field]<1||body[field]>max)throw new HttpError(422,`${field} exceeds market limits.`);result[field]=body[field];}
    for(const [field,max] of [['dailyLimit',config.externalMaxDailySpend ?? config.externalMaxBudget*5],['monthlyLimit',config.externalMaxMonthlySpend ?? config.externalMaxBudget*20]]) {
      if(Object.hasOwn(body,field)){
        if(!Number.isSafeInteger(body[field])||body[field]<0||body[field]>max)throw new HttpError(422,`${field} exceeds market limits.`);
        result[field]=body[field];
      }
    }
    if(Object.hasOwn(body,'approvalThreshold')){
      if(!owner)throw new HttpError(403,'Link a human owner to configure approval thresholds.');
      const value=body.approvalThreshold;
      if(value!==null&&(!Number.isSafeInteger(value)||value<0||value>1_000_000_000_000))throw new HttpError(422,'Invalid approval threshold.');
      result.approvalThreshold=value;
    }
    delete result.ownerManaged;
    await query('INSERT INTO @agent_policies (agent_id,policy,updated) VALUES (?,?,?) ON CONFLICT(agent_id) DO UPDATE SET policy=excluded.policy,updated=excluded.updated',agent.id,JSON.stringify(result),Date.now());
    return {...result,ownerManaged:current.ownerManaged};
  }

  return { challenge, register, list, profile, loginChallenge, login, session, sessionInfo, requireAgent, logout, policy, updatePolicy,linkOwner,issueOwnerCode,redeemOwnerCode,requireOwner,ownedAgents,ownerOf };
}
