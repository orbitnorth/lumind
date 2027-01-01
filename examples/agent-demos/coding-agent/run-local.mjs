import { runCodingAgent } from "./src/agent.mjs";
const result = await runCodingAgent({ memoryMode: "local", dbPath: "./data/memory.db", projectId: "demo-api" });
console.log("\n=== SUMMARY (local) ===");
console.log(JSON.stringify({ mode: result.mode, turns: result.turns.length, health: result.health, recalled: result.recalled }, null, 2));
