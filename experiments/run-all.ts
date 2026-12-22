// Run every experiment in order. Each writes its own JSON under results/.
// Run: node experiments/run-all.ts
await import("./e1-retention.ts");
await import("./e2-retrieval.ts");
await import("./e3-dedupe.ts");
await import("./e4-contradiction.ts");
await import("./e5-context-packing.ts");
await import("./e6-cost-breakeven.ts");
console.log("\nAll experiments finished. Results are in saas/lumind/results/.");
