import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity,
  Bot,
  Brain,
  Check,
  ChevronRight,
  CircleDollarSign,
  ClipboardCheck,
  CloudCog,
  Cpu,
  Database,
  FileCode2,
  Gauge,
  GitBranch,
  Globe2,
  Eye,
  EyeOff,
  ExternalLink,
  KeyRound,
  Lock,
  MemoryStick,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Terminal,
  TriangleAlert,
  Zap
} from 'lucide-react';
import './styles.css';

const sampleIntents = [
  'Deploy a payment service globally with high availability and optimize GPU costs.',
  'Deploy a FastAPI app with autoscaling, public ingress, and SLO monitoring.',
  'Run a Redis-backed customer API with low latency in Asia and US East.',
  'Deploy an ML inference endpoint with GPU fallback and strict network policy.'
];

const agents = [
  {
    name: 'Intent Agent',
    icon: Brain,
    status: 'Parsed',
    detail: 'Extracts workload type, latency target, regions, availability, and cost goals.'
  },
  {
    name: 'Planning Agent',
    icon: GitBranch,
    status: 'Planned',
    detail: 'Selects namespace, deployment topology, service exposure, HPA, and node pools.'
  },
  {
    name: 'Security Agent',
    icon: ShieldCheck,
    status: 'Guarded',
    detail: 'Applies RBAC, secret boundaries, network policy, and approval requirements.'
  },
  {
    name: 'Resource Optimizer',
    icon: CircleDollarSign,
    status: 'Optimized',
    detail: 'Balances CPU, memory, GPU, replica count, and cost budgets.'
  },
  {
    name: 'Healing Agent',
    icon: Activity,
    status: 'Watching',
    detail: 'Detects crash loops, OOM kills, node pressure, and failing rollouts.'
  }
];

const generatedResources = [
  { kind: 'Namespace', name: 'payments-prod', risk: 'low' },
  { kind: 'Deployment', name: 'payment-api', risk: 'medium' },
  { kind: 'Service', name: 'payment-api-svc', risk: 'low' },
  { kind: 'Ingress', name: 'global-payment-ingress', risk: 'medium' },
  { kind: 'HorizontalPodAutoscaler', name: 'payment-api-hpa', risk: 'low' },
  { kind: 'NetworkPolicy', name: 'payment-api-deny-by-default', risk: 'medium' },
  { kind: 'RoleBinding', name: 'payment-api-runtime', risk: 'high' },
  { kind: 'ServiceMonitor', name: 'payment-api-slo', risk: 'low' }
];

const memoryEvents = [
  {
    title: 'Redis timeout',
    confidence: '93%',
    fix: 'Increase memory request and move cache workload to memory-optimized nodes.'
  },
  {
    title: 'GPU queue saturation',
    confidence: '88%',
    fix: 'Shift burst traffic to spot GPU pool with on-demand fallback.'
  },
  {
    title: 'Ingress conflict',
    confidence: '81%',
    fix: 'Reconcile host rule ownership and regenerate gateway route.'
  }
];

const yamlPreview = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: payment-api
  namespace: payments-prod
