import { runIncidentOpsDemo } from "./src/agent.mjs";

runIncidentOpsDemo({
  mode: "local",
  dbPath: "./data/memory.db",
  agentId: "incident-ops-agent",
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
