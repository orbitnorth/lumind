// @lumind/sdk - public surface.
export { createLumind, LumindClient } from "./lumind.ts";
export type {
  CreateLumindOptions,
  SqliteLumindOptions,
  PostgresLumindOptions,
  HostedLumindOptions,
  ExportOptions,
  ProjectionDrift,
  ReindexReport,
  VerifyProjectionReport,
} from "./lumind.ts";
export { createRemoteLumind, RemoteLumindClient } from "./remote.ts";
export type { RemoteLumindOptions } from "./remote.ts";
export * from "../../core/src/index.ts";
export * from "../../adapters/src/index.ts";
