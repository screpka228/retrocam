import { describe, expect, it } from 'vitest';
import { buildCurveLUT, packUniforms } from '@retrocam/camera-engine';
import { resolvePipelineParams, validateCameraProfile, validateSourceProfile } from '@retrocam/profile-system';
import { DEFAULT_OVERRIDES, type Overrides } from '@retrocam/shared';
import { readFile } from 'node:fs/promises';

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));

const loadProfile = async () => {
  const result = validateCameraProfile(await readJson('profiles/apple/iphone-5/profile.json'));
  if (!result.ok) throw new Error(result.errors.join('; '));
  return result.value;
};

describe('buildCurveLUT', () => {
  it('линейная кривая даёт равенство входа и выхода', () => {
    const lut = buildCurveLUT([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ]);
    for (const i of [0, 64, 128, 192, 255]) {
      expect(lut[i * 4]).toBe(i);
    }
  });

  it('интерполирует между точками', () => {
    const lut = buildCurveLUT([
      { x: 0, y: 0 },
      { x: 0.5, y: 0.25 },
      { x: 1, y: 1 },
    ]);
    // x = 0.25 → между (0,0) и (0.5,0.25): y = 0.125 → 32
    expect(lut[Math.round(0.25 * 255) * 4]).toBeCloseTo(32, -1);
    // x = 0.5 → около 0.25 → 64 (±1 из-за дискретизации)
    expect(Math.abs(lut[128 * 4] - 64)).toBeLessThanOrEqual(1);
  });

  it('значения монотонны и в пределах 0..255', () => {
    const lut = buildCurveLUT([
      { x: 0, y: 0 },
      { x: 0.25, y: 0.22 },
      { x: 0.5, y: 0.52 },
      { x: 0.75, y: 0.8 },
      { x: 1, y: 1 },
    ]);
    for (let i = 1; i < 256; i++) {
      expect(lut[i * 4]).toBeGreaterThanOrEqual(lut[(i - 1) * 4] - 1);
    }
    expect(lut[0]).toBe(0);
    expect(lut[255 * 4]).toBe(255);
    expect(lut[3]).toBe(255); // альфа
  });
});

describe('packUniforms', () => {
  it('сводит профиль, нормализацию и правки в uniform-ы', async () => {
    const profile = await loadProfile();
    const source = validateSourceProfile(await readJson('profiles/source-devices/iphone-13.json'));
    expect(source.ok).toBe(true);
    if (!source.ok) return;

    const overrides: Overrides = { ...DEFAULT_OVERRIDES, exposure: 1 };
    const plan = resolvePipelineParams({
      profile,
      source: source.value,
      conditions: [{ condition: 'night', weight: 1 }],
      overrides,
    });
    const u = packUniforms(plan);

    // Экспозиция: база −0.1 + правка +1 − нормализация 0.1
    expect(u.exposure).toBeCloseTo(0.8, 6);
    // Контраст: ночной профиль × контраст источника
    expect(u.contrast).toBeCloseTo(1.02 * (1 / 1.06), 6);
    // Насыщенность: ночной профиль × нормализация (источник более насыщенный)
    expect(u.saturation).toBeCloseTo(0.82 * (1 / 1.1), 6);
    // Возврат светов источника добавлен к светам профиля
    expect(u.highlights).toBeCloseTo(-0.15 + 0.35 * 0.55, 6);
    // Резкость снижена из-за исходной резкости источника
    expect(u.sharpAmount).toBeCloseTo(0.55 * (1 - 0.5 * 0.65), 6);
    expect(u.curve).toBeInstanceOf(Uint8Array);
    expect(u.curve).toHaveLength(256 * 4);
    expect(u.matrix).toBeInstanceOf(Float32Array);
    expect(u.matrix).toHaveLength(9);
  });

  it('без источника нормализация нейтральна', async () => {
    const profile = await loadProfile();
    const plan = resolvePipelineParams({ profile, overrides: DEFAULT_OVERRIDES });
    const u = packUniforms(plan);
    expect(u.exposure).toBeCloseTo(plan.tone.exposureBias, 6);
    expect(u.contrast).toBeCloseTo(profile.tone.contrast, 6);
    expect(u.saturation).toBeCloseTo(profile.color.saturation, 6);
    expect(u.sharpAmount).toBeCloseTo(profile.sharpen.amount, 6);
    expect(u.highlights).toBeCloseTo(profile.tone.highlights, 6);
  });

  it('крайние правки не выходят за границы', async () => {
    const profile = await loadProfile();
    const plan = resolvePipelineParams({
      profile,
      overrides: { exposure: 2, whiteBalance: 100, sharpness: 100, denoise: 100, grain: 100 },
    });
    const u = packUniforms(plan);
    expect(u.saturation).toBeLessThanOrEqual(2);
    expect(u.denoiseLuma).toBeLessThanOrEqual(1);
    expect(u.noiseLuma).toBeLessThanOrEqual(0.5);
    expect(u.temp).toBeLessThanOrEqual(1);
  });
});
