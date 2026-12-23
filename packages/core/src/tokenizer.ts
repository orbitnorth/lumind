// Tokenizer interface and the default real tokenizer.
//
// The packer, the manifest and the write-size policy all count tokens. The
// default is a real BPE tokenizer (gpt-tokenizer, pure JS, fully offline). The
// old ~4 chars/token estimate stays available as an explicit fallback for
// environments that cannot load the tokenizer, and is labelled as an estimate
// everywhere it is used.

import { countTokens, encode } from "gpt-tokenizer";

export type Tokenizer = {
  /** Stable id recorded in manifests, e.g. "gpt-tokenizer/o200k_base". */
  id: string;
  /** True when count() is the model's exact BPE count, false for estimates. */
  exact: boolean;
  /** Number of tokens in text. */
  count(text: string): number;
  /** Token ids, when the implementation can produce them. */
  encode?(text: string): number[];
};

export const GPT_TOKENIZER_ID = "gpt-tokenizer/o200k_base";
export const ESTIMATE_TOKENIZER_ID = "estimate/4-chars-per-token";

let gptSingleton: Tokenizer | null = null;

/** Real BPE tokenizer (o200k_base via gpt-tokenizer). Pure JS, no network. */
export function createGptTokenizer(): Tokenizer {
  return {
    id: GPT_TOKENIZER_ID,
    exact: true,
    count: (text) => countTokens(text),
    encode: (text) => encode(text),
  };
}

/** ~4 chars/token estimate. Only a fallback; never the default. */
export function createEstimateTokenizer(): Tokenizer {
  return {
    id: ESTIMATE_TOKENIZER_ID,
    exact: false,
    count: (text) => Math.max(1, Math.ceil(text.length / 4)),
  };
}

/** The shared default tokenizer (created once per process). */
export function defaultTokenizer(): Tokenizer {
  gptSingleton ??= createGptTokenizer();
  return gptSingleton;
}

export type TokenizerChoice = Tokenizer | "o200k" | "gpt" | "estimate";

/** Resolve a tokenizer choice; unknown/omitted values get the real default. */
export function resolveTokenizer(choice?: TokenizerChoice): Tokenizer {
  if (choice && typeof choice === "object" && typeof choice.count === "function") return choice;
  if (choice === "estimate") return createEstimateTokenizer();
  return defaultTokenizer();
}
