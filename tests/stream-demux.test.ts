import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parseAudioSpecificConfig, StreamDemux, type DemuxSample } from '@retrocam/video-processing';

async function drain(path: string): Promise<{ samples: DemuxSample[]; demux: StreamDemux }> {
  const bytes = await readFile(path);
  const blob = new Blob([new Uint8Array(bytes)]);
  const demux = await StreamDemux.open(blob);
  const samples: DemuxSample[] = [];
  const collect = (): void => {
    for (let s = demux.take(); s; s = demux.take()) samples.push(s);
  };
  let guard = 0;
  while (guard++ < 10_000) {
    collect();
    if (demux.exhausted) break;
    await demux.pump();
  }
  demux.finish();
  collect();
  return { samples, demux };
}

describe('StreamDemux', () => {
  it('выдаёт видеосемплы MP4 с moov в конце', async () => {
    const { samples, demux } = await drain('tests/fixtures/sample-audio.mp4');

    expect(demux.info.video.codec).toMatch(/^avc1\./);
    expect(demux.info.video.description).not.toBeNull();
    expect(demux.info.video.description!.length).toBeGreaterThan(4);
    expect(demux.info.video.width).toBe(320);
    expect(demux.info.video.height).toBe(240);
    expect(demux.info.video.totalSamples).toBe(48);

    const video = samples.filter((s) => s.kind === 'video');
    expect(video).toHaveLength(48);
    // первый кадр по presentation-таймлайну (учтён edit list из elst)
    expect(video[0].timestampUs).toBe(0);
    expect(video[0].isKey).toBe(true);
    expect(video[47].timestampUs).toBeLessThan(2_100_000);
    // выдача идёт в порядке декодирования (DTS), поэтому presentation-метки
    // проверяем на отсортированной копии — с B-кадрами они не убывают по порядку
    const presentation = video.map((s) => s.timestampUs).sort((a, b) => a - b);
    for (let i = 1; i < presentation.length; i++) {
      expect(presentation[i]).toBeGreaterThanOrEqual(presentation[i - 1]);
    }
    expect(presentation[0]).toBeGreaterThanOrEqual(0);
    expect(video.every((s) => s.data.length > 0)).toBe(true);
  });

  it('распознаёт аудиодорожку AAC (faststart-вариант)', async () => {
    const { samples, demux } = await drain('tests/fixtures/sample-audio-faststart.mp4');

    expect(demux.info.audio).not.toBeNull();
    const audio = demux.info.audio!;
    expect(audio.codec).toBe('mp4a.40.2');
    expect(audio.description.length).toBeGreaterThanOrEqual(2);
    expect([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]).toContain(audio.sampleRate);
    expect(audio.channels).toBeGreaterThanOrEqual(1);
    expect(audio.totalSamples).toBeGreaterThan(0);

    const audioSamples = samples.filter((s) => s.kind === 'audio');
    expect(audioSamples.length).toBeGreaterThan(0);
    expect(audioSamples[0].data.length).toBeGreaterThan(0);

    const video = samples.filter((s) => s.kind === 'video');
    expect(video).toHaveLength(48);
    expect(demux.info.video.codec).toMatch(/^avc1\./);
  });

  it('файл без звука даёт audio = null', async () => {
    const { demux, samples } = await drain('tests/fixtures/sample.mp4');
    expect(demux.info.audio).toBeNull();
    expect(samples.filter((s) => s.kind === 'audio')).toHaveLength(0);
    expect(samples.filter((s) => s.kind === 'video').length).toBeGreaterThan(0);
  });

  it('первый видеосемпл — валидный AVCC (длины NAL, есть IDR)', async () => {
    const { samples } = await drain('tests/fixtures/sample-audio.mp4');
    const first = samples.find((s) => s.kind === 'video' && s.isKey)!;
    expect(first).toBeDefined();
    const data = first.data;
    let pos = 0;
    const nalTypes: number[] = [];
    while (pos + 4 <= data.length) {
      const len = new DataView(data.buffer, data.byteOffset + pos, 4).getUint32(0);
      expect(len).toBeGreaterThan(0);
      expect(pos + 4 + len).toBeLessThanOrEqual(data.length);
      nalTypes.push(data[pos + 4]! & 0x1f);
      pos += 4 + len;
    }
    expect(pos).toBe(data.length); // длины сходятся с размером семпла
    expect(nalTypes).toContain(5); // IDR — ключевой кадр
  });

  it('большой файл: mdat больше чанка докачивается по частям', async () => {
    const { samples, demux } = await drain('tests/fixtures/sample-big.mp4');
    expect(demux.info.audio).not.toBeNull();
    const video = samples.filter((s) => s.kind === 'video');
    expect(video).toHaveLength(390); // 13 с × 30 к/с
    // общий объём семплов превышает размер чанка (6 МБ) — данные шли порциями
    const bytes = samples.reduce((n, s) => n + s.data.byteLength, 0);
    expect(bytes).toBeGreaterThan(6 * 1024 * 1024);
    expect(video[0]!.timestampUs).toBe(0);
    expect(video[0]!.isKey).toBe(true);
  });

  it('читает поворот из tkhd (конвенция ffmpeg)', async () => {
    // ffmpeg -display_rotation 90 пишет матрицу, которую он сам читает как
    // «rotation of 90» (против часовой), а наша конвенция — по часовой:
    // CCW 90 ≡ CW 270. mp4-muxer пишет матрицу в тех же единицах.
    const a = await drain('tests/fixtures/sample-rotate.mp4');
    expect(a.demux.info.rotation).toBe(270);
    expect(a.samples.filter((s) => s.kind === 'video').length).toBeGreaterThan(0);

    const b = await drain('tests/fixtures/sample-rotate270.mp4');
    expect(b.demux.info.rotation).toBe(90);
  });
});

describe('parseAudioSpecificConfig', () => {
  it('разбирает частоту и каналы', () => {
    // 00010 0100 0010 0000 → AOT=2, freqIndex=4 (44100), channels=2
    const result = parseAudioSpecificConfig(new Uint8Array([0x12, 0x10]));
    expect(result.sampleRate).toBe(44100);
    expect(result.channels).toBe(2);
  });

  it('явная частота (индекс 0xF)', () => {
    // AOT=2, freqIndex=1111 (явная частота), freq=44100, channels=1
    const bytes = new Uint8Array([0x17, 0x80, 0x56, 0x22, 0x08]);
    const result = parseAudioSpecificConfig(bytes);
    expect(result.sampleRate).toBe(44100);
    expect(result.channels).toBe(1);
  });
});
