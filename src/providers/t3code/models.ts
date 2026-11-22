import {
  DEFAULT_REASONING_VALUE,
  formatReasoningValueLabel,
} from '../../core/providers/reasoning';

export interface T3CodeDiscoveredModel {
  description?: string;
  label: string;
  rawId: string;
}

export interface T3CodeModelVariant {
  description?: string;
  label: string;
  value: string;
}

export type T3CodeThinkingOptionsByModel = Record<string, T3CodeModelVariant[]>;

export const T3CODE_DEFAULT_THINKING_LEVEL = 'default';

const T3CODE_MODEL_PREFIX = 't3code:';
const T3CODE_VARIANT_ASCENDING_ORDER = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
] as const;
const T3CODE_VARIANT_ASCENDING_RANK = new Map<string, number>(
  T3CODE_VARIANT_ASCENDING_ORDER.map((value, index) => [value, index] as const),
);

export function resolveT3CodeDefaultThinkingLevel(
  options: T3CodeModelVariant[],
  preferredValue?: string,
): string {
  const values = options.map(option => option.value);
  if (
    preferredValue
    && preferredValue !== T3CODE_DEFAULT_THINKING_LEVEL
    && (values.length === 0 || values.includes(preferredValue))
  ) {
    return preferredValue;
  }

  return DEFAULT_REASONING_VALUE;
}

export function isT3CodeModelSelectionId(model: string): boolean {
  return decodeT3CodeModelId(model) !== null;
}

export function encodeT3CodeModelId(rawModelId: string): string {
  const normalized = rawModelId.trim();
  return normalized ? `${T3CODE_MODEL_PREFIX}${normalized}` : '';
}

export function decodeT3CodeModelId(model: string): string | null {
  if (!model.startsWith(T3CODE_MODEL_PREFIX)) {
    return null;
  }

  const rawModelId = model.slice(T3CODE_MODEL_PREFIX.length).trim();
  return rawModelId || null;
}

export function parseT3CodeRawModelId(rawModelId: string): {
  instanceId: string;
  model: string;
} | null {
  const trimmed = rawModelId.trim();
  const slashIndex = trimmed.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= trimmed.length - 1) {
    return null;
  }

  const instanceId = trimmed.slice(0, slashIndex).trim();
  const model = trimmed.slice(slashIndex + 1).trim();
  if (!instanceId || !model) {
    return null;
  }

  return { instanceId, model };
}

export function normalizeT3CodeDiscoveredModels(value: unknown): T3CodeDiscoveredModel[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: T3CodeDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const rawId = typeof record.rawId === 'string' ? record.rawId.trim() : '';
    const label = typeof record.label === 'string' ? record.label.trim() : rawId;
    const description = typeof record.description === 'string'
      ? record.description.trim()
      : '';

    if (!rawId || seen.has(rawId)) {
      continue;
    }

    seen.add(rawId);
    normalized.push({
      ...(description ? { description } : {}),
      label: label || rawId,
      rawId,
    });
  }

  return normalized;
}

export function normalizeT3CodeModelVariants(value: unknown): T3CodeModelVariant[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const variants: T3CodeModelVariant[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }

    const record = entry as Record<string, unknown>;
    const rawValue = typeof record.value === 'string' ? record.value.trim() : '';
    if (!rawValue) {
      continue;
    }

    let rawLabel = '';
    if (typeof record.label === 'string') {
      rawLabel = record.label.trim();
    } else if (typeof record.name === 'string') {
      rawLabel = record.name.trim();
    }
    const description = typeof record.description === 'string'
      ? record.description.trim()
      : '';

    variants.push({
      ...(description ? { description } : {}),
      label: rawLabel || formatReasoningValueLabel(rawValue),
      value: rawValue,
    });
  }

  return dedupeT3CodeVariants(variants);
}

export function normalizeT3CodeThinkingOptionsByModel(
  value: unknown,
): T3CodeThinkingOptionsByModel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const normalized: T3CodeThinkingOptionsByModel = {};
  for (const [rawId, variants] of Object.entries(value as Record<string, unknown>)) {
    const normalizedRawId = rawId.trim();
    if (!normalizedRawId || !Array.isArray(variants)) {
      continue;
    }

    Object.defineProperty(normalized, normalizedRawId, {
      value: normalizeT3CodeModelVariants(variants),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return normalized;
}

export function splitT3CodeModelLabel(label: string): {
  modelLabel: string;
  providerLabel: string;
} {
  const trimmed = label.trim();
  const slashIndex = trimmed.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= trimmed.length - 1) {
    return {
      modelLabel: trimmed,
      providerLabel: 'Other',
    };
  }

  return {
    modelLabel: trimmed.slice(slashIndex + 1).trim(),
    providerLabel: trimmed.slice(0, slashIndex).trim(),
  };
}

function dedupeT3CodeVariants(variants: T3CodeModelVariant[]): T3CodeModelVariant[] {
  const unique = new Map<string, T3CodeModelVariant>();
  for (const variant of variants) {
    if (!unique.has(variant.value)) {
      unique.set(variant.value, variant);
    }
  }

  return Array.from(unique.values())
    .sort((left, right) => compareT3CodeVariantValues(left.value, right.value));
}

function compareT3CodeVariantValues(left: string, right: string): number {
  const leftRank = T3CODE_VARIANT_ASCENDING_RANK.get(left.toLowerCase());
  const rightRank = T3CODE_VARIANT_ASCENDING_RANK.get(right.toLowerCase());

  if (leftRank !== undefined && rightRank !== undefined) {
    return leftRank - rightRank;
  }
  if (leftRank !== undefined) {
    return -1;
  }
  if (rightRank !== undefined) {
    return 1;
  }

  return left.localeCompare(right);
}
