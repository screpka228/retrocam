import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  buildRegistry,
  matchSourceByMetadata,
  normalizeConditions,
  resolvePipelineParams,
  validateCameraProfile,
  validateSourceProfile,
} from '@retrocam/profile-system';
import { DEFAULT_OVERRIDES, type Overrides } from '@retrocam/shared';

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));

describe('валидация профилей', () => {
  it('профиль iPhone 5 валиден', async () => {
    const raw = await readJson('profiles/apple/iphone-5/profile.json');
    const result = validateCameraProfile(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.id).toBe('apple/iphone-5');
      expect(result.value.device.brand).toBe('Apple');
      expect(result.value.calibrationRequired).toBe(true);
      expect(result.value.tone.curve.length).toBeGreaterThanOrEqual(2);
      expect(result.value.noise.model).toBe('gaussian');
      expect(result.value.conditions.night?.noise?.size).toBe(1.5);
      expect(result.warnings).toEqual([]);
    }
  });

  it('профиль Galaxy S8 валиден', async () => {
    const raw = await readJson('profiles/samsung/galaxy-s8/profile.json');
    const result = validateCameraProfile(raw);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.id).toBe('samsung/galaxy-s8');
      expect(result.value.device.year).toBe(2017);
      expect(result.value.character.notes.length).toBeGreaterThan(0);
    }
  });

  it('профили исходных устройств валидны', async () => {
    for (const path of [
      'profiles/source-devices/iphone-13.json',
      'profiles/source-devices/galaxy-s25-ultra.json',
    ]) {
      const raw = await readJson(path);
      const result = validateSourceProfile(raw);
      expect(result.ok, `${path}: ${result.ok ? '' : result.errors.join('; ')}`).toBe(true);
    }
  });

  it('отклоняет профиль без id и device', () => {
    const result = validateCameraProfile({ schemaVersion: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(' ')).toContain('id');
      expect(result.errors.join(' ')).toContain('device');
    }
  });

  it('отклоняет неизвестное условие и неверную модель шума', () => {
    const result = validateCameraProfile({
      schemaVersion: 1,
      id: 'test/x',
      device: { brand: 'T', model: 'X' },
      noise: { model: 'poisson' },
      conditions: { underwater: {} },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const text = result.errors.join(' ');
      expect(text).toContain('noise.model');
      expect(text).toContain('conditions.underwater');
    }
  });

  it('обрезает вышедшие за диапазон значения с предупреждением', () => {
    const result = validateCameraProfile({
      schemaVersion: 1,
      id: 'test/x',
      device: { brand: 'T', model: 'X', year: 2000, camera: 'rear' },
      color: { saturation: 5 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.color.saturation).toBe(2);
      expect(result.warnings.join(' ')).toContain('saturation');
    }
  });

  it('не принимает неправильный schemaVersion', () => {
    const result = validateCameraProfile({ schemaVersion: 2, id: 'test/x', device: { brand: 'T', model: 'X' } });
    expect(result.ok).toBe(false);
  });
});

