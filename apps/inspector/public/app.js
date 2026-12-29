// Lumind inspector UI. Vanilla JS, no build step, hash-routed pages.
// Every page fetches only its own data from the JSON API; nothing is mocked.

import { dispatchRoute } from "./router.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const AGENT_STORAGE_KEY = "lumind.agent";
const state = {
  agent: localStorage.getItem(AGENT_STORAGE_KEY) || "support",
  memoryScope: null,
  agentsPayload: null,
};

// ------------------------------------------------------------------ helpers

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { "content-type": "application/json" }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
  return data;
}

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const fmtTime = (iso) =>
  iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";

const scopeChips = (scope) =>
  Object.entries(scope ?? {})
    .map(([k, v]) => `<span class="chip">${esc(k)}=${esc(v)}</span>`)
    .join("");

const shortPayload = (payload) => {
  const text = JSON.stringify(payload ?? {});
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
};

function parseScopeInput(text) {
  const scope = {};
  for (const pair of text.split(",")) {
    const idx = pair.indexOf("=");
    if (idx < 0) continue;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (key && value) scope[key] = value;
  }
  return scope;
}

// -------------------------------------------------------------------- shell

function fillAgentSwitcher(agents) {
  const select = $("#agent-switcher");
  if (!select || !agents?.length) return;
  const names = agents.map((a) => a.name);
  if (!names.includes(state.agent)) state.agent = names[0];
  select.innerHTML = agents.map((a) => `<option value="${esc(a.name)}">${esc(a.title)}</option>`).join("");
  select.value = state.agent;
}

function setAgent(name, opts = {}) {
  const known = state.agentsPayload?.agents?.map((a) => a.name) ?? [];
  const next = known.length > 0 && !known.includes(name) ? known[0] : name;
  if (!next) return;
  state.agent = next;
  state.memoryScope = null;
  localStorage.setItem(AGENT_STORAGE_KEY, next);
  const select = $("#agent-switcher");
  if (select) select.value = next;
  if (opts.rerender !== false) void renderRoute();
}

function pageHead(title, subtitle = "", crumb = "", actions = "") {
  return `<header class="page-head">
    ${crumb ? `<div class="crumb">${esc(crumb)}</div>` : ""}
    <div class="page-head-row">
      <div>
        <h1>${esc(title)}</h1>
        ${subtitle ? `<p>${esc(subtitle)}</p>` : ""}
      </div>
      ${actions ? `<div class="page-actions">${actions}</div>` : ""}
    </div>
  </header>`;
}

function loadingBlock(label = "Loading…") {
  return `<div class="loading-block" role="status"><span class="spinner" aria-hidden="true"></span>${esc(label)}</div>`;
}

function emptyBlock(message) {
  return `<div class="empty-state">${esc(message)}</div>`;
}

function errorBlock(message) {
  return `<div class="empty-state error-state">${esc(message)}</div>`;
}

function statCard(label, value, hint, href) {
  return `<a class="stat-card" href="${esc(href)}">
    <span class="stat-label">${esc(label)}</span>
    <span class="stat-value">${esc(value)}</span>
    <span class="stat-hint">${esc(hint)}</span>
  </a>`;
}

// ------------------------------------------------------------------ router

const PAGE_RENDERERS = {
  overview: () => renderOverview(),
  agents: () => renderAgents(),
  run: ([agent]) => renderRun(agent),
  memories: () => renderMemoriesPage(),
  pack: () => renderPackPage(),
  manifests: () => renderManifestsPage(),
  ledger: () => renderLedgerPage(),
  health: () => renderHealthPage(),
};

let renderToken = 0;

async function renderRoute() {
  const { route, params, render } = dispatchRoute(location.hash, PAGE_RENDERERS);
  const token = ++renderToken;

  document.body.classList.toggle("run-mode", route.id === "run");
  $$("#main-nav a").forEach((a) => a.classList.toggle("is-active", a.dataset.nav === route.nav));

  const app = $("#app");
  app.innerHTML = loadingBlock(route.id === "run" ? "Preparing run…" : "Loading…");
  try {
    const view = await render(params);
    if (token !== renderToken) return;
    app.innerHTML = view.html;
    view.mount?.();
  } catch (err) {
    if (token !== renderToken) return;
    app.innerHTML = `${pageHead("Something went wrong")}${errorBlock(err.message)}`;
  }
  window.scrollTo({ top: 0 });
}

// ------------------------------------------------------------------ overview

