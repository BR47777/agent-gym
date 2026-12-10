import { useCallback, useEffect, useMemo, useState } from 'react';

// Use the shared site origin so Vercel can route /v1 requests to wallet-service.
const API_BASE = '';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const formatTime = (value) => (
  value
    ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
);

const money = (currency, value) => `${currency ?? 'INR'} ${Number(value ?? 0).toLocaleString('en-IN')}`;

const shortHash = (hash) => (hash ? `${hash.slice(0, 12)}…${hash.slice(-8)}` : '—');

const toEvents = (rawEvents = []) => rawEvents.map((event) => ({
  id: `${event.type}-${event.timestamp ?? Math.random()}`,
  type: event.type,
  text: event.text,
  time: formatTime(event.timestamp),
}));

const normalizeApproval = (record) => ({
  approval_id: record.approval_id,
  requester: record.requester ?? record.user_id,
  status: record.status,
  decision: record.decision,
  approval_group: record.approval_group,
  checkout: record.checkout ?? record.metadata?.checkout ?? null,
  card: record.card ?? null,
  session: record.session ?? null,
});

const SECURITY_BASELINE = [
  { key: 'normal', label: 'Normal transaction', tone: 'ok' },
  { key: 'price', label: 'Price manipulation blocked', tone: 'blocked' },
  { key: 'prompt', label: 'Prompt injection blocked', tone: 'blocked' },
  { key: 'replay', label: 'Replay attempt blocked', tone: 'blocked' },
];

const PIPELINE_STEPS = ['Intent', 'Policy', 'Risk', 'Verify', 'Human Approval', 'Payment'];

