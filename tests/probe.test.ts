import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { containerLabel, probeVideoFile } from '@retrocam/video-processing';

async function fixture(name: string): Promise<Blob> {
  const data = await readFile(`tests/fixtures/${name}`);
  return new Blob([data]);
}

describe('probeVideoFile', () => {
  it('читает дорожки MP4: длительность, разрешение, FPS, кодек', async () => {
    const probe = await probeVideoFile(await fixture('sample.mp4'));
    expect(probe.container).toBe('iso');
    expect(probe.durationSec).toBeCloseTo(2, 1);
    expect(probe.width).toBe(320);
    expect(probe.height).toBe(240);
    expect(probe.fps).toBeCloseTo(24, 1);
    expect(probe.codec).toMatch(/^avc1/);
    expect(probe.hasAudio).toBe(false);
  });

  it('извлекает метаданные камеры из udta MOV (©mak/©mod/©swr)', async () => {
    const probe = await probeVideoFile(await fixture('sample.mov'));
    expect(probe.container).toBe('iso');
    expect(probe.brand?.trim()).toBe('qt');
    expect(probe.make).toBe('Apple');
    expect(probe.model).toBe('iPhone 13');
    expect(probe.software).toBe('Lavf63.16.100');
  });

  it('не находит камеру там, где её нет, и не падает на мусоре', async () => {
    const probe = await probeVideoFile(await fixture('sample.mp4'));
    expect(probe.make).toBeUndefined();
    expect(probe.model).toBeUndefined();
  });

  it('не падает на произвольных байтах', async () => {
    const probe = await probeVideoFile(new Blob([new Uint8Array(64)]));
    expect(probe.container).toBe('unknown');
    expect(probe.durationSec).toBeNull();
  });

  it('containerLabel отдаёт читаемое имя контейнера', async () => {
    const probe = await probeVideoFile(await fixture('sample.mov'));
    expect(containerLabel(probe, 'video.mov')).toBe('QuickTime (MOV)');
    expect(containerLabel({ container: 'matroska', brand: null }, 'a.webm')).toBe('WebM / Matroska');
  });
});
