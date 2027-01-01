import { runIncidentOpsDemo } from "./src/agent.mjs";

const url = process.env.LUMIND_URL;
const apiKey = process.env.LUMIND_API_KEY;
if (!url || !apiKey) {
  console.error("Set LUMIND_URL and LUMIND_API_KEY before running hosted mode.");
  process.exit(1);
}

runIncidentOpsDemo({
  mode: "hosted",
  url,
  apiKey,
  agentId: "incident-ops-agent",
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
