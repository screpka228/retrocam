import type {
  CharacterParams,
  ColorParams,
  ConditionKey,
  CurvePoint,
  DenoiseParams,
  InputCharacter,
  NoiseModel,
  NoiseParams,
  SharpenParams,
  ToneParams,
} from '@retrocam/shared';
import {
  SCHEMA_VERSION,
  type CameraProfile,
  type ConditionOverrides,
  type DeviceInfo,
  type SourceDeviceProfile,
  type ValidationResult,
} from './schema';

/* ---------- Значения по умолчанию (нейтральные) ---------- */

export const DEFAULT_COLOR: ColorParams = {
  temperatureShift: 0,
  tintShift: 0,
  saturation: 1,
  vibrance: 0,
  matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
};

export const DEFAULT_TONE: ToneParams = {
  exposureBias: 0,
  gamma: 1,
  contrast: 1,
  blackLevel: 0,
  whiteLevel: 1,
  highlights: 0,
  shadows: 0,
  curve: [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ],
};

export const DEFAULT_SHARPEN: SharpenParams = { amount: 0.5, radius: 1, threshold: 0.01 };
export const DEFAULT_DENOISE: DenoiseParams = { luma: 0.4, chroma: 0.5, radius: 1 };

export const DEFAULT_NOISE: NoiseParams = {
  model: 'gaussian',
  lumaAmount: 0.03,
  chromaAmount: 0.02,
  size: 1,
  temporal: true,
  lowLightBoost: 1.5,
};

export const DEFAULT_CHARACTER: CharacterParams = { vignetting: 0, halation: 0, notes: [] };

export const DEFAULT_INPUT_CHARACTER: InputCharacter = {
  exposureBias: 0,
  contrast: 1,
  saturation: 1,
  denoiseApplied: 0,
  sharpeningApplied: 0,
  highlightRolloff: 0,
};

const CONDITION_KEYS: ConditionKey[] = ['auto', 'day', 'night', 'indoor'];
const NOISE_MODELS: NoiseModel[] = ['gaussian', 'uniform', 'poisson-approx'];

/* ---------- Вспомогательные валидаторы ---------- */

class Ctx {
  errors: string[] = [];
  warnings: string[] = [];
  err(msg: string): void {
    this.errors.push(msg);
  }
  warn(msg: string): void {
    this.warnings.push(msg);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/** Обязательная строка. */
function requiredString(ctx: Ctx, path: string, v: unknown): string {
  if (typeof v === 'string' && v.trim() !== '') return v.trim();
  ctx.err(`${path}: обязательная непустая строка`);
  return '';
}

/** Число с границами; отсутствует → значение по умолчанию. */
function num(ctx: Ctx, path: string, v: unknown, def: number, min: number, max: number): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    ctx.err(`${path}: ожидалось число, получено ${JSON.stringify(v)}`);
    return def;
  }
  if (v < min || v > max) {
    ctx.warn(`${path}: значение ${v} вне диапазона [${min}, ${max}], обрезано`);
    return clamp(v, min, max);
  }
  return v;
}

/** Число для частичного переопределения: отсутствие → undefined. */
function partialNum(ctx: Ctx, path: string, v: unknown, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  return num(ctx, path, v, 0, min, max);
}

function bool(ctx: Ctx, path: string, v: unknown, def: boolean): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') {
    ctx.err(`${path}: ожидалось логическое значение`);
    return def;
  }
  return v;
}

function stringArray(ctx: Ctx, path: string, v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    ctx.err(`${path}: ожидался массив строк`);
    return [];
  }
  const out: string[] = [];
  v.forEach((item, i) => {
    if (typeof item === 'string') out.push(item);
    else ctx.err(`${path}[${i}]: ожидалась строка`);
  });
  return out;
}

function validateCurve(ctx: Ctx, path: string, v: unknown): CurvePoint[] {
  const def = clone(DEFAULT_TONE.curve);
  if (v === undefined || v === null) return def;
  if (!Array.isArray(v)) {
    ctx.err(`${path}: ожидался массив точек {x, y}`);
    return def;
  }
  const pts: CurvePoint[] = [];
  v.forEach((p, i) => {
    if (!isRecord(p) || typeof p.x !== 'number' || typeof p.y !== 'number') {
      ctx.err(`${path}[${i}]: точка должна быть {x, y} с числами`);
      return;
    }
    pts.push({ x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) });
  });
  if (pts.length < 2) {
    ctx.warn(`${path}: меньше двух точек, используется линейная кривая`);
    return def;
  }
  pts.sort((a, b) => a.x - b.x);
  if (pts[0].x > 0) pts.unshift({ x: 0, y: 0 });
  const last = pts[pts.length - 1];
  if (last.x < 1) pts.push({ x: 1, y: 1 });
  return pts;
}

