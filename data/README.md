# Runtime data

- `models/` - local ONNX model cache for the embedding provider (gitignored).
  Fetch it once with `pnpm model:fetch`; after that the SDK, MCP server,
  examples and inspector run fully offline. Override the location with
  `LUMIND_MODEL_CACHE`.