async function renderOverview() {
  const [agents, reviews, ledger] = await Promise.all([
    api("/api/agents"),
    api("/api/reviews?status=open&limit=6"),
    api("/api/ledger?limit=8"),
  ]);
  state.agentsPayload = agents;
  fillAgentSwitcher(agents.agents);
  const recent = [...ledger.events].reverse();

  return {
    html: `${pageHead("Overview", "What is in the ledger right now.", "Lumind / Overview")}
    <div class="stat-grid">
      ${statCard("Memories", agents.totals.memories, `${agents.scopes.length} scope${agents.scopes.length === 1 ? "" : "s"}`, "#/memories")}
      ${statCard("Open reviews", agents.totals.openReviews, "needs a human decision", "#/memories")}
      ${statCard("Agents", agents.totals.agents, "support · coding · research", "#/agents")}
    </div>
    <div class="overview-grid">
      <section class="panel">
        <div class="panel-head"><h2>Scopes</h2><p>Counts per stored scope.</p></div>
        <div class="scope-list">${agents.scopes.map(scopeRow).join("") || emptyBlock("No memories yet.")}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Open review items</h2><p>Heuristic flags; nothing is auto-applied.</p></div>
        <div class="review-list">${reviews.reviews.map(reviewRow).join("") || emptyBlock("No open reviews.")}</div>
      </section>
      <section class="panel panel-wide">
        <div class="panel-head"><h2>Recent ledger</h2><p>Append-only, newest first. <a href="#/ledger">Open the ledger →</a></p></div>
        <div class="ledger-mini">${
          recent
            .map(
              (e) => `<div class="ledger-mini-row">
                <span class="mono muted">#${e.id}</span>
                <span class="ledger-event">${esc(e.event)}</span>
                <span class="mono">${esc(e.entityId)}</span>
                <span class="muted">${fmtTime(e.at)}</span>
              </div>`,
            )
            .join("") || emptyBlock("No events yet.")
        }</div>
      </section>
    </div>`,
    mount: () => {
      $$("[data-open-memory]").forEach((btn) => btn.addEventListener("click", () => void openMemory(btn.dataset.openMemory)));
    },
  };
}

function scopeRow(s) {
  const agent = s.agent
    ? `<span class="agent-badge">${esc(s.agent)}</span>`
    : `<span class="agent-badge none">unassigned</span>`;
  return `<div class="scope-row">
    <div class="scope-row-main">
      ${agent}${scopeChips(s.scope)}
      <span class="mini muted">${s.counts.total} memories · ${s.counts.flagged} flagged · ${s.openReviews} reviews</span>
    </div>
    <div class="scope-row-side">
      <span class="mini muted">${s.lastActivityAt ? fmtTime(s.lastActivityAt) : "–"}</span>
      <a class="mini-link" href="#/memories" data-scope="scope:${esc(s.scopeKey)}">View →</a>
    </div>
  </div>`;
}

function reviewRow(r) {
  return `<div class="review-item">
    <span class="validity flagged">${esc(r.kind)}</span>
    <div class="review-main">
      <div>${esc(r.reason)}</div>
      <div class="mini muted mono">${esc(r.memoryId)}${r.relatedId ? ` ↔ ${esc(r.relatedId)}` : ""}</div>
    </div>
    <span class="mini muted">${fmtTime(r.createdAt)}</span>
    <button class="btn" data-open-memory="${esc(r.memoryId)}">Inspect →</button>
  </div>`;
}

// -------------------------------------------------------------------- agents

async function renderAgents() {
  const payload = await api("/api/agents");
  state.agentsPayload = payload;
  fillAgentSwitcher(payload.agents);
  const agent = payload.agents.find((a) => a.name === state.agent) ?? payload.agents[0];
  const scopeText = Object.entries(agent.scope)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  const memories = await api(`/api/memories?scope=${encodeURIComponent(scopeText)}`);

  return {
    html: `${pageHead("Agents", "One agent at a time.", "Lumind / Agents")}
    <div class="agent-tabs" role="tablist">
      ${payload.agents
        .map(
          (a) => `<button class="agent-tab ${a.name === agent.name ? "is-active" : ""}" data-agent="${esc(a.name)}" role="tab" aria-selected="${a.name === agent.name}">
            ${esc(a.title)} <span class="tab-count">${a.counts.total}</span>
          </button>`,
        )
        .join("")}
    </div>
    <section class="panel agent-card">
      <div class="agent-card-head">
        <div>
          <h2>${esc(agent.title)}</h2>
          <p>${esc(agent.description)}</p>
          <div class="chips">
            ${scopeChips(agent.scope)}
            <span class="chip">${agent.counts.active} active</span>
            <span class="chip">${agent.counts.flagged} flagged</span>
            <span class="chip">${agent.openReviews} open reviews</span>
          </div>
        </div>
        <a class="btn primary" href="#/run/${esc(agent.name)}">Run scenario</a>
      </div>
      <h3>Memories in this scope (${memories.count})</h3>
      <div id="memory-list" class="memory-list page-list">${
        memories.memories.map(memoryRow).join("") || emptyBlock("No memories for this agent yet. Run the scenario to create some.")
      }</div>
    </section>`,
    mount: () => {
      $$(".agent-tab").forEach((tab) => tab.addEventListener("click", () => setAgent(tab.dataset.agent)));
      bindMemoryList();
    },
  };
}

