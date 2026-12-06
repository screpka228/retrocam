import {
  DEFAULT_OVERRIDES,
  NEUTRAL_INPUT,
  type ConditionKey,
  type InputNormalization,
  type Overrides,
  type PipelineParams,
} from '@retrocam/shared';
import type { CameraProfile, ConditionOverrides, SourceDeviceProfile } from './schema';

export interface ConditionWeight {
  condition: ConditionKey;
  /** 0..1, сумма должна быть 1. */
  weight: number;
}

export interface ResolveInput {
  profile: CameraProfile;
  source?: SourceDeviceProfile | null;
  /** Веса условий съёмки. По умолчанию [['auto', 1]]. */
  conditions?: ConditionWeight[];
  /** Правки пользователя (слайдеры). */
  overrides?: Overrides;
  /** Сила нормализации исходника, 0..1 (по умолчанию 1). */
  normalizationStrength?: number;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Нормализует веса условий: убирает нулевые, приводит сумму к 1. */
export function normalizeConditions(conditions?: ConditionWeight[]): ConditionWeight[] {
  if (!conditions || conditions.length === 0) return [{ condition: 'auto', weight: 1 }];
  const positive = conditions
    .filter((c) => Number.isFinite(c.weight) && c.weight > 0)
    .map((c) => ({ condition: c.condition, weight: c.weight }));
  if (positive.length === 0) return [{ condition: 'auto', weight: 1 }];
  const total = positive.reduce((sum, c) => sum + c.weight, 0);
  return positive.map((c) => ({ condition: c.condition, weight: c.weight / total }));
}

/**
 * Взвешенное смешение: базовое значение + Σ wᵢ·(overrideᵢ − база) для чисел,
 * рекурсивно для объектов; для строк/базовых типов — значение с максимальным
 * весом; для массивов (кривые, матрицы) — массив из части с макс. весом.
 */
function blendValue(base: unknown, parts: Array<{ ov: unknown; w: number }>): unknown {
  if (typeof base === 'number') {
    let acc = base;
    for (const { ov, w } of parts) {
      if (typeof ov === 'number') acc += w * (ov - base);
    }
    return acc;
  }
  if (Array.isArray(base)) {
    let best: unknown[] | null = null;
    let bestW = 0;
    for (const { ov, w } of parts) {
      if (Array.isArray(ov) && w > bestW) {
        best = ov;
        bestW = w;
      }
    }
    return best ?? base;
  }
  if (isPlainObject(base)) {
    const keys = new Set<string>(Object.keys(base));
    for (const { ov } of parts) if (isPlainObject(ov)) for (const k of Object.keys(ov)) keys.add(k);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const subBase = base[key];
      const subParts = parts.map((p) => ({ ov: isPlainObject(p.ov) ? p.ov[key] : undefined, w: p.w }));
      if (subBase === undefined) {
        let best: unknown;
        let bestW = 0;
        for (const { ov, w } of subParts) if (ov !== undefined && w > bestW) ((best = ov), (bestW = w));
        out[key] = best;
        continue;
      }
      out[key] = blendValue(subBase, subParts);
    }
    return out;
  }
  let best: unknown;
  let bestW = 0;
  for (const { ov, w } of parts) if (ov !== undefined && w > bestW) ((best = ov), (bestW = w));
  return bestW > 0 ? best : base;
}

function blendSection<T extends object>(
  base: T,
  active: Array<{ condition: ConditionKey; weight: number }>,
  pick: (condition: ConditionKey) => Partial<T> | undefined,
): T {
  const parts = active.map(({ condition, weight }) => ({ ov: pick(condition), w: weight }));
  return blendValue(base, parts) as T;
}

function applyOverrides(
  color: PipelineParams['color'],
  tone: PipelineParams['tone'],
  sharpen: PipelineParams['sharpen'],
  denoise: PipelineParams['denoise'],
  noise: PipelineParams['noise'],
  o: Overrides,
): void {
  tone.exposureBias = clamp(tone.exposureBias + o.exposure, -6, 6);
  color.temperatureShift = clamp(color.temperatureShift + (o.whiteBalance - 50) / 50, -1, 1);
  sharpen.amount = clamp(sharpen.amount * (o.sharpness / 50), 0, 2);
  denoise.luma = clamp(denoise.luma * (o.denoise / 50), 0, 1);
  denoise.chroma = clamp(denoise.chroma * (o.denoise / 50), 0, 1);
  const grainBoost = 1 + o.grain / 100;
  noise.lumaAmount = clamp(noise.lumaAmount * grainBoost, 0, 0.5);
  noise.chromaAmount = clamp(noise.chromaAmount * grainBoost, 0, 0.5);
}

function computeNormalization(
  source: SourceDeviceProfile | null | undefined,
  strength: number,
): InputNormalization {
  const s = clamp(strength, 0, 1);
  const c = source?.inputCharacter ?? NEUTRAL_INPUT;
  return {
    exposureCompensation: -c.exposureBias * s,
    contrastFactor: c.contrast > 0 ? lerp(1, 1 / c.contrast, s) : 1,
    saturationFactor: c.saturation > 0 ? lerp(1, 1 / c.saturation, s) : 1,
    processedLevel: c.denoiseApplied * s,
    sourceSharpening: c.sharpeningApplied * s,
    highlightRestore: c.highlightRolloff * s,
  };
}

/** Собирает полный план обработки: профиль × условия × исходник × правки. */
export function resolvePipelineParams(input: ResolveInput): PipelineParams {
  const { profile } = input;
  const active = normalizeConditions(input.conditions);
  const source = input.source ?? null;
  const overrides = input.overrides ?? DEFAULT_OVERRIDES;
  const strength = input.normalizationStrength ?? 1;

  const pickOf = (condition: ConditionKey) => profile.conditions[condition];
  const color = blendSection(profile.color, active, (c) => pickOf(c)?.color);
  const tone = blendSection(profile.tone, active, (c) => pickOf(c)?.tone);
  const sharpen = blendSection(profile.sharpen, active, (c) => pickOf(c)?.sharpen);
  const denoise = blendSection(profile.denoise, active, (c) => pickOf(c)?.denoise);
  const noise = blendSection(profile.noise, active, (c) => pickOf(c)?.noise);
  const character = blendSection(profile.character, active, (c) => pickOf(c)?.character);

  applyOverrides(color, tone, sharpen, denoise, noise, overrides);

  const warnings: string[] = [];
  if (profile.calibrationRequired) {
    warnings.push('Параметры профиля предварительные: требуется калибровка на реальных снимках.');
  }
  if (!source) {
    warnings.push('Исходное устройство не определено — нормализация исходника отключена.');
  }

  return {
    color,
    tone,
    sharpen,
    denoise,
    noise,
    character,
    normalization: computeNormalization(source, strength),
    meta: {
      profileId: profile.id,
      sourceId: source?.id ?? null,
      scene: active.length === 1 ? active[0].condition : 'auto',
      conditionMix: active,
      calibrationRequired: profile.calibrationRequired,
      warnings,
    },
  };
}