function validateMatrix(ctx: Ctx, path: string, v: unknown): number[] {
  if (v === undefined || v === null) return [...DEFAULT_COLOR.matrix];
  if (!Array.isArray(v) || v.length !== 9 || v.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    ctx.err(`${path}: матрица 3×3 — массив из 9 чисел`);
    return [...DEFAULT_COLOR.matrix];
  }
  return (v as number[]).map((n) => clamp(n, -4, 4));
}

function validateDevice(ctx: Ctx, path: string, v: unknown): DeviceInfo {
  const rec = isRecord(v) ? v : {};
  if (!isRecord(v)) ctx.err(`${path}: ожидался объект устройства`);
  const year = num(ctx, `${path}.year`, rec.year, 0, 0, 2100);
  if (year === 0) ctx.warn(`${path}.year: год не указан`);
  return {
    brand: requiredString(ctx, `${path}.brand`, rec.brand),
    model: requiredString(ctx, `${path}.model`, rec.model),
    year,
    camera: typeof rec.camera === 'string' && rec.camera.trim() ? rec.camera.trim() : 'задняя камера',
  };
}

/* ---------- Цвет / тон и т.д. ---------- */

function validateColor(ctx: Ctx, v: unknown): ColorParams {
  if (v === undefined) {
    ctx.warn('color: блок отсутствует, используются нейтральные значения');
    return clone(DEFAULT_COLOR);
  }
  if (!isRecord(v)) {
    ctx.err('color: ожидался объект');
    return clone(DEFAULT_COLOR);
  }
  return {
    temperatureShift: num(ctx, 'color.temperatureShift', v.temperatureShift, 0, -1, 1),
    tintShift: num(ctx, 'color.tintShift', v.tintShift, 0, -1, 1),
    saturation: num(ctx, 'color.saturation', v.saturation, 1, 0, 2),
    vibrance: num(ctx, 'color.vibrance', v.vibrance, 0, -1, 1),
    matrix: validateMatrix(ctx, 'color.matrix', v.matrix),
  };
}

function validateTone(ctx: Ctx, v: unknown): ToneParams {
  if (v === undefined) {
    ctx.warn('tone: блок отсутствует, используются нейтральные значения');
    return clone(DEFAULT_TONE);
  }
  if (!isRecord(v)) {
    ctx.err('tone: ожидался объект');
    return clone(DEFAULT_TONE);
  }
  return {
    exposureBias: num(ctx, 'tone.exposureBias', v.exposureBias, 0, -4, 4),
    gamma: num(ctx, 'tone.gamma', v.gamma, 1, 0.4, 2.5),
    contrast: num(ctx, 'tone.contrast', v.contrast, 1, 0, 2),
    blackLevel: num(ctx, 'tone.blackLevel', v.blackLevel, 0, 0, 0.2),
    whiteLevel: num(ctx, 'tone.whiteLevel', v.whiteLevel, 1, 0.8, 1),
    highlights: num(ctx, 'tone.highlights', v.highlights, 0, -1, 1),
    shadows: num(ctx, 'tone.shadows', v.shadows, 0, -1, 1),
    curve: validateCurve(ctx, 'tone.curve', v.curve),
  };
}

function validateSharpen(ctx: Ctx, v: unknown): SharpenParams {
  if (!isRecord(v)) {
    if (v !== undefined) ctx.err('sharpen: ожидался объект');
    return { ...DEFAULT_SHARPEN };
  }
  return {
    amount: num(ctx, 'sharpen.amount', v.amount, DEFAULT_SHARPEN.amount, 0, 2),
    radius: num(ctx, 'sharpen.radius', v.radius, DEFAULT_SHARPEN.radius, 0.5, 3),
    threshold: num(ctx, 'sharpen.threshold', v.threshold, DEFAULT_SHARPEN.threshold, 0, 0.1),
  };
}