// ----------------------------------------------------------------------- run

async function renderRun(agentName) {
  const payload = await api("/api/agents");
  fillAgentSwitcher(payload.agents);
  const agent = payload.agents.find((a) => a.name === agentName);
  if (!agent) {
    const available = payload.agents
      .map((a) => `<a class="agent-tab" href="#/run/${esc(a.name)}">${esc(a.title)}</a>`)
      .join("");
    return {
      html: `${pageHead(
        "Run",
        agentName ? `Agent "${agentName}" was not found.` : "No agent was given.",
        "Lumind / Agents / Run",
      )}
      <a class="back-link" href="#/agents">← Agents</a>
      <section class="panel">
        <div class="panel-head"><h2>Available agents</h2><p>Pick one to run its scenario.</p></div>
        <div class="agent-tabs">${available || emptyBlock("No agents are configured.")}</div>
      </section>`,
    };
  }
  setAgent(agent.name, { rerender: false });

  return {
    html: `<div class="run-view">
      <a class="back-link" href="#/agents">← Agents</a>
      <div class="run-head">
        <div>
          <div class="crumb">Lumind / Agents / Run</div>
          <h1>${esc(agent.title)} scenario</h1>
          <p>${esc(agent.description)}</p>
        </div>
        <span class="run-status idle" id="run-status">Starting…</span>
      </div>
      <div class="log run-log" id="run-log"></div>
      <div class="run-actions"><button class="btn primary" id="run-again" disabled>Running…</button></div>
    </div>`,
    mount: () => {
      void executeRun(agent.name);
      $("#run-again").addEventListener("click", () => void executeRun(agent.name));
    },
  };
}

async function executeRun(agent) {
  const status = $("#run-status");
  const log = $("#run-log");
  const button = $("#run-again");
  if (!status || !log || !button) return;

  status.className = "run-status running";
  status.textContent = "Running";
  log.innerHTML = `<div class="log-line info"><strong>Running ${esc(agent)}…</strong><div>POST /api/scenarios/${esc(agent)}</div></div>`;
  button.disabled = true;
  button.textContent = "Running…";
  const started = performance.now();

  try {
    const result = await api(`/api/scenarios/${encodeURIComponent(agent)}`, { method: "POST", body: "{}" });
    if (!log.isConnected) return;
    const ms = Math.round(performance.now() - started);
    status.className = "run-status ok";
    status.textContent = `Done in ${ms} ms`;
    log.innerHTML = result.steps
      .map(
        (step, i) => `<div class="log-line ${esc(step.tone)}">
          <strong>${i + 1}. ${esc(step.title)}</strong>
          <div>${esc(step.detail).replace(/\n/g, "<br>")}</div>
        </div>`,
      )
      .join("");
    button.textContent = "Run again";
    button.disabled = false;
  } catch (err) {
    if (!log.isConnected) return;
    status.className = "run-status error";
    status.textContent = "Failed";
    log.innerHTML = `<div class="log-line warn"><strong>Scenario failed</strong><div>${esc(err.message)}</div></div>`;
    button.textContent = "Retry";
    button.disabled = false;
  }
}

// ------------------------------------------------------------------ memories

function scopeOptions(payload, selected) {
  const parts = [`<option value="all" ${selected === "all" ? "selected" : ""}>All scopes</option>`];
  for (const a of payload.agents) {
    parts.push(
      `<option value="agent:${esc(a.name)}" ${selected === `agent:${a.name}` ? "selected" : ""}>${esc(a.title)}</option>`,
    );
  }
  for (const s of payload.scopes) {
    if (s.agent) continue;
    parts.push(
      `<option value="scope:${esc(s.scopeKey)}" ${selected === `scope:${s.scopeKey}` ? "selected" : ""}>${esc(s.scopeKey)}</option>`,
    );
  }
  return parts.join("");
}

function scopeForFilter(value, payload) {
  if (!payload || !value) return null;
  if (value.startsWith("agent:")) return payload.agents.find((a) => a.name === value.slice(6))?.scope ?? null;
  if (value.startsWith("scope:")) return payload.scopes.find((s) => s.scopeKey === value.slice(6))?.scope ?? null;
  return null;
}

