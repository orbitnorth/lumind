// Emit the package entry at dist/index.js (and its types) so the published
// entry point is a stable path regardless of the internal build layout.
import { writeFileSync } from "node:fs";

const reexport = 'export * from "./sdk/src/index.js";\n';
writeFileSync(new URL("../dist/index.js", import.meta.url), reexport);
writeFileSync(new URL("../dist/index.d.ts", import.meta.url), reexport);