function validateDenoise(ctx: Ctx, v: unknown): DenoiseParams {
  if (!isRecord(v)) {
    if (v !== undefined) ctx.err('denoise: ожидался объект');
    return { ...DEFAULT_DENOISE };
  }
  return {
    luma: num(ctx, 'denoise.luma', v.luma, DEFAULT_DENOISE.luma, 0, 1),
    chroma: num(ctx, 'denoise.chroma', v.chroma, DEFAULT_DENOISE.chroma, 0, 1),
    radius: num(ctx, 'denoise.radius', v.radius, DEFAULT_DENOISE.radius, 0.5, 3),
  };
}

function validateNoise(ctx: Ctx, v: unknown): NoiseParams {
  if (!isRecord(v)) {
    if (v !== undefined) ctx.err('noise: ожидался объект');
    return { ...DEFAULT_NOISE };
  }
  let model = DEFAULT_NOISE.model;
  if (v.model !== undefined) {
    if (typeof v.model === 'string' && (NOISE_MODELS as string[]).includes(v.model)) {
      model = v.model as NoiseModel;
    } else {
      ctx.err(`noise.model: допустимы ${NOISE_MODELS.join(', ')}`);
    }
  }
  return {
    model,
    lumaAmount: num(ctx, 'noise.lumaAmount', v.lumaAmount, DEFAULT_NOISE.lumaAmount, 0, 0.5),
    chromaAmount: num(ctx, 'noise.chromaAmount', v.chromaAmount, DEFAULT_NOISE.chromaAmount, 0, 0.5),
    size: num(ctx, 'noise.size', v.size, DEFAULT_NOISE.size, 1, 3),
    temporal: bool(ctx, 'noise.temporal', v.temporal, DEFAULT_NOISE.temporal),
    lowLightBoost: num(ctx, 'noise.lowLightBoost', v.lowLightBoost, DEFAULT_NOISE.lowLightBoost, 0, 4),
  };
}

function validateCharacter(ctx: Ctx, v: unknown): CharacterParams {
  if (!isRecord(v)) {
    if (v !== undefined) ctx.err('character: ожидался объект');
    return clone(DEFAULT_CHARACTER);
  }
  return {
    vignetting: num(ctx, 'character.vignetting', v.vignetting, 0, 0, 1),
    halation: num(ctx, 'character.halation', v.halation, 0, 0, 1),
    notes: stringArray(ctx, 'character.notes', v.notes),
  };
}

/* ---------- Частичные переопределения условий ---------- */