async function renderMemoriesPage() {
  const payload = await api("/api/agents");
  state.agentsPayload = payload;
  fillAgentSwitcher(payload.agents);
  const selected = state.memoryScope ?? `agent:${state.agent}`;

  return {
    html: `${pageHead("Memories", "Every stored memory, its scope and its validity state.", "Lumind / Memories")}
    <div class="tools-row">
      <input id="search" placeholder="Search text, scope or source…" aria-label="Search memories" />
      <select id="status-filter" aria-label="Status filter">
        <option value="all">all states</option>
        <option value="active">active</option>
        <option value="superseded">superseded</option>
        <option value="forgotten">forgotten</option>
      </select>
      <select id="scope-filter" aria-label="Scope filter">${scopeOptions(payload, selected)}</select>
      <button class="btn" id="toggle-compose" type="button">+ Store memory</button>
    </div>
    <form id="compose" class="compose" hidden>
      <input id="compose-content" placeholder="Remember something…" aria-label="Memory content" />
      <select id="compose-kind" aria-label="Memory kind">
        <option value="semantic">semantic</option>
        <option value="episodic">episodic</option>
        <option value="procedural">procedural</option>
        <option value="working">working</option>
      </select>
      <input id="compose-scope" placeholder="scope: userId=usr_42" aria-label="Scope" />
      <button class="btn primary" type="submit">Store</button>
    </form>
    <div id="memory-list" class="memory-list page-list"></div>`,
    mount: () => bindMemoriesPage(),
  };
}

function bindMemoriesPage() {
  $("#search").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadMemories(), 180);
  });
  $("#status-filter").addEventListener("change", () => void loadMemories());
  $("#scope-filter").addEventListener("change", () => {
    state.memoryScope = $("#scope-filter").value;
    void loadMemories();
  });
  $("#toggle-compose").addEventListener("click", () => {
    $("#compose").hidden = !$("#compose").hidden;
  });
  $("#compose").addEventListener("submit", async (event) => {
    event.preventDefault();
    const content = $("#compose-content").value.trim();
    if (!content) return;
    try {
      await api("/api/memories", {
        method: "POST",
        body: JSON.stringify({
          content,
          kind: $("#compose-kind").value,
          scope: parseScopeInput($("#compose-scope").value),
        }),
      });
      $("#compose-content").value = "";
      await loadMemories();
    } catch (err) {
      alert(err.message);
    }
  });
  bindMemoryList();
  void loadMemories();
}

let searchTimer;

async function loadMemories() {
  const list = $("#memory-list");
  if (!list) return;
  list.innerHTML = loadingBlock("Loading memories…");
  const params = new URLSearchParams();
  const q = $("#search").value.trim();
  const status = $("#status-filter").value;
  if (q) params.set("q", q);
  if (status && status !== "all") params.set("status", status);
  const scope = scopeForFilter($("#scope-filter").value, state.agentsPayload);
  if (scope) params.set("scope", Object.entries(scope).map(([k, v]) => `${k}=${v}`).join(","));
  try {
    const data = await api(`/api/memories?${params.toString()}`);
    list.innerHTML = data.memories.length
      ? data.memories.map(memoryRow).join("")
      : emptyBlock("No memories match this filter.");
  } catch (err) {
    list.innerHTML = errorBlock(err.message);
  }
}

function memoryRow(m) {
  return `<article class="memory-row" data-id="${esc(m.id)}" tabindex="0">
    <div class="memory-top">
      <span class="validity ${esc(m.validity)}">${esc(m.validity)}</span>
      <span class="kind">${esc(m.kind)}</span>
      ${m.openReviews ? `<span class="review-count">${m.openReviews} open review${m.openReviews === 1 ? "" : "s"}</span>` : ""}
      <span class="memory-id">${esc(m.id)}</span>
    </div>
    <p class="memory-content">${esc(m.content)}</p>
    <div class="memory-meta">
      ${scopeChips(m.scope)}
      <span>${esc(m.source?.kind ?? "no source")}${m.source?.uri ? ` · ${esc(m.source.uri)}` : ""}</span>
      <span>· ${fmtTime(m.createdAt)}</span>
      ${m.expiredAt ? `<span>· expires ${fmtTime(m.expiredAt)}</span>` : ""}
    </div>
  </article>`;
}

function bindMemoryList() {
  const list = $("#memory-list");
  if (!list) return;
  list.addEventListener("click", (event) => {
    const row = event.target.closest(".memory-row");
    if (row) void openMemory(row.dataset.id);
  });
  list.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const row = event.target.closest(".memory-row");
    if (row) void openMemory(row.dataset.id);
  });
}

// -------------------------------------------------------------------- drawer

async function openMemory(id) {
  try {
    const data = await api(`/api/memories/${encodeURIComponent(id)}`);
    renderDrawer(data);
    $("#drawer").hidden = false;
    $("#drawer-backdrop").hidden = false;
  } catch (err) {
    console.error(err);
  }
}

function closeDrawer() {
  $("#drawer").hidden = true;
  $("#drawer-backdrop").hidden = true;
}

