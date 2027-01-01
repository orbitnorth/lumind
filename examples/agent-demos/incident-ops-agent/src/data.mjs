export const SERVICES = {
  api: {
    name: "api",
    owner: "Nadia",
    slackChannel: "#inc-api",
    dependencies: ["postgres", "redis"],
    customers: ["Acme", "Northwind", "Contoso"],
  },
  billing: {
    name: "billing",
    owner: "Omar",
    slackChannel: "#inc-billing",
    dependencies: ["postgres", "stripe-webhook-worker"],
    customers: ["Acme", "Globex"],
  },
  dashboard: {
    name: "dashboard",
    owner: "Lina",
    slackChannel: "#inc-web",
    dependencies: ["api", "cdn"],
    customers: ["Acme", "Northwind", "Contoso", "Globex"],
  },
};

export const DEPLOYS = {
  api: [
    { id: "dep_api_221", service: "api", version: "2027.01.01-rc2", author: "nadia", at: "2027-01-01T09:10:00Z", summary: "Added request logging middleware" },
    { id: "dep_api_220", service: "api", version: "2027.01.01-rc1", author: "sam", at: "2027-01-01T08:00:00Z", summary: "Refactored auth middleware" },
  ],
  billing: [
    { id: "dep_bill_88", service: "billing", version: "2026.12.30", author: "omar", at: "2026-12-30T16:30:00Z", summary: "Invoice PDF template update" },
  ],
  dashboard: [
    { id: "dep_web_140", service: "dashboard", version: "2027.01-01", author: "lina", at: "2027-01-01T07:45:00Z", summary: "New usage chart" },
  ],
};

export const STATUS = {
  api: { service: "api", state: "degraded", errorRate: "8.4%", p95LatencyMs: 2400, symptom: "500 errors on POST /v1/events" },
  billing: { service: "billing", state: "healthy", errorRate: "0.1%", p95LatencyMs: 320, symptom: null },
  dashboard: { service: "dashboard", state: "healthy", errorRate: "0.2%", p95LatencyMs: 410, symptom: null },
};

export const RUNBOOKS = {
  "api|500 errors": {
    service: "api",
    symptom: "500 errors",
    steps: [
      "Check latest deploy and error spike window.",
      "Inspect logs for failing route and middleware.",
      "If deploy-related, roll back latest deploy.",
      "Post customer update after mitigation.",
    ],
    knownCause: "A bad middleware deploy can break POST /v1/events with 500 errors.",
  },
  "api|latency": {
    service: "api",
    symptom: "latency",
    steps: [
      "Check Postgres and Redis saturation.",
      "Check slow queries and connection pool exhaustion.",
      "Rate-limit noisy tenants if needed.",
    ],
    knownCause: "Connection pool exhaustion or Redis slowdown.",
  },
  "billing|webhook": {
    service: "billing",
    symptom: "webhook",
    steps: [
      "Check Stripe webhook worker queue depth.",
      "Replay failed webhook batch.",
      "Confirm invoice state transitions.",
    ],
    knownCause: "Webhook worker backlog.",
  },
};

const incidents = [];
let incidentSeq = 7000;

export function getServiceStatus(service) {
  const key = String(service || "").toLowerCase();
  return STATUS[key] ?? { error: `Unknown service: ${service}` };
}

export function getRecentDeploys(service) {
  const key = String(service || "").toLowerCase();
  return DEPLOYS[key] ?? [];
}

export function lookupRunbook(service, symptom) {
  const key = String(service || "").toLowerCase();
  const q = String(symptom || "").toLowerCase();
  const direct = Object.values(RUNBOOKS).find((r) => r.service === key && q.includes(r.symptom));
  if (direct) return direct;
  return Object.values(RUNBOOKS).filter((r) => r.service === key);
}

export function openIncident({ service, severity, summary }) {
  const key = String(service || "").toLowerCase();
  const svc = SERVICES[key];
  if (!svc) return { error: `Unknown service: ${service}` };
  const incident = {
    id: `INC-${++incidentSeq}`,
    service: key,
    severity: severity || "sev2",
    summary,
    status: "open",
    owner: svc.owner,
    channel: svc.slackChannel,
    openedAt: "2027-01-01T09:15:00Z",
  };
  incidents.push(incident);
  return incident;
}

export function postUpdate({ incidentId, message }) {
  const incident = incidents.find((i) => i.id === incidentId);
  if (!incident) return { error: `Unknown incident: ${incidentId}` };
  const update = { incidentId, message, at: "2027-01-01T09:20:00Z" };
  incident.lastUpdate = update;
  return { ok: true, update };
}

export function getCustomerImpact(service) {
  const key = String(service || "").toLowerCase();
  const svc = SERVICES[key];
  if (!svc) return { error: `Unknown service: ${service}` };
  const status = STATUS[key];
  return {
    service: key,
    impactedCustomers: status.state === "healthy" ? [] : svc.customers,
    severityHint: status.state === "degraded" ? "high" : "none",
    note: status.state === "degraded" ? "Customer-facing errors are active." : "No active customer impact.",
  };
}

export function listServices() {
  return Object.values(SERVICES).map(({ name, owner, slackChannel }) => ({ name, owner, slackChannel }));
}