function validateCondition(ctx: Ctx, path: string, v: unknown): ConditionOverrides {
  if (!isRecord(v)) {
    ctx.err(`${path}: ожидался объект`);
    return {};
  }
  const out: ConditionOverrides = {};
  if (v.color !== undefined) {
    if (!isRecord(v.color)) ctx.err(`${path}.color: ожидался объект`);
    else {
      const c: Partial<ColorParams> = {};
      const t = partialNum(ctx, `${path}.color.temperatureShift`, v.color.temperatureShift, -1, 1);
      const ti = partialNum(ctx, `${path}.color.tintShift`, v.color.tintShift, -1, 1);
      const s = partialNum(ctx, `${path}.color.saturation`, v.color.saturation, 0, 2);
      const vib = partialNum(ctx, `${path}.color.vibrance`, v.color.vibrance, -1, 1);
      if (t !== undefined) c.temperatureShift = t;
      if (ti !== undefined) c.tintShift = ti;
      if (s !== undefined) c.saturation = s;
      if (vib !== undefined) c.vibrance = vib;
      if (v.color.matrix !== undefined) c.matrix = validateMatrix(ctx, `${path}.color.matrix`, v.color.matrix);
      out.color = c;
    }
  }
  if (v.tone !== undefined) {
    if (!isRecord(v.tone)) ctx.err(`${path}.tone: ожидался объект`);
    else {
      const t: Partial<ToneParams> = {};
      const set = (key: keyof ToneParams, val: unknown, min: number, max: number, def: number) => {
        const n = partialNum(ctx, `${path}.tone.${key}`, val, min, max);
        if (n !== undefined) (t as Record<string, unknown>)[key] = n;
        else void def;
      };
      set('exposureBias', v.tone.exposureBias, -4, 4, 0);
      set('gamma', v.tone.gamma, 0.4, 2.5, 1);
      set('contrast', v.tone.contrast, 0, 2, 1);
      set('blackLevel', v.tone.blackLevel, 0, 0.2, 0);
      set('whiteLevel', v.tone.whiteLevel, 0.8, 1, 1);
      set('highlights', v.tone.highlights, -1, 1, 0);
      set('shadows', v.tone.shadows, -1, 1, 0);
      if (v.tone.curve !== undefined) t.curve = validateCurve(ctx, `${path}.tone.curve`, v.tone.curve);
      out.tone = t;
    }
  }
  if (v.sharpen !== undefined) {
    if (!isRecord(v.sharpen)) ctx.err(`${path}.sharpen: ожидался объект`);
    else {
      const s: Partial<SharpenParams> = {};
      const a = partialNum(ctx, `${path}.sharpen.amount`, v.sharpen.amount, 0, 2);
      const r = partialNum(ctx, `${path}.sharpen.radius`, v.sharpen.radius, 0.5, 3);
      const th = partialNum(ctx, `${path}.sharpen.threshold`, v.sharpen.threshold, 0, 0.1);
      if (a !== undefined) s.amount = a;
      if (r !== undefined) s.radius = r;
      if (th !== undefined) s.threshold = th;
      out.sharpen = s;
    }
  }
  if (v.denoise !== undefined) {
    if (!isRecord(v.denoise)) ctx.err(`${path}.denoise: ожидался объект`);
    else {
      const d: Partial<DenoiseParams> = {};
      const l = partialNum(ctx, `${path}.denoise.luma`, v.denoise.luma, 0, 1);
      const c = partialNum(ctx, `${path}.denoise.chroma`, v.denoise.chroma, 0, 1);
      const r = partialNum(ctx, `${path}.denoise.radius`, v.denoise.radius, 0.5, 3);
      if (l !== undefined) d.luma = l;
      if (c !== undefined) d.chroma = c;
      if (r !== undefined) d.radius = r;
      out.denoise = d;
    }
  }
  if (v.noise !== undefined) {
    if (!isRecord(v.noise)) ctx.err(`${path}.noise: ожидался объект`);
    else {
      const n: Partial<NoiseParams> = {};
      const la = partialNum(ctx, `${path}.noise.lumaAmount`, v.noise.lumaAmount, 0, 0.5);
      const ca = partialNum(ctx, `${path}.noise.chromaAmount`, v.noise.chromaAmount, 0, 0.5);
      const sz = partialNum(ctx, `${path}.noise.size`, v.noise.size, 1, 3);
      const ll = partialNum(ctx, `${path}.noise.lowLightBoost`, v.noise.lowLightBoost, 0, 4);
      if (v.noise.model !== undefined) {
        if (typeof v.noise.model === 'string' && (NOISE_MODELS as string[]).includes(v.noise.model)) {
          n.model = v.noise.model as NoiseModel;
        } else ctx.err(`${path}.noise.model: допустимы ${NOISE_MODELS.join(', ')}`);
      }
      if (v.noise.temporal !== undefined) n.temporal = bool(ctx, `${path}.noise.temporal`, v.noise.temporal, true);
      if (la !== undefined) n.lumaAmount = la;
      if (ca !== undefined) n.chromaAmount = ca;
      if (sz !== undefined) n.size = sz;
      if (ll !== undefined) n.lowLightBoost = ll;
      out.noise = n;
    }
  }
  if (v.character !== undefined) {
    if (!isRecord(v.character)) ctx.err(`${path}.character: ожидался объект`);
    else {
      const ch: Partial<CharacterParams> = {};
      const vg = partialNum(ctx, `${path}.character.vignetting`, v.character.vignetting, 0, 1);
      const ha = partialNum(ctx, `${path}.character.halation`, v.character.halation, 0, 1);
      if (vg !== undefined) ch.vignetting = vg;
      if (ha !== undefined) ch.halation = ha;
      if (v.character.notes !== undefined) ch.notes = stringArray(ctx, `${path}.character.notes`, v.character.notes);
      out.character = ch;
    }
  }
  return out;
}

/* ---------- Публичные валидаторы ---------- */

