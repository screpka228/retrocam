import { describe, expect, it } from 'vitest';
import {
  aggregateFrames,
  analyzeFrame,
  describeScene,
  suggestConditionMix,
} from '@retrocam/camera-engine';

const W = 64;
const H = 48;

/** Кадр сплошного цвета (r, g, b — 0..255). */
function flatFrame(r: number, g: number, b: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return data;
}

/** Кадр с детерминированным «шумом» поверх базового цвета. */
function noisyFrame(r: number, g: number, b: number, amplitude: number, seed = 1): Uint8ClampedArray {
  const data = flatFrame(r, g, b);
  let s = seed;
  for (let i = 0; i < W * H; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const n = ((s % (2 * amplitude + 1)) - amplitude);
    data[i * 4] = r + n;
    data[i * 4 + 1] = g + n;
    data[i * 4 + 2] = b + n;
  }
  return data;
}

describe('analyzeFrame', () => {
  it('яркий кадр даёт высокую освещённость и пересветы', () => {
    const stats = analyzeFrame(flatFrame(250, 250, 250), W, H);
    expect(stats.meanLuma).toBeGreaterThan(0.95);
    expect(stats.highlightClip).toBeGreaterThan(0.9);
    expect(stats.shadowClip).toBe(0);
  });

  it('насыщенный цвет не считается пересветом', () => {
    const pureRed = analyzeFrame(flatFrame(255, 0, 0), W, H);
    expect(pureRed.highlightClip).toBe(0);
    const pureWhite = analyzeFrame(flatFrame(255, 255, 255), W, H);
    expect(pureWhite.highlightClip).toBe(1);
  });

  it('тёмный кадр даёт низкую освещённость и тени', () => {
    const stats = analyzeFrame(flatFrame(5, 5, 5), W, H);
    expect(stats.meanLuma).toBeLessThan(0.05);
    expect(stats.shadowClip).toBeGreaterThan(0.9);
    expect(stats.highlightClip).toBe(0);
  });

  it('шумный кадр даёт больший noiseSigma, чем гладкий', () => {
    const smooth = analyzeFrame(flatFrame(120, 120, 120), W, H);
    const noisy = analyzeFrame(noisyFrame(120, 120, 120, 12), W, H);
    expect(noisy.noiseSigma).toBeGreaterThan(smooth.noiseSigma);
    expect(noisy.noiseSigma).toBeGreaterThan(0.01);
  });

  it('тёплый кадр даёт положительный warmth, холодный — отрицательный', () => {
    expect(analyzeFrame(flatFrame(200, 160, 100), W, H).warmth).toBeGreaterThan(0);
    expect(analyzeFrame(flatFrame(100, 160, 200), W, H).warmth).toBeLessThan(0);
  });

  it('плоский кадр почти без детализации, градиент — с детализацией', () => {
    const flat = analyzeFrame(flatFrame(128, 128, 128), W, H);
    expect(flat.detail).toBeLessThan(1e-6);

    const textured = flatFrame(128, 128, 128);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = (x + y) % 2 === 0 ? 160 : 96;
        const o = (y * W + x) * 4;
        textured[o] = textured[o + 1] = textured[o + 2] = v;
      }
    }
    expect(analyzeFrame(textured, W, H).detail).toBeGreaterThan(0.01);
  });
});

describe('aggregateFrames', () => {
  it('усредняет метрики', () => {
    const a = analyzeFrame(flatFrame(50, 50, 50), W, H);
    const b = analyzeFrame(flatFrame(200, 200, 200), W, H);
    const agg = aggregateFrames([a, b]);
    expect(agg.frames).toBe(2);
    expect(agg.meanLuma).toBeCloseTo((a.meanLuma + b.meanLuma) / 2, 6);
  });

  it('пустая выборка не даёт NaN', () => {
    const agg = aggregateFrames([]);
    expect(agg.frames).toBe(0);
    expect(Number.isFinite(agg.meanLuma)).toBe(true);
  });
});

describe('suggestConditionMix', () => {
  const metricsOf = (data: Uint8ClampedArray) => aggregateFrames([analyzeFrame(data, W, H)]);

  it('очень тёмный кадр → «ночь»', () => {
    const mix = suggestConditionMix(metricsOf(flatFrame(15, 15, 15)));
    const night = mix.find((c) => c.condition === 'night');
    expect(night?.weight).toBeGreaterThanOrEqual(0.9);
  });

  it('яркий кадр без теплоты → «день»', () => {
    const mix = suggestConditionMix(metricsOf(flatFrame(220, 220, 220)));
    const day = mix.find((c) => c.condition === 'day');
    expect(day?.weight).toBeGreaterThanOrEqual(0.9);
  });

  it('тусклый тёплый кадр → заметная доля «помещения»', () => {
    const mix = suggestConditionMix(metricsOf(flatFrame(150, 120, 70)));
    const indoor = mix.find((c) => c.condition === 'indoor');
    expect(indoor?.weight ?? 0).toBeGreaterThan(0.3);
  });

  it('веса нормализованы', () => {
    const mix = suggestConditionMix(metricsOf(noisyFrame(90, 85, 80, 5)));
    const sum = mix.reduce((s, c) => s + c.weight, 0);
    expect(sum).toBeCloseTo(1, 6);
    expect(mix.every((c) => c.weight >= 0)).toBe(true);
  });
});

describe('describeScene', () => {
  it('даёт человекочитаемое резюме', () => {
    const metrics = aggregateFrames([analyzeFrame(flatFrame(15, 15, 15), W, H)]);
    const mix = suggestConditionMix(metrics);
    const d = describeScene(metrics, mix);
    expect(d.light).toBe('Очень темно');
    expect(d.scene).toBe('Ночь');
    expect(d.noise.length).toBeGreaterThan(0);
    expect(d.clipping.length).toBeGreaterThan(0);
    expect(d.whiteBalance.length).toBeGreaterThan(0);
  });
});
