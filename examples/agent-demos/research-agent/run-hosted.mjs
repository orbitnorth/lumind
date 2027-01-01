import fs from "fs";
import { runResearchAgent } from "./src/agent.mjs";
const apiKey = process.env.LUMIND_API_KEY || fs.readFileSync("../.demo-key", "utf8").trim();
const result = await runResearchAgent({ memoryMode: "hosted", url: process.env.LUMIND_URL || "https://lumind.si", apiKey, workspace: "lumind-research" });
console.log("\n=== SUMMARY (hosted) ===");
console.log(JSON.stringify({ mode: result.mode, turns: result.turns.length, health: result.health, recalled: result.recalled }, null, 2));
