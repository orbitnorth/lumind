// Hosted dashboard: talks to the same /v1 API the REST/MCP clients use.
// No build step; the API key never leaves this browser's localStorage.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function key() {
  return localStorage.getItem("lumind_hosted_key") || "";
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message || `HTTP ${res.status}`);
  return json;
}

async function refreshMemories() {
  const q = $("search").value.trim();
  const path = q ? `/v1/memories?q=${encodeURIComponent(q)}` : "/v1/memories";
  const data = await api(path);
  $("memories").innerHTML = (data.memories || []).map((m) => `
    <li>
      <div>${esc(m.content)}</div>
      <div class="meta">${esc(m.id)} · ${esc(m.kind)} · agent: ${esc(m.scope?.agentId || "—")} · ${esc(m.validity || m.status)}</div>
      <button data-forget="${esc(m.id)}">Forget</button>
    </li>`).join("") || "<li>No memories found.</li>";
  for (const btn of document.querySelectorAll("[data-forget]")) {
    btn.addEventListener("click", async () => {
      const reason = prompt("Reason for forgetting (required, recorded in the ledger):");
      if (!reason) return;
      try {
        await api(`/v1/memories/${btn.dataset.forget}`, { method: "DELETE", body: { reason } });
        await refreshMemories();
      } catch (e) { alert(e.message); }
    });
  }
}

async function refreshReviews() {
  const data = await api("/v1/reviews?status=open");
  $("reviews").innerHTML = (data.reviews || []).map((r) => `
    <li>
      <div>${esc(r.kind)} — ${esc(r.reason || "")}</div>
      <div class="meta">review ${esc(r.id)} · memory ${esc(r.memoryId)}${r.relatedId ? ` · related ${esc(r.relatedId)}` : ""}</div>
      ${["keep", "forget", "supersede", "redact"].map((a) => `<button data-review="${esc(r.id)}" data-action="${a}">${a}</button>`).join("")}
    </li>`).join("") || "<li>Review queue is empty.</li>";
  for (const btn of document.querySelectorAll("[data-review]")) {
    btn.addEventListener("click", async () => {
      const reason = prompt(`Reason to ${btn.dataset.action} (required):`);
      if (!reason) return;
      try {
        await api(`/v1/reviews/${btn.dataset.review}/resolve`, { method: "POST", body: { action: btn.dataset.action, reason } });
        await refreshReviews();
        await refreshMemories();
      } catch (e) { alert(e.message); }
    });
  }
}

async function refreshManifests() {
  const data = await api("/v1/manifests?limit=20");
  $("manifests").innerHTML = (data.manifests || []).map((m) => `
    <li><button data-manifest="${esc(m.requestId)}">${esc(m.requestId)}</button>
    <span class="meta">used ${esc(m.used)} / budget ${esc(m.budget)}</span></li>`).join("") || "<li>No manifests yet — run a pack first.</li>";
  for (const btn of document.querySelectorAll("[data-manifest]")) {
    btn.addEventListener("click", async () => {
      const data = await api(`/v1/manifests/${btn.dataset.manifest}`);
      $("manifestOut").textContent = JSON.stringify(data.manifest, null, 2);
    });
  }
}

async function refreshUsage() {
  const data = await api("/v1/usage");
  const lines = [
    `plan: ${data.plan} · period from ${data.periodStart}`,
    `writes: ${data.used.writes} / ${data.quotas.writes ?? "∞"}`,
    `packed tokens: ${data.used.packedTokens} / ${data.quotas.packedTokens ?? "∞"}`,
    ...(data.warnings || []).map((w) => `⚠ ${w}`),
  ];
  $("usageOut").textContent = lines.join("\n");
}

$("saveKey").addEventListener("click", async () => {
  localStorage.setItem("lumind_hosted_key", $("apiKey").value.trim());
  try {
    const health = await api("/v1/health");
    $("connState").textContent = `connected · project ${health.projectId} · plan ${health.plan}`;
    await Promise.all([refreshMemories(), refreshReviews(), refreshManifests(), refreshUsage()]);
  } catch (e) {
    $("connState").textContent = `connection failed: ${e.message}`;
  }
});
$("refresh").addEventListener("click", () => refreshMemories().catch((e) => alert(e.message)));
$("search").addEventListener("keydown", (e) => { if (e.key === "Enter") refreshMemories().catch((err) => alert(err.message)); });
$("refreshReviews").addEventListener("click", () => refreshReviews().catch((e) => alert(e.message)));
$("refreshManifests").addEventListener("click", () => refreshManifests().catch((e) => alert(e.message)));
$("refreshUsage").addEventListener("click", () => refreshUsage().catch((e) => alert(e.message)));
$("runPack").addEventListener("click", async () => {
  try {
    const packed = await api("/v1/pack", { method: "POST", body: { query: $("packQuery").value, budgetTokens: 1000 } });
    $("packOut").textContent = `${packed.context}\n\nmanifest ${packed.manifest.requestId} · tokens ${packed.tokens} · items ${packed.items.length}`;
    await refreshManifests();
    await refreshUsage();
  } catch (e) { alert(e.message); }
});

$("apiKey").value = key();
if (key()) $("saveKey").click();
