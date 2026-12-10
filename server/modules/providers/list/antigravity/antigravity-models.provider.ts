import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel, stripAnsiSequences } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

/** Curated offline fallback matching `agy models` output. */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gemini-4-neon-high',
      label: 'Gemini 4 Neon (High)',
      description: 'Top Gemini 4 model for complex engineering and orchestration.',
    },
    {
      value: 'gemini-4-neon-xhigh',
      label: 'Gemini 4 Neon (XHigh)',
      description: 'Maximum reasoning depth on Gemini 4 Neon.',
    },
    {
      value: 'gemini-4-neon-medium',
      label: 'Gemini 4 Neon (Medium)',
      description: 'Balanced speed and reasoning on Gemini 4 Neon.',
    },
    {
      value: 'gemini-4-neon-low',
      label: 'Gemini 4 Neon (Low)',
      description: 'Fast Gemini 4 Neon responses.',
    },
    {
      value: 'gemini-4-carbon-high',
      label: 'Gemini 4 Carbon (High)',
      description: 'Gemini 4 Carbon with high reasoning.',
    },
    {
      value: 'gemini-4-carbon-medium',
      label: 'Gemini 4 Carbon (Medium)',
      description: 'Gemini 4 Carbon with medium reasoning.',
    },
    {
      value: 'gemini-4-carbon-low',
      label: 'Gemini 4 Carbon (Low)',
      description: 'Fast Gemini 4 Carbon responses.',
    },
    {
      value: 'gemini-4-hydrogen-high',
      label: 'Gemini 4 Hydrogen (High)',
      description: 'Gemini 4 Hydrogen with high reasoning.',
    },
    {
      value: 'gemini-4-hydrogen-xhigh',
      label: 'Gemini 4 Hydrogen (XHigh)',
      description: 'Gemini 4 Hydrogen with maximum reasoning.',
    },
    {
      value: 'gemini-4-hydrogen-medium',
      label: 'Gemini 4 Hydrogen (Medium)',
      description: 'Gemini 4 Hydrogen with medium reasoning.',
    },
    {
      value: 'gemini-4-hydrogen-low',
      label: 'Gemini 4 Hydrogen (Low)',
      description: 'Fast Gemini 4 Hydrogen responses.',
    },
    {
      value: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      description: 'Antigravity multi-step orchestrator (Neon).',
    },
    {
      value: 'gemini-pro-orchestrator',
      label: 'Orchestrator (Carbon)',
      description: 'Antigravity multi-step orchestrator (Carbon).',
    },
    {
      value: 'gemini-pro-orchestrator-argon',
      label: 'Orchestrator (Argon)',
      description: 'Antigravity multi-step orchestrator (Argon).',
    },
    {
      value: 'claude-opus-5-5-high',
      label: 'Claude Opus 5.5 (High · AGY)',
      description: 'Claude Opus 5.5 via Antigravity quota (use for short tasks).',
    },
    {
      value: 'claude-opus-5-5-medium',
      label: 'Claude Opus 5.5 (Medium · AGY)',
      description: 'Claude Opus 5.5 via Antigravity quota.',
    },
    {
      value: 'claude-opus-5-5-low',
      label: 'Claude Opus 5.5 (Low · AGY)',
      description: 'Claude Opus 5.5 via Antigravity quota.',
    },
    {
      value: 'claude-sonnet-5-5-high',
      label: 'Claude Sonnet 5.5 (High · AGY)',
      description: 'Claude Sonnet 5.5 via Antigravity quota.',
    },
    {
      value: 'claude-sonnet-5-5-medium',
      label: 'Claude Sonnet 5.5 (Medium · AGY)',
      description: 'Claude Sonnet 5.5 via Antigravity quota.',
    },
    {
      value: 'claude-sonnet-5-5-low',
      label: 'Claude Sonnet 5.5 (Low · AGY)',
      description: 'Claude Sonnet 5.5 via Antigravity quota.',
    },
  ],
  DEFAULT: 'gemini-4-neon-high',
};

const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedCatalog: { expiresAt: number; definition: ProviderModelsDefinition } | null = null;

/** Parses `agy models` tabular output (`<id>   <Display Label>`). */
export function parseAgyModelsOutput(rawOutput: string): ProviderModelOption[] {
  const cleaned = stripAnsiSequences(rawOutput).replace(/\r/g, '\n');
  const options: ProviderModelOption[] = [];
  const seen = new Set<string>();

  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Fetching') || trimmed.startsWith('Available')) {
      continue;
    }
    const match = /^([a-z0-9][a-z0-9._-]{2,80})\s{2,}(.+)$/.exec(trimmed);
    if (!match) {
      continue;
    }
    const value = match[1];
    const label = match[2].trim();
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    options.push({ value, label });
  }
  return options;
}

export class AntigravityProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (cachedCatalog && Date.now() < cachedCatalog.expiresAt) {
      return cachedCatalog.definition;
    }

    try {
      const { stdout } = await execFileAsync('agy', ['models'], { timeout: 8000 });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        const fallbackDescriptions = new Map(
          ANTIGRAVITY_PREDEFINED_MODELS.OPTIONS.map((opt) => [opt.value, opt.description]),
        );
        const merged = parsed.map((opt) => ({
          ...opt,
          description: fallbackDescriptions.get(opt.value),
        }));
        const defaultModel = merged.some((o) => o.value === ANTIGRAVITY_PREDEFINED_MODELS.DEFAULT)
          ? ANTIGRAVITY_PREDEFINED_MODELS.DEFAULT
          : merged[0].value;
        const definition: ProviderModelsDefinition = { OPTIONS: merged, DEFAULT: defaultModel };
        cachedCatalog = { expiresAt: Date.now() + MODEL_CACHE_TTL_MS, definition };
        return definition;
      }
    } catch {
      // Offline or CLI unavailable: fall back to curated list.
    }

    return ANTIGRAVITY_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
