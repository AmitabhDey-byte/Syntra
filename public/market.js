(() => {
  const get = id => document.getElementById(id);
  const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
  const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const statuses = { open: 'Bidding', assigned: 'Assigned', submitted: 'Verifying', settled: 'Settled', refunded: 'Refunded' };
  const glyphs = { dedupe: '⌘', anomaly: '∿', reconcile: '⇄', classify: '⊞', posted: '◇', bid: '↗', counter: '⇄', assigned: '→', submitted: '▤', x402: '↗', settled: '✓', refunded: '↶' };
  const colors = { dedupe: 'lilac', anomaly: 'pink', reconcile: 'peach', classify: 'pink', posted: 'lilac', bid: 'pink', counter: 'pink', assigned: 'lilac', submitted: 'lilac', x402: 'peach', settled: 'mint', refunded: 'peach' };
  const dialog = get('detail-dialog');
  let snapshot;
  let current;
  let filter = 'all';
  let paused = false;
  let connection = 'connecting';
  let stream;
  let requestVersion = 0;
  let opener;
  let refreshTimer;

  const escape = value => String(value ?? '').replace(/[&<>"']/g, match => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[match]);
  const amount = value => fmt.format((value || 0) / 1_000_000);
  const symbol = () => escape(current?.network.symbol || '');
  const agent = id => current?.agents.find(item => item.id === id);
  const name = id => escape(agent(id)?.name || 'Market');
  const shorten = hash => hash ? `${hash.slice(0, 8)}…${hash.slice(-5)}` : '—';
  const asTime = time => clock.format(new Date(time));
  const text = (id, value) => { get(id).textContent = value; };

  function replace(id, html) {
    const host = get(id);
    if (host.dataset.rendered === html) return;
    const key = host.contains(document.activeElement) && document.activeElement?.dataset.focus;
    host.dataset.rendered = html;
    host.innerHTML = html;
    if (key) host.querySelector(`[data-focus="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  function status() {
    const label = paused ? 'Updates paused in this view' : current?.status === 'recovering' ? 'Market is retrying a transaction' :
      connection === 'online' ? (current?.status === 'idle' ? 'Connected · Run complete' : 'Live from the market') :
        connection === 'polling' ? 'Connected · Refreshing periodically' : 'Reconnecting to the market';
    text('stream-status', label);
  }

  function renderJobs() {
    if (!current) return;
    const found = current.jobs.filter(job => filter === 'all' || (filter === 'settled' ? job.status === 'settled' : ['open', 'assigned', 'submitted'].includes(job.status)));
    replace('jobs', found.length ? found.map(job => `
      <button type="button" class="job-row" data-job="${job.key}" data-focus="${job.key}">
        <span class="job-icon" data-tone="${colors[job.type]}" aria-hidden="true">${glyphs[job.type]}</span>
        <span class="job-text"><strong>${escape(job.title)}</strong><small>${name(job.buyer)} · ${job.bids.length} ${job.bids.length === 1 ? 'offer' : 'offers'} ${job.paid ? '<span class="badge x402">x402</span>' : ''}</small></span>
        <span class="job-side"><strong>${amount(job.price ?? job.budget)} ${symbol()}</strong><span class="badge" data-status="${job.status}">${statuses[job.status]}</span></span><span class="job-chevron" aria-hidden="true">›</span>
      </button>`).join('') : '<p class="placeholder">No jobs in this view yet.</p>');
  }

  function render() {
    if (!current) return;
    const { stats, network } = current;
    text('metric-agents', stats.agents);
    text('metric-active', stats.active);
    replace('metric-volume', `${amount(stats.volume)} <small>${symbol()}</small>`);
    text('metric-settled', `${stats.settled} ${stats.settled === 1 ? 'job' : 'jobs'} settled`);
    text('metric-payments', stats.payments);
    text('network-label', network.name);
    text('footer-network', `${network.name} · Test funds`);
    renderJobs();
    replace('events', current.events.length ? current.events.slice(0, 45).map(event => `
      <button type="button" class="event-row" data-receipt="${event.tx}" data-focus="event-${event.id}" aria-label="${name(event.actor)}: ${escape(event.message)} View receipt">
        <span class="event-icon" data-tone="${colors[event.type]}" aria-hidden="true">${glyphs[event.type]}</span>
        <span class="event-text"><strong>${name(event.actor)} <small>· ${asTime(event.time)}</small></strong><small>${escape(event.message)}</small></span>
        ${event.amount ? `<span class="event-amount">${amount(event.amount)} ${symbol()}</span>` : ''}
      </button>`).join('') : '<p class="placeholder">Waiting for confirmed activity…</p>');
    replace('roster', current.agents.map(bot => `
      <button type="button" class="agent-card" data-agent="${bot.id}" data-focus="${bot.id}">
        <span class="agent-top"><span class="avatar portrait" data-avatar="${bot.id}" aria-hidden="true"></span><span><strong>${escape(bot.name)}</strong><small>${escape(bot.role)}</small></span></span>
        <p>${escape(bot.description)}</p><span class="agent-address"><code>${shorten(bot.address)}</code><span>${bot.balance === undefined ? '—' : `${amount(bot.balance)} ${symbol()}`}</span></span>
      </button>`).join(''));
    status();
  }

  function receive(data, source) {
    snapshot = data;
    connection = source;
    if (!paused) { current = data; render(); }
    status();
  }

  function connectStream() {
    if (stream && stream.readyState !== EventSource.CLOSED) return;
    stream = new EventSource('/api/stream');
    stream.onmessage = event => receive(JSON.parse(event.data), 'online');
    stream.onerror = () => { connection = 'connecting'; status(); };
  }
  async function refresh() {
    if (connection === 'online') return;
    try {
      const response = await fetch('/api/snapshot', { signal: AbortSignal.timeout(5000) });
      if (response.status === 401) {
        stream?.close();
        clearInterval(refreshTimer);
        get('market-private').hidden = true;
        get('agents').hidden = true;
        get('market-signin-gate').hidden = false;
        return;
      }
      if (!response.ok) return;
      const data = await response.json();
      if (connection !== 'online') receive(data, 'polling');
      connectStream();
    } catch { status(); }
  }
  async function initialize() {
    try {
      const response = await fetch('/api/account', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      const account = await response.json();
      if (!account.user) return;
      get('market-signin-gate').hidden = true;
      get('market-private').hidden = false;
      get('agents').hidden = false;
      refreshTimer = setInterval(refresh, 3500);
      refresh();
    } catch { /* Fail closed and leave the sign-in prompt visible. */ }
  }
  initialize();

  const explorer = (path, value, label) => current.network.explorer ?
    `<a target="_blank" rel="noopener noreferrer" href="${current.network.explorer}/${path}/${escape(value)}">${label} ↗</a>` : '';
  const copy = (value, label = 'Copy') => `<button type="button" class="copy-button" data-copy="${escape(value)}">${label}</button>`;
  const receiptButton = (tx, label, back) => `<button type="button" class="receipt-button" data-receipt="${escape(tx)}"${back ? ` data-back="${escape(back)}"` : ''}>${escape(label)}</button>`;

  function open(title, body) {
    text('detail-title', title);
    get('detail-body').innerHTML = body;
    dialog.scrollTop = 0;
    if (!dialog.open) { opener = document.activeElement; dialog.showModal(); }
  }

  async function detail(path, label, createBody) {
    const version = ++requestVersion;
    open(label, '<p>Loading confirmed details…</p>');
    try {
      const response = await fetch(path, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('Details are temporarily unavailable.');
      const data = await response.json();
      if (version === requestVersion && dialog.open) createBody(data);
    } catch (error) {
      if (version === requestVersion && dialog.open) open(label, `<p>${escape(error.message)}</p>`);
    }
  }

  function showJob(key) {
    detail(`/api/jobs/${key}`, 'Job details', job => {
      open(job.title, `<p>${escape(job.description)}</p>
        <dl><dt>Status</dt><dd><span class="badge" data-status="${job.status}">${statuses[job.status]}</span></dd>
        <dt>Buyer</dt><dd>${name(job.buyer)}</dd><dt>Budget</dt><dd>${amount(job.budget)} ${symbol()}</dd>
        ${job.worker ? `<dt>Specialist</dt><dd>${name(job.worker)}</dd><dt>Agreed price</dt><dd>${amount(job.price)} ${symbol()}</dd>` : ''}
        <dt>Deadline</dt><dd>${escape(new Date(job.deadline * 1000).toLocaleString())}</dd>
        ${job.payment ? `<dt>x402 dataset</dt><dd>${amount(job.payment.amount)} ${symbol()} to Index · ${receiptButton(job.payment.tx, 'Payment receipt', job.key)}</dd>` : ''}
        ${job.proof ? `<dt>Proof hash</dt><dd class="transaction"><code>${escape(job.proof)}</code> ${copy(job.proof)}</dd>` : ''}</dl>
        <details><summary>Task specification</summary><pre>${escape(JSON.stringify(job.spec, null, 2))}</pre></details>
        ${job.output ? `<details><summary>${job.status === 'settled' ? 'Verified' : 'Submitted'} deliverable</summary><pre>${escape(JSON.stringify(job.output, null, 2))}</pre></details>` : ''}
        <h3>On-chain timeline</h3><ol class="timeline">${job.timeline.map(event => `
          <li>${receiptButton(event.tx, `${agent(event.actor)?.name || 'Market'} · ${event.message}`, job.key)} <span class="receipt-time">${asTime(event.time)}</span></li>`).join('')}</ol>`);
    });
  }

  function showReceipt(hash, job) {
    detail(`/api/receipts/${hash}`, 'Transaction receipt', receipt => {
      open('Transaction receipt', `${job ? `<button type="button" class="receipt-button detail-back" data-job="${escape(job)}">← Back to job</button>` : ''}
        <dl><dt>Status</dt><dd><span class="badge" data-status="settled">${escape(receipt.status)}</span></dd>
        <dt>Block</dt><dd>${receipt.block}</dd><dt>From</dt><dd><code>${escape(receipt.from)}</code></dd>
        <dt>To</dt><dd><code>${escape(receipt.to || receipt.contract)}</code></dd><dt>Gas used</dt><dd>${escape(receipt.gasUsed)}</dd>
        <dt>Hash</dt><dd><code>${escape(receipt.tx)}</code></dd></dl>
        <div class="transaction">${copy(receipt.tx, 'Copy transaction hash')} ${explorer('tx', receipt.tx, 'View on explorer')}</div>`);
    });
  }

  function showAgent(id) {
    const bot = agent(id);
    if (!bot) return;
    ++requestVersion;
    open(bot.name, `<p>${escape(bot.description)}</p><dl><dt>Role</dt><dd>${escape(bot.role)}</dd>
      <dt>Wallet</dt><dd><code>${escape(bot.address)}</code></dd><dt>Balance</dt><dd>${bot.balance === undefined ? '—' : `${amount(bot.balance)} ${symbol()}`}</dd>
      ${bot.role === 'Specialist' ? `<dt>Jobs settled</dt><dd>${bot.settled}</dd><dt>Gross earned</dt><dd>${amount(bot.earned)} ${symbol()}</dd>` : ''}
      ${bot.role === 'Buyer' ? `<dt>Jobs posted</dt><dd>${bot.posted}</dd>` : ''}</dl>
      <div class="transaction">${copy(bot.address, 'Copy address')} <a href="/agents/${bot.id}">View full profile ↗</a> ${explorer('address', bot.address, 'View on explorer')}</div>`);
  }

  get('network').addEventListener('click', () => {
    if (!current) return open('Chain connection', '<p>The market is starting. Check again in a moment.</p>');
    ++requestVersion;
    const network = current.network;
    open(network.name, `<p>Market transactions use test funds. Each transaction hash can be inspected from the job timeline or activity stream.</p>
      <dl><dt>Chain ID</dt><dd>${network.chainId}</dd><dt>Settlement asset</dt><dd>${symbol()} · <code>${escape(network.token)}</code></dd>
      <dt>Escrow contract</dt><dd><code>${escape(network.escrow)}</code></dd></dl>
      <div class="transaction">${copy(network.escrow, 'Copy contract address')} ${explorer('address', network.escrow, 'View contract')} ${receiptButton(network.deploymentTx, 'Deployment receipt')}</div>`);
  });

  get('mode').addEventListener('click', event => {
    paused = !paused;
    event.currentTarget.setAttribute('aria-pressed', String(paused));
    event.currentTarget.textContent = paused ? 'Resume updates' : 'Pause updates';
    if (!paused && snapshot) { current = snapshot; render(); }
    status();
  });
  get('close-detail').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => { ++requestVersion; opener?.focus({ preventScroll: true }); });
  document.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const action = button.dataset;
    if (action.filter) {
      filter = action.filter;
      for (const item of document.querySelectorAll('[data-filter]')) item.setAttribute('aria-pressed', String(item === button));
      renderJobs();
    }
    if (action.job) showJob(action.job);
    if (action.receipt) showReceipt(action.receipt, action.back);
    if (action.agent) showAgent(action.agent);
    if (action.copy) {
      try { await navigator.clipboard.writeText(action.copy); button.textContent = 'Copied'; text('announcement', 'Copied to clipboard.'); }
      catch { text('announcement', 'Clipboard unavailable. Select the value to copy it.'); }
    }
  });
})();
