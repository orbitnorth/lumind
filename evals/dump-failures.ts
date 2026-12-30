import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const reportIdx = args.indexOf("--report");
const report = reportIdx >= 0 ? args[reportIdx + 1] : args[0];
if (!report) {
  console.error("usage: node evals/dump-failures.ts --report <answers/lumind dir>");
  process.exit(2);
}
const dir = path.resolve(report);
const files = fs.readdirSync(dir).filter(f => f.endsWith(".json"));
const rows = files.map(f => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
const failures = rows.filter(r => !r.correct);
const goldInContextWrong = failures.filter(r => r.goldInContext);
const retrievalMiss = failures.filter(r => !r.goldInContext);
console.log(JSON.stringify({
  total: rows.length,
  correct: rows.length - failures.length,
  failures: failures.length,
  goldInContextButWrong: goldInContextWrong.length,
  retrievalMiss: retrievalMiss.length,
}, null, 2));
for (const r of goldInContextWrong.slice(0, 20)) {
  console.log("--- GOLD-IN-CONTEXT BUT WRONG ---");
  console.log("id:", r.id);
  console.log("q:", r.question);
  console.log("gold:", r.gold);
  console.log("ans:", String(r.answer).slice(0, 200));
  console.log("tokens:", r.tokens);
}
for (const r of retrievalMiss.slice(0, 10)) {
  console.log("--- RETRIEVAL MISS ---");
  console.log("id:", r.id);
  console.log("q:", r.question);
  console.log("gold:", r.gold);
  console.log("ans:", String(r.answer).slice(0, 200));
}
