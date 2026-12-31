// Vercel AI SDK integration: model-callable memory tools + language-model
// middleware that packs Lumind context before each call and (optionally)
// saves the assistant reply afterwards.
//
// Entry point: `lumind/adapters/vercel-ai` (optional peers: `ai`, `zod`).
// The core `lumind` entry never imports this file, so users who do not use
// the AI SDK pay nothing for it. Everything runs in-process against a
// LumindClient the caller owns; there are no network calls of our own.

import { tool, type LanguageModelMiddleware, type Tool } from "ai";
import { z } from "zod";
import type {
  ForgetOptions,
  MemoryStatus,
  PackRequest,
  PackedContext,
  RecallHit,
  RecallRequest,
  RememberInput,
  RememberOptions,
  RememberResult,
  Scope,
} from "../../../core/src/types.ts";

/** The slice of the Lumind SDK this adapter needs (structural, test-friendly). */
export type LumindMemoryClient = {
  remember(input: RememberInput, opts?: RememberOptions): Promise<RememberResult>;
  recall(request: RecallRequest): Promise<RecallHit[]>;
  pack(request: PackRequest): Promise<PackedContext>;
  forget(id: string, opts: ForgetOptions): Promise<void>;
};

export type LumindToolsOptions = {
  /** Default scope applied to every tool call (per-call scope is not exposed to the model). */
  scope?: Scope;
  /** Token budget for the recall tool's pack(). Default 2000. */
  budgetTokens?: number;
};

export type LumindMiddlewareOptions = {
  scope?: Scope;
  /** Token budget for the pre-call pack(). Default 2000. */
  budgetTokens?: number;
  /** Remember the assistant's reply after generation. Default false. Fail-open: never breaks generation. */
  saveAfter?: boolean;
};

/**
 * Model-callable memory tools for the AI SDK:
 * - `lumind_remember` — store a memory (idempotent by content hash + scope).
 * - `lumind_recall` — budgeted, manifest-backed recall via pack().
 * - `lumind_forget` — explicit forget with a reason (required, audited).
 */
export type LumindTools = {
  lumind_remember: Tool<
    { content: string; kind?: "episodic" | "semantic" | "procedural" | "working"; importance?: number },
    { id: string; status: MemoryStatus; contentHash: string; duplicateOf: string | null }
  >;
  lumind_recall: Tool<
    { query: string; budgetTokens?: number },
    {
      context: string;
      tokens: number;
      requestId: string;
      items: Array<{ id: string; score: number; preview: string }>;
    }
  >;
  lumind_forget: Tool<{ id: string; reason: string }, { id: string; forgotten: true }>;
};

export function createLumindTools(lm: LumindMemoryClient, opts: LumindToolsOptions = {}): LumindTools {
  const budgetTokens = opts.budgetTokens ?? 2000;
  return {
    lumind_remember: tool({
      description:
        "Store a durable memory about the user, project or conversation in Lumind's inspectable ledger. Use for preferences, facts, decisions and anything worth recalling in later sessions.",
      inputSchema: z.object({
        content: z.string().min(1).describe("The memory content to store."),
        kind: z
          .enum(["episodic", "semantic", "procedural", "working"])
          .optional()
          .describe("Memory kind. Defaults to semantic."),
        importance: z.number().min(0).max(1).optional().describe("Importance from 0 (trivial) to 1 (critical)."),
      }),
      execute: async ({ content, kind, importance }) => {
        const result = await lm.remember(
          {
            content,
            kind,
            scope: opts.scope,
            importance,
            source: { kind: "chat" },
            metadata: { framework: "vercel-ai" },
          },
          {},
        );
        return {
          id: result.memory.id,
          status: result.memory.status,
          contentHash: result.memory.contentHash,
          duplicateOf: result.duplicateOf,
        };
      },
    }),
    lumind_recall: tool({
      description:
        "Recall relevant memories from Lumind under a token budget. Returns the packed context plus the manifest summary (token usage and which memories were included).",
      inputSchema: z.object({
        query: z.string().min(1).describe("What to recall, in natural language."),
        budgetTokens: z.number().int().positive().optional().describe("Token budget for the returned context."),
      }),
      execute: async ({ query, budgetTokens: callBudget }) => {
        const packed = await lm.pack({
          query,
          scope: opts.scope,
          budgetTokens: callBudget ?? budgetTokens,
        });
        return {
          context: packed.context,
          tokens: packed.tokens,
          requestId: packed.manifest.requestId,
          items: packed.items.map((i) => ({ id: i.memoryId, score: i.score, preview: i.preview })),
        };
      },
    }),
    lumind_forget: tool({
      description: "Forget a memory by id. Requires a reason, which is recorded in the ledger.",
      inputSchema: z.object({
        id: z.string().min(1).describe("Memory id to forget."),
        reason: z.string().min(1).describe("Why this memory should be forgotten."),
      }),
      execute: async ({ id, reason }) => {
        await lm.forget(id, { reason });
        return { id, forgotten: true };
      },
    }),
  };
}

