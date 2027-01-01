import { runResearchAgent } from "./src/agent.mjs";
const result = await runResearchAgent({ memoryMode: "local", dbPath: "./data/memory.db", workspace: "lumind-research" });
console.log("\n=== SUMMARY (local) ===");
console.log(JSON.stringify({ mode: result.mode, turns: result.turns.length, health: result.health, recalled: result.recalled }, null, 2));
