// Billing meter forwarding.
//
// Usage is recorded first in the store (append-only usage_events with
// idempotency keys); forwarding to the billing provider is a separate,
// retryable step keyed by the usage event id (`identifier`), so a retry can
// never double-bill. The default forwarder is a no-op (metering only);
// production wires Stripe Billing Meters via createStripeMeterForwarder
// once STRIPE_SECRET_KEY + meter ids exist. Metronome is the documented
// alternative if Stripe's packaging proves limiting — the interface is the
// same either way.

import type { UsageEvent } from "./store.ts";

export type MeterForwarder = {
  forward(event: UsageEvent, stripeCustomerId: string): Promise<void>;
};

export function createNoopMeterForwarder(): MeterForwarder {
  return { async forward() { /* metering only */ } };
}

export type StripeMeterNames = { writes: string; packedTokens: string };

export function buildStripeMeterEvent(event: UsageEvent, stripeCustomerId: string, meters: StripeMeterNames) {
  const isWrite = event.kind === "write";
  return {
    identifier: event.id,
    event_name: isWrite ? meters.writes : meters.packedTokens,
    timestamp: Math.floor(Date.parse(event.createdAt) / 1000),
    payload: {
      stripe_customer_id: stripeCustomerId,
      value: String(isWrite ? event.writes : event.packedTokens),
    },
  };
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export function createStripeMeterForwarder(opts: {
  secretKey: string;
  meters: StripeMeterNames;
  fetchFn?: FetchLike;
  baseUrl?: string;
}): MeterForwarder {
  const fetchFn: FetchLike = opts.fetchFn ?? ((url, init) => fetch(url, init) as never);
  const baseUrl = opts.baseUrl ?? "https://api.stripe.com/v1";
  return {
    async forward(event, stripeCustomerId) {
      const meterEvent = buildStripeMeterEvent(event, stripeCustomerId, opts.meters);
      const form = new URLSearchParams();
      form.set("identifier", meterEvent.identifier);
      form.set("event_name", meterEvent.event_name);
      form.set("timestamp", String(meterEvent.timestamp));
      form.set("payload[stripe_customer_id]", meterEvent.payload.stripe_customer_id);
      form.set("payload[value]", meterEvent.payload.value);
      const res = await fetchFn(`${baseUrl}/billing/meter_events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.secretKey}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
      if (!res.ok) {
        throw new Error(`stripe meter_events failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
      }
    },
  };
}
