/**
 * GLSL ES 3.00 для предпросмотра.
 *
 * Один проход, независимые стадии в фиксированном порядке:
 * шумоподавление → резкость → экспозиция/нормализация → гамма →
 * света/тени → чёрная/белая точка → контраст → кривая → цвет →
 * гало → виньетка → шум сенсора.
 *
 * Все приближения омментированы; это эмуляция характера камеры,
 * а не физически точная модель сенсора.
 */

export const VERTEX_SHADER = `#version 300 es
in vec2 aPos;
out vec2 vUv;

void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 outColor;

uniform sampler2D uVideo;   // кадр источника
uniform sampler2D uCurve;   // LUL тональной кривой, 256×1 RGBA
uniform vec2 uTexel;        // 1 / размер кадра
uniform float uSeed;        // зерно для временного шума

uniform float uExposure;
uniform float uGamma;
uniform float uContrast;
uniform float uBlack;
uniform float uWhite;
uniform float uHighlights;
uniform float uShadows;

uniform float uTemp;
uniform float uTint;
uniform float uSaturation;
uniform float uVibrance;
uniform mat3 uMatrix;

uniform float uSharpAmount;
uniform float uSharpRadius;
uniform float uSharpThreshold;
uniform float uDenoiseLuma;
uniform float uDenoiseChroma;
uniform float uDenoiseRadius;

uniform float uNoiseLuma;
uniform float uNoiseChroma;
uniform float uNoiseSize;
uniform float uNoiseTemporal;
uniform float uNoiseLowLight;

uniform float uVignette;
uniform float uHalation;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float hash12(vec2 p, float seed) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031 + seed * 0.0713);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Размытие 9 точек (крест + диагонали) в радиусе radius пикселей
vec3 blur9(vec2 uv, float radius) {
  vec2 o = uTexel * max(radius, 0.25);
  vec3 s = texture(uVideo, uv).rgb * 4.0;
  s += texture(uVideo, uv + vec2(o.x, 0.0)).rgb;
  s += texture(uVideo, uv - vec2(o.x, 0.0)).rgb;
  s += texture(uVideo, uv + vec2(0.0, o.y)).rgb;
  s += texture(uVideo, uv - vec2(0.0, o.y)).rgb;
  s += texture(uVideo, uv + o * 0.7071).rgb;
  s += texture(uVideo, uv - o * 0.7071).rgb;
  s += texture(uVideo, uv + vec2(o.x, -o.y) * 0.7071).rgb;
  s += texture(uVideo, uv + vec2(-o.x, o.y) * 0.7071).rgb;
  return s / 12.0;
}

void main() {
  vec3 c = texture(uVideo, vUv).rgb;

  // --- 1. Шумоподавление: смешение яркости и цветности с размытым кадром
  vec3 blurredD = blur9(vUv, uDenoiseRadius);
  float lb = luma(blurredD);
  float l = luma(c);
  vec3 chroma = c - vec3(l);
  vec3 blurChroma = blurredD - vec3(lb);
  l = mix(l, lb, uDenoiseLuma);
  chroma = mix(chroma, blurChroma, uDenoiseChroma);
  c = clamp(vec3(l) + chroma, 0.0, 1.0);

  // --- 2. Резкость (нерезкое маскирование по яркости, порог из профиля)
  vec3 blurredS = blur9(vUv, uSharpRadius);
  float hi = luma(c) - luma(blurredS);
  float amt = abs(hi) > uSharpThreshold ? uSharpAmount : 0.0;
  c = clamp(c + vec3(hi * amt), 0.0, 1.0);

  // --- 3. Экспозиция: профиль + правки + нормализация исходника
  c *= exp2(uExposure);

  // --- 4. Света/тени: маски по яркости. Приглушение/углубление — затемнение,
  //     растяжение/осветление — подъём.
  float lm = luma(c);
  float hiM = smoothstep(0.5, 1.0, lm);
  float shM = 1.0 - smoothstep(0.0, 0.5, lm);
  if (uHighlights < 0.0) c = mix(c, c * 0.55, hiM * min(1.0, -uHighlights));
  else if (uHighlights > 0.0) c = mix(c, c + (1.0 - c) * 0.4, hiM * uHighlights);
  if (uShadows > 0.0) c = mix(c, c * 0.6, shM * min(1.0, uShadows));
  else if (uShadows < 0.0) c = mix(c, c * 0.55 + 0.25, shM * min(1.0, -uShadows));

  // --- 5. Гамма (гамма > 1 — светлее)
  c = pow(max(c, 0.0), vec3(1.0 / max(uGamma, 0.05)));

  // --- 6. Чёрная/белая точка
  c = (c - uBlack) / max(uWhite - uBlack, 0.05);

  // --- 7. Контраст профиля (опора 0.5)
  c = (c - 0.5) * uContrast + 0.5;
  c = clamp(c, 0.0, 1.0);

  // --- 8. Тональная кривая профиля
  c = vec3(
    texture(uCurve, vec2(c.r, 0.5)).r,
    texture(uCurve, vec2(c.g, 0.5)).g,
    texture(uCurve, vec2(c.b, 0.5)).b
  );

  // --- 9. Цвет: температура/оттенок, матрица, насыщенность/вибранс
  c.r *= 1.0 + uTemp * 0.18;
  c.g *= 1.0 + uTint * 0.09;
  c.b *= 1.0 - uTemp * 0.18;
  c = clamp(uMatrix * c, 0.0, 1.0);
  float l0 = luma(c);
  float maxc = max(c.r, max(c.g, c.b));
  float minc = min(c.r, min(c.g, c.b));
  float satLevel = maxc - minc;
  c = mix(vec3(l0), c, uSaturation);
  // Вибранс сильнее действует на малонасыщенные цвета
  c += (c - l0) * uVibrance * (1.0 - clamp(satLevel * 2.0, 0.0, 1.0)) * 0.6;
  c = clamp(c, 0.0, 1.0);

  // --- 10. Гало (halation): тёплое свечение вокруг ярких участков
  if (uHalation > 0.001) {
    float glow = smoothstep(0.7, 1.0, luma(blurredS));
    c = clamp(c + vec3(1.0, 0.5, 0.25) * glow * uHalation * 0.35, 0.0, 1.0);
  }

  // --- 11. Виньетка: затемнение к краям
  if (uVignette > 0.001) {
    vec2 d = vUv - 0.5;
    float dist = dot(d, d) * 4.0; // 0 в центре, ~1 у углов
    c *= 1.0 - uVignette * clamp(dist, 0.0, 1.0) * 0.65;
  }

  // --- 12. Шум сенсора: зерно по яркости + цветовой шум, усиление в темноте
  if (uNoiseLuma > 0.0 || uNoiseChroma > 0.0) {
    float lum = luma(c);
    float gain = mix(uNoiseLowLight, 1.0, smoothstep(0.0, 0.55, lum));
    float seed = uNoiseTemporal > 0.5 ? uSeed : 0.0;
    vec2 np = floor(gl_FragCoord.xy / max(uNoiseSize, 1.0));
    float n1 = hash12(np, seed) - 0.5;
    float n2 = hash12(np + 17.0, seed + 3.1) - 0.5;
    float n3 = hash12(np + 53.0, seed + 7.7) - 0.5;
    c += vec3(n1) * uNoiseLuma * gain;
    c += vec3(n2, n3, -n2) * uNoiseChroma * 0.6 * gain;
  }

  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;