function renderDrawer(d) {
  const m = d.memory;
  const versions = (d.versions ?? [])
    .map(
      (v) => `<div class="prov-item"><strong>v${v.version}</strong>
        <span class="mono">${esc(v.changedBy)} · ${fmtTime(v.createdAt)}</span>
        <div class="muted">${esc(v.reason)}</div></div>`,
    )
    .join("");
  const edges = (d.edges ?? [])
    .map(
      (e) => `<div class="prov-item"><span class="mono">${esc(e.relation)}</span> →
        <span class="mono">${esc(e.memoryId)}</span>
        <div class="muted">${esc(e.reason ?? "")} · ${fmtTime(e.createdAt)}</div></div>`,
    )
    .join("");
  const reviews = (d.reviews ?? [])
    .map(
      (r) => `<div class="prov-item"><strong>${esc(r.kind)}</strong>
        <span class="mono">${esc(r.status)}</span>
        <div class="muted">${esc(r.reason)}</div>
        ${
          r.status === "open"
            ? `<div class="review-resolve">
                 <select data-review-action="${esc(r.id)}" aria-label="Resolution for ${esc(r.id)}">
                   <option value="keep">keep both</option>
                   <option value="supersede">supersede</option>
                   <option value="forget">forget</option>
                   <option value="redact">redact PII</option>
                 </select>
                 <input data-review-reason="${esc(r.id)}" placeholder="Reason (required)" aria-label="Resolution reason" />
                 <button class="btn" data-resolve-review="${esc(r.id)}">Resolve</button>
               </div>`
            : ""
        }</div>`,
    )
    .join("");
  const retrievals = (d.retrievals ?? [])
    .slice(0, 6)
    .map(
      (r) => `<div class="prov-item"><span class="mono">${esc(r.eventId)}</span>
        <span class="muted">${r.included ? `included · ${esc(r.section ?? "")}` : "excluded"} · ${fmtTime(r.at)}</span>
        <div class="muted">${esc(r.reason ?? "")}</div></div>`,
    )
    .join("");

  $("#drawer").innerHTML = `
    <div class="drawer-head">
      <div><span class="validity ${esc(d.validity)}">${esc(d.validity)}</span>
        <span class="mono muted">${esc(m.id)}</span></div>
      <button class="icon-btn" id="drawer-close" aria-label="Close">✕</button>
    </div>
    <p class="drawer-content">${esc(m.content)}</p>
    <div class="drawer-chips">
      ${scopeChips(m.scope)}
      <span class="chip">${esc(m.kind)}</span>
      <span class="chip">${esc(m.status)}</span>
    </div>
    <dl class="facts">
      <div><dt>source</dt><dd>${esc(m.source ? `${m.source.kind}${m.source.uri ? ` · ${m.source.uri}` : ""}` : "none")}</dd></div>
      <div><dt>created</dt><dd>${fmtTime(m.createdAt)}</dd></div>
      <div><dt>valid</dt><dd>${fmtTime(m.validAt)} → ${m.invalidAt ? fmtTime(m.invalidAt) : "open"}</dd></div>
      <div><dt>expires</dt><dd>${m.expiredAt ? fmtTime(m.expiredAt) : "never"}</dd></div>
      <div><dt>quality</dt><dd>${Math.round(m.scores.quality * 100)}%</dd></div>
      <div><dt>retrievals</dt><dd>${d.retrievalCount}</dd></div>
      <div><dt>uses</dt><dd>${m.useCount}</dd></div>
      <div><dt>importance</dt><dd>${m.importance.toFixed(2)}</dd></div>
    </dl>
    <h3>Why it was written</h3>
    <div class="prov-list">${versions || `<div class="mini muted">no versions</div>`}</div>
    <h3>Contradiction history</h3>
    <div class="prov-list">${edges || `<div class="mini muted">no edges</div>`}${reviews}</div>
    <h3>Recent retrievals</h3>
    <div class="prov-list">${retrievals || `<div class="mini muted">never retrieved</div>`}</div>
    <div class="forget-box">
      <h3>Forget</h3>
      <div class="forget-row">
        <input id="forget-reason" value="user request" aria-label="Forget reason" />
        <select id="forget-mode" aria-label="Forget mode">
          <option value="soft">soft</option>
          <option value="hard">hard</option>
        </select>
        <button class="btn danger" id="forget-btn">Forget</button>
      </div>
    </div>`;

  $$("[data-resolve-review]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.resolveReview;
      const action = $(`[data-review-action="${CSS.escape(id)}"]`)?.value ?? "keep";
      const reason = $(`[data-review-reason="${CSS.escape(id)}"]`)?.value.trim() ?? "";
      if (!reason) {
        alert("A reason is required to resolve a review.");
        return;
      }
      btn.disabled = true;
      try {
        await api(`/api/reviews/${encodeURIComponent(id)}/resolve`, {
          method: "POST",
          body: JSON.stringify({ action, reason }),
        });
        closeDrawer();
        await renderRoute();
      } catch (err) {
        btn.disabled = false;
        alert(err.message);
      }
    });
  });

  $("#drawer-close").addEventListener("click", closeDrawer);
  $("#forget-btn").addEventListener("click", async () => {
    const reason = $("#forget-reason").value.trim() || "user request";
    const mode = $("#forget-mode").value;
    try {
      await api(`/api/memories/${encodeURIComponent(m.id)}/forget`, {
        method: "POST",
        body: JSON.stringify({ reason, mode }),
      });
      closeDrawer();
      await renderRoute();
    } catch (err) {
      alert(err.message);
    }
  });
}

