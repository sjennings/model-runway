import { agyAdapter } from "./agy.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { deepseekAdapter } from "./deepseek.js";
import { grokAdapter } from "./grok.js";
import { kimiAdapter } from "./kimi.js";
import { mimoAdapter } from "./mimo.js";
import { minimaxAdapter } from "./minimax.js";
import { openrouterAdapter } from "./openrouter.js";
import { zaiAdapter } from "./zai.js";
import {
  PROVIDER_IDS,
  type ProviderAdapter,
  type ProviderId,
} from "../types.js";

export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  agy: agyAdapter,
  zai: zaiAdapter,
  kimi: kimiAdapter,
  deepseek: deepseekAdapter,
  grok: grokAdapter,
  minimax: minimaxAdapter,
  mimo: mimoAdapter,
  openrouter: openrouterAdapter,
};

export function parseProviders(value: string | undefined): ProviderId[] {
  if (!value) return [...PROVIDER_IDS];
  const providers = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const invalid = providers.find((provider) => !isProviderId(provider));
  if (invalid) {
    throw new Error(`unsupported provider: ${invalid}`);
  }
  return [...new Set(providers)] as ProviderId[];
}

function isProviderId(value: string): value is ProviderId {
  return PROVIDER_IDS.includes(value as ProviderId);
}
