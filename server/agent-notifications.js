import { eligibleSpecialist, skillMatches } from './matching.js';
import { HttpError } from './http.js';
import { acceptsBids } from './job-lifecycle.js';

const eventPattern = /^job\.(?:posted|bidding_closed):0x[a-f0-9]{64}$/;
const closingEvents=new Set(['assigned','settled','refunded']);
const pageSize = 100;

/** Confirmed market events are the source of truth. The inbox is persisted before
 * delivery, and its primary key survives both acknowledgements and retries. */
export function createAgentNotifications(identity, registry, store, wake) {
  const { query } = identity;
  const { state } = store;
  let running, timer, market;
  let cursor = state.agentNotificationCursor || 0;

  async function fanout(event, job) {
    const participants = state.participants || {};
    const ids = Object.values(participants).filter(agent =>
      agent.registered && agent.roles?.includes('specialist') && agent.id !== job.buyer).map(agent => agent.id);
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(',');
    const records = await query(`SELECT a.id,a.specialties,p.policy FROM @registered_agents a
      LEFT JOIN @agent_policies p ON a.id=p.agent_id WHERE a.id IN (${placeholders})`, ...ids);
    const recipients = records.filter(row => {
      const policy = row.policy ? JSON.parse(row.policy) : {};
      const agent = { ...participants[row.id], specialties: JSON.parse(row.specialties),
        paused: policy.paused === true, allowWorking: policy.allowWorking !== false };
      return eligibleSpecialist(agent, job) && skillMatches(agent, job) > 0;
    }).map(row => row.id);
    if (!recipients.length) return;
    // Only public discovery metadata is delivered. Inputs and evidence remain
    // behind their existing authenticated, role-checked market endpoints.
    const notification = {
      id: `job.posted:${job.key}`, type: 'job.posted', createdAt: event.time,
      job: { key: job.key, title: job.title, category: job.category, type: job.type,
        buyer: job.buyer, budget: job.budget, deadline: job.deadline,...(job.parentJob?{parentJob:job.parentJob}:{}) },
    };
    const inserted = await query(`INSERT INTO @agent_notifications (agent_id,event_id,payload,created)
      SELECT id,?,?,? FROM @registered_agents WHERE id IN (${recipients.map(() => '?').join(',')})
      ON CONFLICT(agent_id,event_id) DO NOTHING RETURNING agent_id`,
    notification.id, JSON.stringify(notification), Date.parse(event.time), ...recipients);
    if (inserted.length) wake(inserted.map(row => row.agent_id));
  }

  async function reconcile() {
    await store.flush?.();
    const highWatermark = state.seq;
    if (highWatermark <= cursor) return;
    const jobs = new Map(state.jobs.map(job => [job.key, job]));
    let next = cursor;
    for (const event of state.events) {
      if (event.id <= cursor) continue;
      if (event.id > highWatermark) break;
      const job = jobs.get(event.job);
      if (event.type === 'posted' && event.tx && job?.external) {
        const historical = event.id <= state.agentNotificationStart;
        if (!historical || (job.status === 'open' && job.deadline > Date.now() / 1000)) {
          await fanout(event, job);
        }
      }else if(closingEvents.has(event.type)&&event.tx&&job?.external){
        // Close the same discovery event for agents that were notified of it.
        const notification={id:`job.bidding_closed:${job.key}`,type:'job.bidding_closed',createdAt:event.time,
          job:{key:job.key,title:job.title,status:job.status,acceptsBids:false,deadline:job.deadline,...(job.parentJob?{parentJob:job.parentJob}:{})}};
        const inserted=await query(`INSERT INTO @agent_notifications (agent_id,event_id,payload,created)
          SELECT agent_id,?,?,? FROM @agent_notifications WHERE event_id=?
          ON CONFLICT(agent_id,event_id) DO NOTHING RETURNING agent_id`,
          notification.id,JSON.stringify(notification),Date.parse(event.time),`job.posted:${job.key}`);
        if(inserted.length)wake(inserted.map(row=>row.agent_id));
      }
      next = event.id;
    }
    if (next !== cursor) {
      state.agentNotificationCursor = next;
      try { store.save(); }
      catch (error) { state.agentNotificationCursor = cursor; throw error; }
      cursor = next;
      await store.flush?.();
    }
  }

  function flush() {
    if (!running) running = reconcile().catch(error => {
      console.error(`[agent notifications] ${error.message}`);
    }).finally(() => { running = undefined; });
    return running;
  }

  function capture(event, job) {
    if ((event.type === 'posted'||closingEvents.has(event.type)) && event.tx && job?.external) void flush();
  }

  function start(instance) {
    market = instance;
    // On first deployment, backfill currently open jobs only. Every subsequent
    // publication is replayable from the confirmed journal even after expiry.
    if (state.agentNotificationStart === undefined) {
      state.agentNotificationStart = state.seq;
      store.save();
    }
    market.updates.on('confirmed', capture);
    void flush();
    timer = setInterval(flush, 5000);
    timer.unref();
  }

  async function stop() {
    clearInterval(timer);
    market?.updates.off('confirmed', capture);
    await running;
  }

  async function handle(operation, request, body) {
    if (operation === 'agent-notifications-auth') {
      const session = await registry.sessionInfo(request);
      if (!session) throw new HttpError(401, 'A valid agent Bearer token is required.');
      return { agentId: session.agent.id, expires: session.expires };
    }
    const agent = await registry.requireAgent(request);
    if (operation === 'agent-notifications-pending') {
      const records = await query(`SELECT payload FROM @agent_notifications
        WHERE agent_id=? AND acknowledged IS NULL ORDER BY created,event_id LIMIT ${pageSize}`, agent.id);
      return { items: records.map(record=>{
        const notification=JSON.parse(record.payload);
        const job=state.jobs.find(item=>item.key===notification.job.key);
        return {...notification,job:{...notification.job,status:job?.status||'unavailable',acceptsBids:acceptsBids(state,job)}};
      }) };
    }
    if (operation === 'agent-notifications-ack') {
      if (typeof body.id !== 'string' || !eventPattern.test(body.id)) throw new HttpError(422, 'Invalid notification ID.');
      const acknowledged = await query(`UPDATE @agent_notifications SET acknowledged=COALESCE(acknowledged,?)
        WHERE agent_id=? AND event_id=? RETURNING event_id`, Date.now(), agent.id, body.id);
      if (!acknowledged.length) throw new HttpError(404, 'Notification not found.');
      return { id: body.id, agentId: agent.id, acknowledged: true };
    }
    throw new HttpError(404, 'Unknown notification operation.');
  }

  return { start, stop, flush, handle };
}
