import { runSupportAgent } from "./src/agent.mjs";
const result = await runSupportAgent({
  memoryMode: "local",
  dbPath: "./data/memory.db",
  customerId: "cust_acme",
});
console.log("\n=== SUMMARY (local) ===");
console.log(JSON.stringify({ mode: result.mode, turns: result.turns.length, health: result.health, recalled: result.recalled }, null, 2));
