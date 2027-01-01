export async function chat(messages, { model = "openai", json = false } = {}) {
  const res = await fetch("https://text.pollinations.ai/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, jsonMode: json }),
  });
  if (!res.ok) throw new Error(`LLM error ${res.status}: ${await res.text().catch(()=>"")}`);
  const text = await res.text();
  return text.trim();
}

export async function chatJSON(messages, opts = {}) {
  const text = await chat([
    { role: "system", content: "Return ONLY valid JSON. No markdown, no explanation." },
    ...messages,
  ], { ...opts, json: false });
  const m = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!m) throw new Error("LLM did not return JSON: " + text.slice(0, 200));
  return JSON.parse(m[0]);
}
