import fs from "fs";
import { runSupportAgent } from "./src/agent.mjs";
const apiKey = process.env.LUMIND_API_KEY || fs.readFileSync("../.demo-key", "utf8").trim();
const result = await runSupportAgent({
  memoryMode: "hosted",
  url: process.env.LUMIND_URL || "https://lumind.si",
  apiKey,
  customerId: "cust_acme",
});
console.log("\n=== SUMMARY (hosted) ===");
console.log(JSON.stringify({ mode: result.mode, turns: result.turns.length, health: result.health, recalled: result.recalled }, null, 2));