type PromptMessage = {
  role: string;
  content: unknown;
};

function messageText(message: PromptMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
          const text = (part as { text?: unknown }).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .join("");
  }
  return "";
}

/** Last user text in a provider prompt, falling back to the last text of any role. */
function extractQuery(prompt: readonly PromptMessage[]): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i]!.role === "user") {
      const text = messageText(prompt[i]!).trim();
      if (text) return text;
    }
  }
  for (let i = prompt.length - 1; i >= 0; i--) {
    const text = messageText(prompt[i]!).trim();
    if (text) return text;
  }
  return "";
}

function injectContext(prompt: PromptMessage[], context: string): PromptMessage[] {
  const note = `Relevant memory (from Lumind):\n${context}`;
  const first = prompt[0];
  if (first && first.role === "system") {
    const content = first.content;
    if (typeof content === "string") {
      return [{ ...first, content: content ? `${content}\n\n${note}` : note }, ...prompt.slice(1)];
    }
    if (Array.isArray(content)) {
      return [{ ...first, content: [...content, { type: "text", text: note }] }, ...prompt.slice(1)];
    }
    return [{ ...first, content: note }, ...prompt.slice(1)];
  }
  return [{ role: "system", content: note }, ...prompt];
}

/**
 * AI SDK language-model middleware backed by Lumind:
 * - before each call, pack context for the last user message and inject it
 *   into the prompt (fail-open: a pack failure leaves the prompt unchanged);
 * - after generation (`saveAfter`), remember the assistant's reply
 *   (fail-open: a save failure never breaks generation). Streaming passes
 *   through with text-delta collection for the same save.
 *
 * Usage:
 *   const model = wrapLanguageModel({ model: openai("gpt-5"), middleware: lumindMiddleware(lm, { scope, saveAfter: true }) });
 */
export function lumindMiddleware(lm: LumindMemoryClient, opts: LumindMiddlewareOptions = {}): LanguageModelMiddleware {
  const budgetTokens = opts.budgetTokens ?? 2000;
  const rememberAssistant = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    try {
      await lm.remember(
        {
          content: trimmed,
          kind: "episodic",
          scope: opts.scope,
          source: { kind: "chat" },
          metadata: { framework: "vercel-ai", role: "assistant" },
        },
        {},
      );
    } catch {
      // Fail-open by design: memory must never break generation.
    }
  };

  return {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      const prompt = params.prompt as unknown as PromptMessage[];
      const query = extractQuery(prompt);
      if (!query) return params;
      try {
        const packed = await lm.pack({ query, scope: opts.scope, budgetTokens });
        if (!packed.context.trim()) return params;
        return { ...params, prompt: injectContext(prompt, packed.context) } as typeof params;
      } catch {
        return params;
      }
    },
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      if (opts.saveAfter) {
        const text = result.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("");
        await rememberAssistant(text);
      }
      return result;
    },
    wrapStream: async ({ doStream }) => {
      const result = await doStream();
      if (!opts.saveAfter) return result;
      let text = "";
      const stream = result.stream.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            const c = chunk as unknown as Record<string, unknown>;
            if (c.type === "text-delta") {
              const delta = typeof c.textDelta === "string" ? c.textDelta : typeof c.text === "string" ? c.text : "";
              text += delta;
            }
            controller.enqueue(chunk);
          },
          async flush() {
            await rememberAssistant(text);
          },
        }),
      );
      return { ...result, stream };
    },
  };
}