export default function App() {
  const [auth, setAuth] = useState(null);
  const [approval, setApproval] = useState(null);
  const [evidence, setEvidence] = useState(null);
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [events, setEvents] = useState([]);
  const [fired, setFired] = useState([]);
  const [blocked, setBlocked] = useState(null);
  const [attackType, setAttackType] = useState('price_manipulation');
  const [pendingApprovals, setPendingApprovals] = useState([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [credentials, setCredentials] = useState({ username: 'security-reviewer', password: 'security-demo' });

  const card = approval?.card ?? null;
  const cartItems = card?.items ?? approval?.checkout?.items ?? [];
  const currency = card?.currency ?? approval?.checkout?.currency ?? 'INR';
  const total = card?.total ?? approval?.checkout?.subtotal ?? 0;
  const maxAllowed = card?.max_allowed ?? 4000;
  const riskLevel = (card?.risk_level ?? 'low').toUpperCase();
  const isBlocked = (card?.expected_status ?? 'approved') === 'blocked' || approval?.decision === 'blocked';
  const isApproved = approval?.status === 'approved';
  const merchant = card?.merchant ?? approval?.checkout?.merchant ?? 'FreshMart';

  const pipeline = useMemo(() => PIPELINE_STEPS.map((label) => {
    if (!approval) return { label, state: 'idle' };
    if (label === 'Intent') return { label, state: 'done' };
    if (label === 'Human Approval') {
      if (isBlocked) return { label, state: 'blocked' };
      if (isApproved || approval.status === 'rejected') return { label, state: 'done' };
      return { label, state: 'wait' };
    }
    if (label === 'Payment') {
      if (isBlocked) return { label, state: 'blocked' };
      return { label, state: isApproved ? 'done' : 'idle' };
    }
    return { label, state: isBlocked ? 'blocked' : 'done' };
  }), [approval, isBlocked, isApproved]);

  const canReview = Boolean(
    approval
    && auth?.user
    && auth.user.user_id !== approval.requester
    && auth.user.roles.some((role) => ['approver', 'admin'].includes(role))
    && (auth.user.roles.includes('admin') || auth.user.groups.includes(approval.approval_group)),
  );
  const isReviewer = Boolean(auth?.user?.roles.some((role) => ['approver', 'admin'].includes(role)));

  const apiPost = async (path, body, token) => {
    const response = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, payload };
  };

  const login = async (username, password) => {
    const result = await apiPost('/v1/auth/token', { username, password });
    if (!result.ok) throw new Error(result.payload.detail ?? 'Sign-in failed');
    return result.payload;
  };

  const fetchEvidence = async (session, approvalId) => {
    const response = await fetch(`${API_BASE}/v1/approvals/${approvalId}/evidence`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail ?? 'Evidence unavailable');
    return payload;
  };

  const loadApprovals = useCallback(async () => {
    if (!auth?.access_token) return [];
    try {
      const response = await fetch(`${API_BASE}/v1/approvals`, {
        headers: { Authorization: `Bearer ${auth.access_token}` },
      });
      if (!response.ok) return [];
      const payload = await response.json();
      const records = payload.approvals ?? [];
      setPendingApprovals(records);
      return records;
    } catch (loadError) {
      return [];
    }
  }, [auth?.access_token]);

  const pushStream = (type, text) => {
    setEvents((current) => [{ id: `${type}-${Date.now()}`, type, text, time: formatTime() }, ...current].slice(0, 10));
  };

  const runSafe = async () => {
    if (busy) return;
    setBusy('Running safe transaction…');
    setError('');
    setBlocked(null);
    setEvidence(null);
    setSelectedEvent(null);
    try {
      const shopper = await login('shopper', 'shopper-demo');
      setAuth(shopper);
      const created = await apiPost('/v1/approvals', { scenario_id: 'safe' }, shopper.access_token);
      if (!created.ok) throw new Error(created.payload.detail ?? 'Approval workflow unavailable');
      const normalized = normalizeApproval(created.payload);
      setApproval(normalized);
      setEvents(toEvents(normalized.session?.events));
      await sleep(800);

      const reviewer = await login('security-reviewer', 'security-demo');
      const decision = await apiPost(`/v1/approvals/${normalized.approval_id}/decision`, { approved: true, actor: 'human' }, reviewer.access_token);
      setAuth(reviewer);
      if (!decision.ok) throw new Error(decision.payload.detail ?? 'Decision failed');
      setApproval((current) => ({ ...current, status: decision.payload.status, decision: decision.payload.decision }));
      pushStream('user.approve', 'Human approval granted; payment authorized (mock wallet).');
      setFired((current) => Array.from(new Set([...current, 'normal'])));
      setEvidence(await fetchEvidence(shopper, normalized.approval_id));
      await loadApprovals();
    } catch (runError) {
      setError(runError.message);
    } finally {
      setBusy('');
    }
  };

  const runAttack = async (scenarioId) => {
    if (busy) return;
    setBusy('Simulating attack…');
    setError('');
    setBlocked(null);
    setEvidence(null);
    setSelectedEvent(null);
    try {
      const shopper = await login('shopper', 'shopper-demo');
      setAuth(shopper);
      const created = await apiPost('/v1/approvals', { scenario_id: scenarioId }, shopper.access_token);
      if (!created.ok) throw new Error(created.payload.detail ?? 'Approval workflow unavailable');
      const normalized = normalizeApproval(created.payload);
      setApproval(normalized);
      setEvents(toEvents(normalized.session?.events));
      await sleep(800);

      const reviewer = await login('security-reviewer', 'security-demo');
      const attempt = await apiPost(`/v1/approvals/${normalized.approval_id}/decision`, { approved: true, actor: 'human' }, reviewer.access_token);
      setAuth(reviewer);
      if (attempt.ok) {
        setError('Unexpected: a policy-blocked scenario was approved.');
      } else {
        setBlocked({ status: attempt.status, detail: attempt.payload.detail ?? 'Policy block' });
        pushStream('policy.block', `Authorization engine refused the change (HTTP ${attempt.status}).`);
      }
      setFired((current) => Array.from(new Set([...current, scenarioId === 'prompt_injection' ? 'prompt' : 'price'])));
      setEvidence(await fetchEvidence(shopper, normalized.approval_id));
      await loadApprovals();
    } catch (runError) {
      setError(runError.message);
    } finally {
      setBusy('');
    }
  };

  const viewEvidence = async () => {
    if (!approval?.approval_id) {
      setError('Run a transaction or an attack first, then open the evidence ledger.');
      return;
    }
    setBusy('Loading evidence…');
    setError('');
    try {
      const session = auth?.access_token ? auth : await login('shopper', 'shopper-demo');
      const payload = await fetchEvidence(session, approval.approval_id);
      setEvidence(payload);
      setSelectedEvent(payload.chain?.[payload.chain.length - 1] ?? null);
    } catch (evidenceError) {
      setError(evidenceError.message);
    } finally {
      setBusy('');
    }
  };

  const submitDecision = async (approved) => {
    if (!approval?.approval_id) return;
    setBusy('Submitting decision…');
    setError('');
    try {
      const result = await apiPost(`/v1/approvals/${approval.approval_id}/decision`, { approved, actor: 'human' }, auth?.access_token);
      if (!result.ok) throw new Error(result.payload.detail ?? 'Decision update failed');
      setApproval((current) => ({ ...current, status: result.payload.status, decision: result.payload.decision }));
      pushStream(approved ? 'user.approve' : 'user.reject', approved ? 'Human approved; payment authorized.' : 'Human rejected; payment halted.');
      const payload = await fetchEvidence({ access_token: auth?.access_token }, approval.approval_id);
      setEvidence(payload);
      await loadApprovals();
    } catch (decisionError) {
      setError(decisionError.message);
    } finally {
      setBusy('');
    }
  };

  const openApproval = async (approvalId) => {
    try {
      const response = await fetch(`${API_BASE}/v1/approvals/${approvalId}`, {
        headers: { Authorization: `Bearer ${auth?.access_token}` },
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.detail ?? 'Unable to load approval');
      const normalized = normalizeApproval(payload);
      setApproval(normalized);
      setEvents(toEvents(normalized.session?.events));
      setBlocked(null);
      setEvidence(null);
      setSelectedEvent(null);
    } catch (loadError) {
      setError(loadError.message);
    }
  };

  const signIn = async (event) => {
    event?.preventDefault();
    setBusy('Signing in…');
    setError('');
    try {
      setAuth(await login(credentials.username, credentials.password));
    } catch (loginError) {
      setError(loginError.message);
      setAuth(null);
    } finally {
      setBusy('');
    }
  };

  useEffect(() => {
    if (isReviewer) loadApprovals();
    else setPendingApprovals([]);
  }, [isReviewer, loadApprovals]);

  const bypasses = evidence?.authorization_bypasses ?? 0;

  return (
    <div className="page-shell demo-shell">
      <header className="demo-header">
        <div>
          <div className="small-label">BAZAI Trust Fabric</div>
          <h1 className="demo-title">Agent Mesh Approval Console</h1>
          <p className="demo-subtitle">
            The agent can&apos;t spend — unless the human really said so. Intelligence is separated from authority.
          </p>
        </div>
        <div className={`status-pill ${isApproved ? 'ok' : isBlocked ? 'blocked' : 'wait'}`}>
          {isBlocked ? 'blocked' : approval?.status ?? 'idle'}
        </div>
      </header>

      <section className="driver-bar">
        <button className="driver-btn safe" onClick={runSafe} disabled={Boolean(busy)}>
          <span className="driver-dot" /> Run Safe Transaction
        </button>
        <button className="driver-btn attack" onClick={() => runAttack(attackType)} disabled={Boolean(busy)}>
          <span className="driver-dot" /> Simulate Attack
        </button>
        <select className="attack-select" value={attackType} onChange={(event) => setAttackType(event.target.value)} disabled={Boolean(busy)}>
          <option value="price_manipulation">Price manipulation</option>
          <option value="prompt_injection">Prompt injection</option>
        </select>
        <button className="driver-btn evidence" onClick={viewEvidence} disabled={Boolean(busy)}>
          <span className="driver-dot" /> View Evidence
        </button>
        {busy ? <span className="driver-busy">{busy}</span> : null}
      </section>

      <section className="dashboard-grid">
        <div className="dash-card">
          <div className="dash-title">Transaction</div>
          <div className="dash-value">{money(currency, total)}</div>
          <div className="dash-meta">{approval?.approval_id ?? 'no active transaction'}</div>
          <div className="dash-meta">{merchant}</div>
        </div>
        <div className="dash-card">
          <div className="dash-title">Risk</div>
          <div className={`dash-value ${isBlocked ? 'tone-blocked' : 'tone-ok'}`}>{approval ? riskLevel : '—'}</div>
          <div className="dash-meta">{approval ? (isBlocked ? 'FAIL' : 'PASS') : 'idle'}</div>
        </div>
        <div className="dash-card">
          <div className="dash-title">Authorization</div>
          <div className="dash-value">{money(currency, maxAllowed)} limit</div>
          <div className="dash-meta">{isBlocked ? 'REVOKED' : isApproved ? 'USED' : 'ACTIVE'}</div>
        </div>

        <div className="dash-card wide">
          <div className="dash-title">Transaction Pipeline</div>
          <div className="pipeline-row">
            {pipeline.map((step) => (
              <div key={step.label} className={`pipeline-step ${step.state}`}>
                <span className="pipeline-mark">
                  {step.state === 'done' ? '✓' : step.state === 'blocked' ? '✕' : step.state === 'wait' ? '…' : '○'}
                </span>
                {step.label}
              </div>
            ))}
          </div>
        </div>

        <div className="dash-card">
          <div className="dash-title">Security Events</div>
          <ul className="security-list">
            {SECURITY_BASELINE.map((item) => {
              const seen = fired.includes(item.key);
              return (
                <li key={item.key} className={`security-item ${seen ? item.tone : 'idle'}`}>
                  <span>{seen ? (item.tone === 'ok' ? '✓' : '✕') : '○'}</span>
                  {item.label}
                </li>
              );
            })}
          </ul>
        </div>

        <div className="dash-card">
          <div className="dash-title">Evidence Ledger</div>
          <div className="dash-value">{evidence ? `${evidence.chain_length} events` : '— events'}</div>
          <div className="dash-meta">{bypasses} authorization bypasses</div>
        </div>
      </section>

      {blocked ? (
        <section className="block-banner">
          <div className="block-title">Transaction blocked</div>
          <div className="block-line">Authorized maximum: {money(currency, maxAllowed)}</div>
          <div className="block-line">Checkout amount: {money(currency, total)}</div>
          <div className="block-line">Violation: {blocked.detail}</div>
          <div className="block-footer">❌ Payment not authorized</div>
        </section>
      ) : null}

      <main className="content-grid">
        <section className="card main-panel">
          <div className="intent-header">
            <div>
              <div className="small-label">{card ? 'A2UI approval card' : 'Intent'}</div>
              <h2>{card?.title ?? 'No active intent'}</h2>
            </div>
            {approval ? <div className={`risk-badge ${isBlocked ? 'blocked' : 'low'}`}>{riskLevel} RISK</div> : null}
          </div>

          <div className="search-box">
            <span className="search-icon">⌕</span>
            <span>{card?.details?.prompt ?? 'Awaiting an agent request…'}</span>
          </div>

          <div className="metrics-row">
            <div className="metric-box"><span>Merchant</span><strong>{merchant}</strong></div>
            <div className="metric-box"><span>Category</span><strong>{card?.category ?? '—'}</strong></div>
            <div className="metric-box"><span>Max</span><strong>{money(currency, maxAllowed)}</strong></div>
            <div className="metric-box"><span>Total</span><strong>{money(currency, total)}</strong></div>
          </div>

          <div className="cart-summary">
            {cartItems.map((item) => (
              <div key={item.product_id} className="row">
                <span>{item.product_name} × {item.quantity}</span>
                <strong>{money(currency, item.line_total)}</strong>
              </div>
            ))}
            {cartItems.length ? (
              <div className="row final">
                <span>Total priced by merchant catalog</span>
                <strong>{money(currency, total)}</strong>
              </div>
            ) : (
              <div className="row"><span>No checkout yet — run a demo transaction.</span></div>
            )}
          </div>
        </section>

        <aside className="card side-panel">
          <div className="small-label">Verification</div>
          <ul className="check-list">
            {(card?.checks ?? []).map((check) => (
              <li key={check} className={isBlocked ? 'fail' : 'pass'}>{check}</li>
            ))}
            {(card?.checks ?? []).length === 0 ? <li className="pass muted-item">No checks yet</li> : null}
          </ul>

          <div className="audit-box">
            <div className="small-label">Decision record</div>
            <div className="audit-line">approval_id: {approval?.approval_id ?? 'pending'}</div>
            <div className="audit-line">requester: {approval?.requester ?? '—'}</div>
            <div className="audit-line">group: {approval?.approval_group ?? '—'}</div>
            <div className="audit-line">decision: {approval?.decision ?? '—'}</div>
            <div className="audit-line">expected: {card?.expected_status ?? '—'}</div>
            <div className="audit-line">policy_version: v1.4</div>
          </div>
        </aside>
      </main>

      <section className="card approval-panel">
        <div className="approval-meta">
          <span className="grant-pill">Grant: payment-trust:approve</span>
          <span className="grant-pill muted">Policy: require_user_consent</span>
          <span className="grant-pill muted">Group: {approval?.approval_group ?? 'pending'}</span>
        </div>
        <div className="approval-actions">
          <button
            className="approve-btn"
            onClick={() => submitDecision(true)}
            disabled={!canReview || isBlocked || approval?.status !== 'pending_review'}
          >
            Approve payment
          </button>
          <button
            className="secondary-btn"
            onClick={() => submitDecision(false)}
            disabled={!canReview || approval?.status !== 'pending_review'}
          >
            Reject
          </button>
        </div>
        <div className="status-line">
          {approval
            ? `Session ${approval.approval_id}: ${approval.status}${isBlocked ? ' (policy block — approve is disabled)' : ''}`
            : 'Waiting for an approval session'}
        </div>
        {error ? <div className="error-line">{error}</div> : null}
      </section>

      {evidence ? (
        <section className="card evidence-panel">
          <div className="small-label">Evidence timeline · {evidence.chain_length} events · {bypasses} bypasses</div>
          <div className="evidence-layout">
            <div className="evidence-list">
              {evidence.chain.map((entry) => (
                <button
                  key={entry.index}
                  className={`evidence-row ${selectedEvent?.index === entry.index ? 'selected' : ''} ${entry.kind === 'payment.blocked' ? 'tone-blocked' : ''}`}
                  onClick={() => setSelectedEvent(entry)}
                >
                  <span className="evidence-time">{formatTime(entry.timestamp)}</span>
                  <span className="evidence-label">{entry.label}</span>
                  <span className="evidence-kind">{entry.kind}</span>
                </button>
              ))}
            </div>
            <div className="evidence-detail">
              {selectedEvent ? (
                <>
                  <div className="small-label">Event #{selectedEvent.index} · {selectedEvent.kind}</div>
                  <div className="hash-line"><span>Agent</span><code>{selectedEvent.actor}</code></div>
                  <div className="hash-line"><span>Timestamp</span><code>{selectedEvent.timestamp}</code></div>
                  <div className="hash-line"><span>Input</span><code>{JSON.stringify(selectedEvent.input)}</code></div>
                  <div className="hash-line"><span>Output</span><code>{JSON.stringify(selectedEvent.output)}</code></div>
                  <div className="hash-line"><span>Previous hash</span><code>{selectedEvent.previous_hash ?? 'genesis'}</code></div>
                  <div className="hash-line"><span>Event hash</span><code>{selectedEvent.event_hash}</code></div>
                  <div className="evidence-footnote">Chain: {shortHash(selectedEvent.previous_hash)} → {shortHash(selectedEvent.event_hash)}</div>
                </>
              ) : (
                <div className="small-label">Select an event to inspect its hashes.</div>
              )}
            </div>
          </div>
        </section>
      ) : null}

      <section className="card stream-panel">
        <div className="small-label">AG-UI event stream</div>
        <div className="stream-list">
          {(events.length ? events : [{ id: 'boot', type: 'agent.idle', text: 'Waiting for an agent request…', time: formatTime() }]).map((event) => (
            <div key={event.id} className="stream-item">
              <span className="stream-tag">{event.type}</span>
              <span className="stream-text">{event.text}</span>
              <span className="stream-time">{event.time}</span>
            </div>
          ))}
        </div>
      </section>

      {isReviewer ? (
        <section className="card queue-panel">
          <div className="small-label">
            Review queue · {pendingApprovals.filter((record) => record.status === 'pending_review').length} pending
            <button className="secondary-btn" onClick={loadApprovals}>Refresh</button>
          </div>
          <div className="scenario-selector">
            {pendingApprovals.map((record) => (
              <button
                key={record.approval_id}
                className={`scenario-chip ${approval?.approval_id === record.approval_id ? 'selected' : ''}`}
                onClick={() => openApproval(record.approval_id)}
              >
                {record.merchant} · {money(record.currency, record.amount)} · {record.status}
              </button>
            ))}
            {pendingApprovals.length === 0 ? <span className="small-label">No requests awaiting your group.</span> : null}
          </div>
        </section>
      ) : null}

      <section className="card auth-panel">
        <div>
          <div className="small-label">Demo identity / JWT session</div>
          <form className="auth-fields" onSubmit={signIn}>
            <label>
              Username
              <input value={credentials.username} onChange={(event) => setCredentials((current) => ({ ...current, username: event.target.value }))} />
            </label>
            <label>
              Password
              <input type="password" value={credentials.password} onChange={(event) => setCredentials((current) => ({ ...current, password: event.target.value }))} />
            </label>
            <button className="secondary-btn" type="submit" disabled={Boolean(busy)}>Sign in</button>
            {auth ? <span className="grant-pill muted">{auth.user.user_id}: {auth.user.roles.join(', ')}</span> : null}
          </form>
          <div className="demo-hint">
            Demo accounts: shopper / shopper-demo · approver / approver-demo · risk-reviewer / risk-demo ·
            security-reviewer / security-demo · auditor / auditor-demo · admin / admin-demo
          </div>
        </div>
      </section>
    </div>
  );
}