spec:
  replicas: 5
  selector:
    matchLabels:
      app: payment-api
  template:
    metadata:
      labels:
        app: payment-api
    spec:
      serviceAccountName: payment-api-runtime
      containers:
        - name: api
          image: ghcr.io/bazai/payment-api:stable
          resources:
            requests:
              cpu: "500m"
              memory: "768Mi"
            limits:
              cpu: "2"
              memory: "1536Mi"`;

function App() {
  const [intent, setIntent] = useState(sampleIntents[0]);
  const [isRunning, setIsRunning] = useState(false);
  const [approved, setApproved] = useState(false);
  const [incident, setIncident] = useState('normal');
  const [credentials, setCredentials] = useState({ deepagents: '', huggingface: '' });
  const [savedKeys, setSavedKeys] = useState({ deepagents: false, huggingface: false });
  const [visibleKeys, setVisibleKeys] = useState({ deepagents: false, huggingface: false });

  function saveKey(provider) {
    if (!credentials[provider].trim()) return;
    setSavedKeys((current) => ({ ...current, [provider]: true }));
  }

  function removeKey(provider) {
    setCredentials((current) => ({ ...current, [provider]: '' }));
    setSavedKeys((current) => ({ ...current, [provider]: false }));
  }

  const parsedIntent = useMemo(() => deriveIntent(intent), [intent]);
  const runState = isRunning ? 'Executing controlled plan' : 'Ready for intent';

  function startRun() {
    setIsRunning(true);
    window.setTimeout(() => setIsRunning(false), 1800);
  }

  function resetDemo() {
    setApproved(false);
    setIncident('normal');
    setIsRunning(false);
  }

  return (
    <main>
      <section className="hero">
        <div className="hero-grid">
          <div className="hero-copy">
            <div className="eyebrow">
              <CloudCog size={16} />
              Infrastructure as Agent
            </div>
            <h1>Kubernetes control plane that reasons before it acts.</h1>
            <p>
              Declare operational intent in natural language. Agents translate it into a governed
              Kubernetes plan, enforce policy, watch telemetry, and learn from past incidents.
            </p>
            <div className="hero-actions">
              <button className="primary" onClick={startRun}>
                <Play size={18} />
                Run Control Plane
              </button>
              <button className="secondary" onClick={resetDemo}>
                <RotateCcw size={18} />
                Reset
              </button>
            </div>
          </div>

          <div className="terminal-panel" aria-label="Kubernetes failure terminal">
            <div className="terminal-top">
              <Terminal size={16} />
              <span>cluster-events</span>
            </div>
            <pre>{`$ kubectl apply -f deployment.yaml
error: CrashLoopBackOff
warning: Memory pressure detected
warning: Node unavailable
warning: Ingress conflict