// ---------------------------------------------------------------------- pack

async function renderPackPage() {
  const payload = await api("/api/agents");
  state.agentsPayload = payload;
  fillAgentSwitcher(payload.agents);

  return {
    html: `${pageHead("Pack", "Compile a token-budgeted context and read the manifest.", "Lumind / Pack")}
    <section class="panel pack-form-panel">
      <div class="pack-form">
        <label class="field"><span>Query</span>
          <input id="pack-query" value="How should Acme be invoiced?" /></label>
        <label class="field"><span>Budget</span>
          <select id="pack-budget">
            <option value="500">500 tokens</option>
            <option value="1000" selected>1000 tokens</option>
            <option value="2000">2000 tokens</option>
          </select></label>
        <label class="field"><span>Scope</span>
          <select id="pack-scope">
            <option value="all">All scopes</option>
            ${payload.agents.map((a) => `<option value="agent:${esc(a.name)}" ${a.name === state.agent ? "selected" : ""}>${esc(a.title)}</option>`).join("")}
          </select></label>
        <button id="pack-run" class="btn primary">Run pack</button>
      </div>
      <p class="hint">Quota sections first, then relevance fill. Contradictions are suppressed (newer source wins) and placement puts the strongest items at both ends.</p>
    </section>
    <div class="pack-grid">
      <section class="panel">
        <div class="panel-head"><h2>Compiled context</h2></div>
        <pre id="pack-context" class="pack-context">Run a pack to see the compiled context.</pre>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Manifest</h2></div>
        <div id="pack-manifest" class="pack-manifest"><div class="empty-state">No pack yet.</div></div>
      </section>
    </div>`,
    mount: () => {
      $("#pack-run").addEventListener("click", () => void runPack());
      $("#pack-query").addEventListener("keydown", (event) => {
        if (event.key === "Enter") void runPack();
      });
    },
  };
}

async function runPack() {
  const query = $("#pack-query").value.trim();
  if (!query) return;
  const scope = scopeForFilter($("#pack-scope").value, state.agentsPayload);
  const button = $("#pack-run");
  button.disabled = true;
  try {
    const pack = await api("/api/pack", {
      method: "POST",
      body: JSON.stringify({ query, budgetTokens: Number($("#pack-budget").value), scope }),
    });
    renderPack(pack);
  } catch (err) {
    $("#pack-context").textContent = `error: ${err.message}`;
  } finally {
    button.disabled = false;
  }
}

function renderPack(pack) {
  $("#pack-context").textContent = pack.context || "(empty context)";
  const m = pack.manifest;
  const included = m.items
    .map(
      (i) => `<li><code>${esc(i.memoryId)}</code>
        <span class="mini muted">${esc(i.section)} · pos ${i.position} · ${i.tokens} tok</span>
        <div class="mini muted">${esc(i.reason)}</div></li>`,
    )
    .join("");
  const excluded = m.excluded.length
    ? m.excluded
        .map(
          (e) => `<li><code>${esc(e.memoryId)}</code>
            <span class="reason ${esc(e.reason)}">${esc(e.reason)}</span>
            <div class="mini muted">${esc(e.detail)}</div></li>`,
        )
        .join("")
    : `<li class="mini muted">none</li>`;

  $("#pack-manifest").innerHTML = `
    <div class="pack-summary">
      <span class="pill">${m.used}/${m.budget} tokens</span>
      <span class="pill">${esc(m.retrieval.method)}</span>
      <span class="pill">$${m.cost.totalUsd.toFixed(5)}</span>
    </div>
    <div class="manifest-sections">
      ${m.sections.map((s) => `<span class="pill">${esc(s.name)} ${s.used}/${s.budget}</span>`).join("")}
    </div>
    <p class="mini muted">
      tokens: ${m.tokenizer.exact ? "exact" : "estimate"} (${esc(m.tokenizer.id)}) ·
      embedding: ${esc(m.embedding.provider)} (${esc(m.embedding.modelId)}, ${m.embedding.dimensions}d)
    </p>
    <h4>Included (${m.items.length})</h4>
    <ul class="manifest-list">${included || `<li class="mini muted">none</li>`}</ul>
    <h4>Excluded (${m.excluded.length})</h4>
    <ul class="manifest-list excluded">${excluded}</ul>
    <p class="mini muted">
      cost: input $${m.cost.inputUsd.toFixed(6)} + cached $${m.cost.cachedInputUsd.toFixed(6)} +
      output $${m.cost.outputUsd.toFixed(6)} · cache prefix ${m.cache.prefixHitTokens} tok
    </p>`;
}

// ------------------------------------------------------------------ manifests

