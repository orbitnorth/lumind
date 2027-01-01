# Support Agent (Lumind demo)

A small support agent with real tools:
- `lookup_order(orderId)`
- `get_refund_policy()`
- `create_ticket({orderId, reason, priority})`

## Memory
- Local: `node run-local.mjs` (SQLite at `./data/memory.db`)
- Hosted: `node run-hosted.mjs` (uses `LUMIND_URL` + `LUMIND_API_KEY`, defaults to `https://lumind.si`)

## Flow
1. User asks about an order/refund.
2. Agent recalls/pack Lumind memory for the customer scope.
3. Agent calls tools and replies.
4. Agent stores durable memory (preference / resolution fact).
5. Final turn confirms memory recall.