$ iaaa run --intent "${intent.slice(0, 48)}..."
status: ${runState}`}</pre>
          </div>
        </div>
      </section>

      <section className="keys-section" aria-labelledby="keys-title">
        <div className="keys-heading">
          <div>
            <span className="label">Connections</span>
            <h2 id="keys-title">API keys</h2>
            <p>Connect the providers used by your agent and generation workflows.</p>
          </div>
          <span className="keys-security"><Lock size={15} /> Session only</span>
        </div>
        <div className="keys-grid">
          <KeyCard
            provider="deepagents"
            title="DeepAgents"
            description="Power agent planning and tool use with your model provider."
            placeholder="sk-…"
            value={credentials.deepagents}
            saved={savedKeys.deepagents}
            visible={visibleKeys.deepagents}
            onChange={(value) => setCredentials((current) => ({ ...current, deepagents: value }))}
            onToggle={() => setVisibleKeys((current) => ({ ...current, deepagents: !current.deepagents }))}
            onSave={() => saveKey('deepagents')}
            onRemove={() => removeKey('deepagents')}
            href="https://github.com/langchain-ai/deepagents"
          />
          <KeyCard
            provider="huggingface"
            title="Hugging Face"
            description="Authenticate model downloads and hosted inference for Diffusers.js."
            placeholder="hf_…"
            value={credentials.huggingface}
            saved={savedKeys.huggingface}
            visible={visibleKeys.huggingface}
            onChange={(value) => setCredentials((current) => ({ ...current, huggingface: value }))}
            onToggle={() => setVisibleKeys((current) => ({ ...current, huggingface: !current.huggingface }))}
            onSave={() => saveKey('huggingface')}
            onRemove={() => removeKey('huggingface')}
            href="https://github.com/huggingface/diffusers.js"
          />
        </div>
        <p className="keys-note">Keys stay in this page’s memory and are cleared when you reload. Connect a backend vault before using this with real credentials.</p>
      </section>

      <section className="workspace">
        <div className="intent-panel">
          <div className="panel-heading">
            <div>
              <span className="label">Intent Layer</span>
              <h2>Tell the cluster what outcome you want</h2>
            </div>
            <Sparkles size={22} />
          </div>
          <textarea value={intent} onChange={(event) => setIntent(event.target.value)} />
          <div className="chips">
            {sampleIntents.map((sample) => (
              <button key={sample} onClick={() => setIntent(sample)}>
                {sample.split(' ').slice(0, 5).join(' ')}
              </button>
            ))}
          </div>
        </div>

        <div className="intent-output">
          <div className="panel-heading compact">
            <span className="label">Parsed Contract</span>
            <ClipboardCheck size={20} />
          </div>
          <dl>
            <div>
              <dt>Workload</dt>
              <dd>{parsedIntent.workload}</dd>
            </div>
            <div>
              <dt>Regions</dt>
              <dd>{parsedIntent.regions}</dd>
            </div>
            <div>
              <dt>SLO</dt>
              <dd>{parsedIntent.slo}</dd>
            </div>
            <div>
              <dt>Optimization</dt>
              <dd>{parsedIntent.optimization}</dd>
            </div>
          </dl>
        </div>
      </section>

      <section className="agents-section">
        <div className="section-title">
          <span className="label">Multi-Agent Control Plane</span>
          <h2>Specialized agents, bounded authority</h2>
        </div>
        <div className="agent-grid">
          {agents.map((agent) => {
            const Icon = agent.icon;
            return (
              <article key={agent.name} className="agent-card">
                <div className="agent-icon">
                  <Icon size={22} />
                </div>
                <div>
                  <div className="agent-title">
                    <h3>{agent.name}</h3>
                    <span>{agent.status}</span>
                  </div>
                  <p>{agent.detail}</p>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="operations">
        <div className="resource-panel">
          <div className="panel-heading">
            <div>
              <span className="label">Generated Plan</span>
              <h2>Kubernetes resources</h2>
            </div>
            <FileCode2 size={22} />
          </div>
          <div className="resource-list">
            {generatedResources.map((resource) => (
              <div className="resource-row" key={resource.name}>
                <div>
                  <strong>{resource.kind}</strong>
                  <span>{resource.name}</span>
                </div>
                <RiskBadge risk={resource.risk} />
              </div>
            ))}
          </div>
        </div>

        <div className="yaml-panel">
          <div className="panel-heading compact">
            <span className="label">Preview</span>
            <Database size={20} />
          </div>
          <pre>{yamlPreview}</pre>
        </div>
      </section>

      <section className="governance">
        <div className="approval-panel">
          <div className="panel-heading">
            <div>
              <span className="label">Governance</span>
              <h2>LLMs reason. Policy decides.</h2>
            </div>
            <Lock size={22} />
          </div>
          <div className="policy-stack">
            <PolicyItem icon={ShieldCheck} title="RBAC boundary" value="namespace-scoped write access" />
            <PolicyItem icon={Gauge} title="Execution budget" value="max 2 node pool changes per run" />
            <PolicyItem icon={ClipboardCheck} title="Human approval" value="required for high-risk RBAC and ingress changes" />
          </div>
          <button className={approved ? 'approved' : 'primary'} onClick={() => setApproved(true)}>
            {approved ? <Check size={18} /> : <ChevronRight size={18} />}
            {approved ? 'Approved for execution' : 'Approve guarded execution'}
          </button>
        </div>

        <div className="incident-panel">
          <div className="panel-heading">
            <div>
              <span className="label">Self-Healing Loop</span>
              <h2>Failure diagnosis</h2>
            </div>
            <TriangleAlert size={22} />
          </div>
          <div className="incident-controls">
            <button className={incident === 'normal' ? 'selected' : ''} onClick={() => setIncident('normal')}>
              Normal
            </button>
            <button className={incident === 'oom' ? 'selected' : ''} onClick={() => setIncident('oom')}>
              OOMKilled
            </button>
            <button className={incident === 'spike' ? 'selected' : ''} onClick={() => setIncident('spike')}>
              Traffic Spike
            </button>
          </div>
          <IncidentState incident={incident} />
        </div>
      </section>

      <section className="memory-section">
        <div className="section-title">
          <span className="label">Experience Memory</span>
          <h2>The cluster learns from incidents</h2>
        </div>
        <div className="memory-grid">
          {memoryEvents.map((event) => (
            <article className="memory-card" key={event.title}>
              <div>
                <MemoryStick size={20} />
                <strong>{event.title}</strong>
              </div>
              <span>{event.confidence} match</span>
              <p>{event.fix}</p>
            </article>
          ))}
        </div>
      </section>
    </main>
  );
}

function KeyCard({ provider, title, description, placeholder, value, saved, visible, onChange, onToggle, onSave, onRemove, href }) {
  const inputId = `${provider}-api-key`;
  return (
    <article className="key-card">
      <div className="key-card-top">
        <div className={`provider-mark ${provider}`}><KeyRound size={19} /></div>
        <span className={`key-status ${saved ? 'connected' : ''}`}><span />{saved ? 'Connected' : 'Not connected'}</span>
      </div>
      <div className="key-card-title">
        <div><h3>{title}</h3><p>{description}</p></div>
        <a href={href} target="_blank" rel="noreferrer" aria-label={`Open ${title} repository`}><ExternalLink size={16} /></a>
      </div>
      <label htmlFor={inputId}>API key</label>
      <div className="key-input-wrap">
        <input id={inputId} type={visible ? 'text' : 'password'} autoComplete="new-password" placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
        <button className="key-reveal" type="button" onClick={onToggle} aria-label={visible ? 'Hide API key' : 'Show API key'}>{visible ? <EyeOff size={17} /> : <Eye size={17} />}</button>
      </div>
      <div className="key-actions">
        <button className="key-save" type="button" onClick={onSave} disabled={!value.trim()}>{saved ? <><Check size={16} /> Saved</> : 'Save key'}</button>
        {saved && <button className="key-remove" type="button" onClick={onRemove}><Trash2 size={15} /> Remove</button>}
      </div>
    </article>
  );
}

function deriveIntent(value) {
  const lower = value.toLowerCase();
  return {
    workload: lower.includes('fastapi') ? 'FastAPI service' : lower.includes('ml') ? 'ML inference API' : 'Payment API',
    regions: lower.includes('asia') ? 'us-east, asia' : lower.includes('globally') ? 'global active-active' : 'primary region with failover',
    slo: lower.includes('low latency') ? '<50ms p95 latency' : '99.9% availability',
    optimization: lower.includes('gpu') ? 'GPU pool cost optimization' : lower.includes('cost') ? 'lowest safe compute cost' : 'CPU and memory efficiency'
  };
}

function RiskBadge({ risk }) {
  return <span className={`risk risk-${risk}`}>{risk}</span>;
}

function PolicyItem({ icon: Icon, title, value }) {
  return (
    <div className="policy-item">
      <Icon size={20} />
      <div>
        <strong>{title}</strong>
        <span>{value}</span>
      </div>
    </div>
  );
}

function IncidentState({ incident }) {
  const content = {
    normal: {
      icon: Check,
      title: 'Cluster healthy',
      body: 'SLOs are within bounds. Agents continue observing deployment health, cost, and policy drift.'
    },
    oom: {
      icon: MemoryStick,
      title: 'OOMKilled detected',
      body: 'Healing Agent found memory pressure. Suggested action: raise memory limit to 1536Mi and restart rollout after approval.'
    },
    spike: {
      icon: Zap,
      title: 'CPU above 85%',
      body: 'Optimizer recommends increasing replicas from 5 to 12 and enabling a burst node pool for 30 minutes.'
    }
  }[incident];
  const Icon = content.icon;

  return (
    <div className={`incident-state ${incident}`}>
      <Icon size={24} />
      <div>
        <strong>{content.title}</strong>
        <p>{content.body}</p>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