describe('resolvePipelineParams', () => {
  const loadProfile = async () => {
    const raw = await readJson('profiles/apple/iphone-5/profile.json');
    const result = validateCameraProfile(raw);
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.value;
  };

  it('условие «auto» возвращает базовые параметры профиля', async () => {
    const profile = await loadProfile();
    const plan = resolvePipelineParams({ profile, overrides: DEFAULT_OVERRIDES });
    expect(plan.tone.exposureBias).toBeCloseTo(-0.1, 6);
    expect(plan.tone.highlights).toBeCloseTo(-0.25, 6);
    expect(plan.meta.scene).toBe('auto');
    expect(plan.meta.calibrationRequired).toBe(true);
    expect(plan.meta.warnings.join(' ')).toContain('калибровк');
  });

  it('условие «night» применяет ночные переопределения', async () => {
    const profile = await loadProfile();
    const plan = resolvePipelineParams({
      profile,
      conditions: [{ condition: 'night', weight: 1 }],
      overrides: DEFAULT_OVERRIDES,
    });
    expect(plan.denoise.luma).toBeCloseTo(0.55, 6);
    expect(plan.noise.size).toBeCloseTo(1.5, 6);
    expect(plan.color.saturation).toBeCloseTo(0.82, 6);
    expect(plan.sharpen.amount).toBeCloseTo(0.55, 6);
    expect(plan.meta.scene).toBe('night');
  });

  it('смесь условий взвешенно усредняет параметры', async () => {
    const profile = await loadProfile();
    const plan = resolvePipelineParams({
      profile,
      conditions: [
        { condition: 'day', weight: 1 },
        { condition: 'night', weight: 1 },
      ],
      overrides: DEFAULT_OVERRIDES,
    });
    // day.highlights = -0.3, night.highlights = -0.15 → среднее -0.225
    expect(plan.tone.highlights).toBeCloseTo(-0.225, 6);
    expect(plan.meta.scene).toBe('auto'); // смесь — без одиночного режима
    expect(plan.meta.conditionMix).toHaveLength(2);
  });

  it('правки пользователя применяются поверх профиля', async () => {
    const profile = await loadProfile();
    const overrides: Overrides = {
      ...DEFAULT_OVERRIDES,
      exposure: 1,
      whiteBalance: 75,
      sharpness: 100,
      denoise: 100,
      grain: 100,
    };
    const plan = resolvePipelineParams({ profile, overrides });
    expect(plan.tone.exposureBias).toBeCloseTo(0.9, 6); // -0.1 + 1
    expect(plan.color.temperatureShift).toBeCloseTo(0.08 + 0.5, 6);
    expect(plan.sharpen.amount).toBeCloseTo(0.75 * 2, 6);
    expect(plan.denoise.luma).toBeCloseTo(0.35 * 2, 6);
    expect(plan.noise.lumaAmount).toBeCloseTo(0.045 * 2, 6);
  });

  it('нормализация исходника вычисляется из профиля источника', async () => {
    const profile = await loadProfile();
    const rawSource = await readJson('profiles/source-devices/iphone-13.json');
    const sourceResult = validateSourceProfile(rawSource);
    expect(sourceResult.ok).toBe(true);
    if (!sourceResult.ok) return;

    const plan = resolvePipelineParams({ profile, source: sourceResult.value, overrides: DEFAULT_OVERRIDES });
    expect(plan.normalization.exposureCompensation).toBeCloseTo(-0.1, 6);
    expect(plan.normalization.contrastFactor).toBeCloseTo(1 / 1.06, 6);
    expect(plan.normalization.processedLevel).toBeCloseTo(0.7, 6);
    expect(plan.normalization.sourceSharpening).toBeCloseTo(0.65, 6);
    expect(plan.meta.sourceId).toBe('apple/iphone-13');

    const noSource = resolvePipelineParams({ profile, overrides: DEFAULT_OVERRIDES });
    expect(noSource.normalization.processedLevel).toBe(0);
    expect(noSource.meta.warnings.join(' ')).toContain('нормализация');
  });
});

describe('реестр и сопоставление источников', () => {
  it('собирает реестр из файлов профилей и ловит дубликаты', async () => {
    const [i5, s8, i13, s25] = await Promise.all([
      readJson('profiles/apple/iphone-5/profile.json'),
      readJson('profiles/samsung/galaxy-s8/profile.json'),
      readJson('profiles/source-devices/iphone-13.json'),
      readJson('profiles/source-devices/galaxy-s25-ultra.json'),
    ]);
    const registry = buildRegistry({ cameras: [i5, s8], sources: [i13, s25] });
    expect(registry.cameras).toHaveLength(2);
    expect(registry.sources).toHaveLength(2);
    expect(registry.errors).toEqual([]);

    const dup = buildRegistry({ cameras: [i5, i5], sources: [] });
    expect(dup.errors.join(' ')).toContain('дубликат');
  });

  it('подбирает источник по метаданным', async () => {
    const raw = await readJson('profiles/source-devices/iphone-13.json');
    const result = validateSourceProfile(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const sources = [result.value];

    expect(matchSourceByMetadata(sources, 'Apple', 'iPhone 13')?.id).toBe('apple/iphone-13');
    expect(matchSourceByMetadata(sources, 'Apple', 'iPhone 13 Pro')?.id).toBe('apple/iphone-13');
    expect(matchSourceByMetadata(sources, null, 'iPhone 13')?.id).toBe('apple/iphone-13');
    expect(matchSourceByMetadata(sources, 'Google', 'Pixel 8')).toBeNull();
    expect(matchSourceByMetadata(sources, null, null)).toBeNull();
  });

  it('нормализует веса условий', () => {
    expect(normalizeConditions()).toEqual([{ condition: 'auto', weight: 1 }]);
    const normalized = normalizeConditions([
      { condition: 'day', weight: 2 },
      { condition: 'night', weight: 2 },
      { condition: 'indoor', weight: 0 },
    ]);
    expect(normalized).toHaveLength(2);
    expect(normalized.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 6);
  });
});