export function validateCameraProfile(raw: unknown): ValidationResult<CameraProfile> {
  const ctx = new Ctx();
  if (!isRecord(raw)) return { ok: false, errors: ['Профиль камеры должен быть JSON-объектом'] };

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    ctx.err(`schemaVersion: ожидалось ${SCHEMA_VERSION}, получено ${JSON.stringify(raw.schemaVersion)}`);
  }
  const id = requiredString(ctx, 'id', raw.id);
  if (id && !/^[\w-]+\/[\w-]+$/.test(id)) {
    ctx.warn('id: рекомендуется форма «производитель/модель», например «apple/iphone-5»');
  }
  const version = typeof raw.version === 'string' && raw.version ? raw.version : '0.0.0';
  if (typeof raw.version !== 'string') ctx.warn('version: строка semver не указана');
  const device = validateDevice(ctx, 'device', raw.device);
  const calibrationRequired = bool(ctx, 'calibrationRequired', raw.calibrationRequired, true);
  if (!calibrationRequired) {
    ctx.warn('calibrationRequired=false: убедитесь, что параметры подтверждены измерениями');
  }

  const conditions: Partial<Record<ConditionKey, ConditionOverrides>> = {};
  if (raw.conditions !== undefined) {
    if (!isRecord(raw.conditions)) ctx.err('conditions: ожидался объект');
    else {
      for (const [key, value] of Object.entries(raw.conditions)) {
        if (!(CONDITION_KEYS as string[]).includes(key)) {
          ctx.err(`conditions.${key}: неизвестное условие (допустимы ${CONDITION_KEYS.join(', ')})`);
          continue;
        }
        conditions[key as ConditionKey] = validateCondition(ctx, `conditions.${key}`, value);
      }
    }
  }

  const profile: CameraProfile = {
    schemaVersion: SCHEMA_VERSION,
    id,
    version,
    device,
    calibrationRequired,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    color: validateColor(ctx, raw.color),
    tone: validateTone(ctx, raw.tone),
    sharpen: validateSharpen(ctx, raw.sharpen),
    denoise: validateDenoise(ctx, raw.denoise),
    noise: validateNoise(ctx, raw.noise),
    character: validateCharacter(ctx, raw.character),
    conditions,
  };

  if (ctx.errors.length) return { ok: false, errors: ctx.errors };
  return { ok: true, value: profile, warnings: ctx.warnings };
}

export function validateSourceProfile(raw: unknown): ValidationResult<SourceDeviceProfile> {
  const ctx = new Ctx();
  if (!isRecord(raw)) return { ok: false, errors: ['Профиль исходного устройства должен быть JSON-объектом'] };

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    ctx.err(`schemaVersion: ожидалось ${SCHEMA_VERSION}, получено ${JSON.stringify(raw.schemaVersion)}`);
  }
  const id = requiredString(ctx, 'id', raw.id);
  const version = typeof raw.version === 'string' && raw.version ? raw.version : '0.0.0';
  const device = validateDevice(ctx, 'device', raw.device);

  const match = isRecord(raw.metadataMatch) ? raw.metadataMatch : {};
  if (raw.metadataMatch !== undefined && !isRecord(raw.metadataMatch)) {
    ctx.err('metadataMatch: ожидался объект');
  }

  const ic = isRecord(raw.inputCharacter) ? raw.inputCharacter : {};
  if (raw.inputCharacter === undefined) ctx.warn('inputCharacter: блок отсутствует, принят нейтральный');
  else if (!isRecord(raw.inputCharacter)) ctx.err('inputCharacter: ожидался объект');

  const inputCharacter: InputCharacter = {
    exposureBias: num(ctx, 'inputCharacter.exposureBias', ic.exposureBias, 0, -4, 4),
    contrast: num(ctx, 'inputCharacter.contrast', ic.contrast, 1, 0.5, 2),
    saturation: num(ctx, 'inputCharacter.saturation', ic.saturation, 1, 0.5, 2),
    denoiseApplied: num(ctx, 'inputCharacter.denoiseApplied', ic.denoiseApplied, 0, 0, 1),
    sharpeningApplied: num(ctx, 'inputCharacter.sharpeningApplied', ic.sharpeningApplied, 0, 0, 1),
    highlightRolloff: num(ctx, 'inputCharacter.highlightRolloff', ic.highlightRolloff, 0, 0, 1),
  };

  const profile: SourceDeviceProfile = {
    schemaVersion: SCHEMA_VERSION,
    id,
    version,
    device,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    metadataMatch: {
      ...(typeof match.cameraMake === 'string' ? { cameraMake: match.cameraMake } : {}),
      ...(typeof match.cameraModel === 'string' ? { cameraModel: match.cameraModel } : {}),
    },
    inputCharacter,
  };

  if (ctx.errors.length) return { ok: false, errors: ctx.errors };
  return { ok: true, value: profile, warnings: ctx.warnings };
}
