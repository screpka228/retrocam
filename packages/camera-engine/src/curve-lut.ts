import type { CurvePoint } from '@retrocam/shared';

/**
 * Тональная кривая → LUT на 256 значений (RGBA8: rgb = значение).
 * Интерполяция кусочно-линейная по точкам профиля.
 */
export function buildCurveLUT(points: CurvePoint[]): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  const pts = points.length >= 2 ? points : [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ];

  let seg = 0;
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    while (seg < pts.length - 2 && x > pts[seg + 1].x) seg++;
    const a = pts[seg];
    const b = pts[seg + 1];
    const span = b.x - a.x;
    const t = span > 1e-9 ? Math.min(1, Math.max(0, (x - a.x) / span)) : 0;
    const y = a.y + (b.y - a.y) * t;
    const v = Math.round(Math.min(1, Math.max(0, y)) * 255);
    lut[i * 4] = v;
    lut[i * 4 + 1] = v;
    lut[i * 4 + 2] = v;
    lut[i * 4 + 3] = 255;
  }
  return lut;
}