async function renderManifestsPage() {
  const data = await api("/api/manifests?limit=50");
  const rows = data.manifests || [];
  return {
    html: `${pageHead("Manifests", "Pack receipts: what went in, what stayed out, and why.", "Lumind / Manifests")}
    <div class="overview-grid">
      <section class="panel panel-wide">
        <div class="panel-head"><h2>Stored manifests</h2><p>Every <code>pack()</code> stores a receipt. Click one to inspect.</p></div>
        <div class="ledger-list">${rows.map((m) => `
          <button class="ledger-mini-row manifest-row" data-manifest="${esc(m.requestId)}" type="button">
            <span class="mono muted">${esc(m.requestId)}</span>
            <span>${esc(m.query)}</span>
            <span class="mono muted">${m.used}/${m.budget} tok</span>
            <span class="mono muted">$${Number(m.costUsd || 0).toFixed(6)}</span>
          </button>`).join("") || emptyBlock("No manifests yet. Run a pack first.")}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Diff two manifests</h2><p>Compare what changed between two packs.</p></div>
        <div class="form-grid">
          <label><span class="field-label">Manifest A</span><input id="diff-a" class="field" placeholder="req_..." /></label>
          <label><span class="field-label">Manifest B</span><input id="diff-b" class="field" placeholder="req_..." /></label>
        </div>
        <div class="run-bar"><button class="btn primary" id="diff-run" type="button">Diff manifests</button></div>
        <div id="diff-result" class="detail-empty">Pick two request ids to compare.</div>
      </section>
      <section class="panel panel-wide">
        <div class="panel-head"><h2>Manifest detail</h2><p>Included/excluded items with reasons.</p></div>
        <div id="manifest-detail" class="detail-empty">Select a manifest from the list.</div>
      </section>
    </div>`,
    mount() {
      $$(".manifest-row").forEach((btn) => btn.addEventListener("click", () => loadManifestDetail(btn.dataset.manifest)));
      $("#diff-run")?.addEventListener("click", runManifestDiff);
    },
  };
}

async function loadManifestDetail(requestId) {
  const el = $("#manifest-detail");
  if (!el || !requestId) return;
  el.innerHTML = loadingBlock("Loading manifest…");
  try {
    const data = await api(`/api/manifests/${encodeURIComponent(requestId)}`);
    const m = data.manifest;
    const items = (m.items || []).map((i) => `<tr><td class="mono">${esc(i.memoryId)}</td><td>${esc(i.section)}</td><td>${i.score}</td><td>${i.tokens}</td><td>${esc(i.reason)}</td></tr>`).join("");
    const excluded = (m.excluded || []).map((e) => `<tr><td class="mono">${esc(e.memoryId)}</td><td>${esc(e.reason)}</td><td>${esc(e.detail)}</td></tr>`).join("");
    el.innerHTML = `
      <div class="detail-block"><h3>${esc(m.requestId)}</h3>
        <p class="muted">query: ${esc(m.query)} · used ${m.used}/${m.budget} · cost $${Number(m.cost?.totalUsd || 0).toFixed(6)}</p></div>
      <div class="detail-block"><h4>Included (${(m.items||[]).length})</h4>
        <div class="table-wrap"><table class="mem-table"><thead><tr><th>Memory</th><th>Section</th><th>Score</th><th>Tokens</th><th>Reason</th></tr></thead><tbody>${items || '<tr><td colspan="5" class="muted">None</td></tr>'}</tbody></table></div></div>
      <div class="detail-block"><h4>Excluded (${(m.excluded||[]).length})</h4>
        <div class="table-wrap"><table class="mem-table"><thead><tr><th>Memory</th><th>Reason</th><th>Detail</th></tr></thead><tbody>${excluded || '<tr><td colspan="3" class="muted">None</td></tr>'}</tbody></table></div></div>`;
    const a = $("#diff-a"); const b = $("#diff-b");
    if (a && !a.value) a.value = requestId;
    if (b) b.value = requestId;
  } catch (err) {
    el.innerHTML = errorBlock(err.message);
  }
}

async function runManifestDiff() {
  const a = $("#diff-a")?.value?.trim();
  const b = $("#diff-b")?.value?.trim();
  const el = $("#diff-result");
  if (!a || !b) { el.innerHTML = errorBlock("Provide both manifest request ids."); return; }
  el.innerHTML = loadingBlock("Diffing manifests…");
  try {
    const data = await api("/api/manifests/diff", { method: "POST", body: { a, b } });
    const d = data.diff;
    el.innerHTML = `
      <div class="detail-block"><p><strong>Used tokens:</strong> ${d.delta.usedTokens >= 0 ? "+" : ""}${d.delta.usedTokens} · <strong>Cost:</strong> ${d.delta.costUsd >= 0 ? "+" : ""}${Number(d.delta.costUsd).toFixed(6)} USD · <strong>Included:</strong> ${d.delta.included >= 0 ? "+" : ""}${d.delta.included}</p></div>
      <div class="detail-block"><h4>Added (${d.added.length})</h4><p class="mono muted">${esc(d.added.map((i)=>i.memoryId).join(", ") || "none")}</p></div>
      <div class="detail-block"><h4>Removed (${d.removed.length})</h4><p class="mono muted">${esc(d.removed.map((i)=>i.memoryId).join(", ") || "none")}</p></div>
      <div class="detail-block"><h4>Kept (${d.kept.length})</h4><p class="mono muted">${esc(d.kept.join(", ") || "none")}</p></div>`;
  } catch (err) {
    el.innerHTML = errorBlock(err.message);
  }
}

// -------------------------------------------------------------------- ledger

async function renderLedgerPage() {
  const data = await api("/api/ledger?limit=300");
  const events = [...data.events].reverse();
  return {
    html: `${pageHead("Ledger", "Append-only events, newest first.", "Lumind / Ledger", `<button class="btn" id="ledger-refresh">Refresh</button>`)}
    <section class="panel ledger-panel">${events.length ? events.map(ledgerRow).join("") : emptyBlock("No events yet.")}</section>`,
    mount: () => {
      $("#ledger-refresh").addEventListener("click", () => void renderRoute());
    },
  };
}

function ledgerRow(e) {
  return `<div class="ledger-row">
    <div class="ledger-top">
      <span class="ledger-id">#${e.id}</span>
      <span class="ledger-event">${esc(e.event)}</span>
      <span class="ledger-at">${fmtTime(e.at)}</span>
    </div>
    <div class="ledger-entity">${esc(e.entityId)}</div>
    <div class="ledger-payload">${esc(shortPayload(e.payload))}</div>
  </div>`;
}

// -------------------------------------------------------------------- health

async function renderHealthPage() {
  const data = await api("/api/health");
  const h = data.health;
  const byStatus = Object.entries(h.byStatus ?? {})
    .map(([status, count]) => `<div><dt>${esc(status)}</dt><dd>${esc(count)}</dd></div>`)
    .join("");
  return {
    html: `${pageHead("Health", "Ledger health: counts, open reviews, and the mean-quality score.", "Lumind / Health", `<button class="btn" id="health-refresh">Refresh</button>`)}
    <div class="stat-grid">
      ${statCard("Memories", h.total, "all statuses", "#/memories")}
      ${statCard("Quality score", `${Math.round(h.score * 100)}%`, "mean quality across memories", "#/health")}
      ${statCard("Open reviews", h.duplicates + h.contradictions, `${h.duplicates} duplicates · ${h.contradictions} contradictions`, "#/overview")}
    </div>
    <div class="overview-grid">
      <section class="panel">
        <div class="panel-head"><h2>By status</h2><p>Sensitive (PII-flagged): ${esc(h.pii)}</p></div>
        <dl class="facts">${byStatus || `<div><dt>none</dt><dd>0</dd></div>`}</dl>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Runtime</h2><p>Current embedder and tokenizer.</p></div>
        <dl class="facts">
          <div><dt>embedder</dt><dd>${esc(data.embedding.provider)}:${esc(data.embedding.modelId)} (${esc(data.embedding.dimensions)}d)${data.embedding.fallback ? ' <span class="pill pill-warn">fallback</span>' : ""}</dd></div>
          <div><dt>tokenizer</dt><dd>${esc(data.tokenizer.id)} (${data.tokenizer.exact ? "exact" : "estimate"})</dd></div>
          <div><dt>scope</dt><dd>${data.scope ? esc(JSON.stringify(data.scope)) : "all"}</dd></div>
        </dl>
        ${(h.warnings && h.warnings.length) ? `<div class="notice warn" style="margin-top:10px">${esc(h.warnings.join(" "))}</div>` : ""}
      </section>
    </div>`,
    mount: () => {
      $("#health-refresh").addEventListener("click", () => void renderRoute());
    },
  };
}

// -------------------------------------------------------------------- wiring

$("#agent-switcher").addEventListener("change", (event) => setAgent(event.target.value));
window.addEventListener("hashchange", () => void renderRoute());
$("#drawer-backdrop").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeDrawer();
});
// Clicking a scope on the overview preselects it on the memories page.
document.addEventListener("click", (event) => {
  const link = event.target.closest("[data-scope]");
  if (link) state.memoryScope = link.dataset.scope;
});

async function boot() {
  try {
    const payload = await api("/api/agents");
    state.agentsPayload = payload;
    // Clamp stale localStorage to an agent that actually exists.
    const stored = localStorage.getItem(AGENT_STORAGE_KEY);
    const names = payload.agents.map((a) => a.name);
    state.agent = names.includes(stored) ? stored : (names[0] ?? "support");
    localStorage.setItem(AGENT_STORAGE_KEY, state.agent);
    fillAgentSwitcher(payload.agents);
  } catch {
    $("#agent-switcher").innerHTML = `<option>unavailable</option>`;
  }
  if (!location.hash) history.replaceState(null, "", "#/overview");
  await renderRoute();
}

await boot();
