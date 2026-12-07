import { FRAGMENT_SHADER, VERTEX_SHADER } from './shaders';
import type { PackedUniforms } from './uniforms';

/**
 * Рендерер предпросмотра на WebGL2: обновляет текстуру из <video>
 * и рисует кадр с планом обработки. Отказ от WebGL2 — честный error
 * (вызывающая сторона оставляет исходное видео без обработки).
 */
export class PreviewRenderer {
  readonly ok: boolean;
  readonly error: string | null;

  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private videoTexture: WebGLTexture | null = null;
  private curveTexture: WebGLTexture | null = null;
  private locations = new Map<string, WebGLUniformLocation | null>();
  private quad: WebGLBuffer | null = null;
  private lastCurve: Uint8Array | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      this.ok = false;
      this.error = 'Браузер не поддерживает WebGL2 — предпросмотр показывает исходное видео без обработки.';
      return;
    }
    this.gl = gl;
    try {
      this.program = this.createProgram(VERTEX_SHADER, FRAGMENT_SHADER);
      this.quad = this.createQuad();
      this.videoTexture = this.createTexture();
      this.curveTexture = this.createTexture();
      this.ok = true;
      this.error = null;
    } catch (err) {
      this.ok = false;
      this.error = `Ошибка инициализации WebGL: ${err instanceof Error ? err.message : String(err)}`;
      this.gl = null;
      this.program = null;
    }
  }

  /** Рисует кадр <video> с заданными uniform'ами. */
  render(video: HTMLVideoElement, u: PackedUniforms, seed: number): void {
    if (video.readyState < 2 || !video.videoWidth) return;
    this.renderSource(video, video.videoWidth, video.videoHeight, u, seed);
  }

  /**
   * Рисует произвольный источник (в т.ч. декодированный VideoFrame при экспорте)
   * с заданными uniform'ами. Ничего не делает, если инициализация не удалась.
   */
  renderSource(
    source: TexImageSource & { readonly width?: number; readonly height?: number },
    width: number,
    height: number,
    u: PackedUniforms,
    seed: number,
  ): void {
    const gl = this.gl;
    const program = this.program;
    if (!gl || !program || !width || !height) return;

    const w = width;
    const h = height;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    gl.viewport(0, 0, w, h);
    gl.useProgram(program);

    // Кадр источника → текстура
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource);
    } catch (err) {
      // Недоступный кадр (например, после потери буфера) — честно сообщаем и не рисуем
      console.warn('texImage2D failed', err);
      return;
    }

    // LUT кривой (обновляем при изменении)
    if (this.lastCurve !== u.curve) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.curveTexture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        256,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        u.curve,
      );
      this.lastCurve = u.curve;
    }

    this.uniform1i('uVideo', 0);
    this.uniform1i('uCurve', 1);
    this.uniform2f('uTexel', 1 / w, 1 / h);
    this.uniform1f('uSeed', seed);

    this.uniform1f('uExposure', u.exposure);
    this.uniform1f('uGamma', u.gamma);
    this.uniform1f('uContrast', u.contrast);
    this.uniform1f('uBlack', u.black);
    this.uniform1f('uWhite', u.white);
    this.uniform1f('uHighlights', u.highlights);
    this.uniform1f('uShadows', u.shadows);

    this.uniform1f('uTemp', u.temp);
    this.uniform1f('uTint', u.tint);
    this.uniform1f('uSaturation', u.saturation);
    this.uniform1f('uVibrance', u.vibrance);
    const mLoc = this.loc('uMatrix');
    if (mLoc) gl.uniformMatrix3fv(mLoc, false, u.matrix);

    this.uniform1f('uSharpAmount', u.sharpAmount);
    this.uniform1f('uSharpRadius', u.sharpRadius);
    this.uniform1f('uSharpThreshold', u.sharpThreshold);
    this.uniform1f('uDenoiseLuma', u.denoiseLuma);
    this.uniform1f('uDenoiseChroma', u.denoiseChroma);
    this.uniform1f('uDenoiseRadius', u.denoiseRadius);

    this.uniform1f('uNoiseLuma', u.noiseLuma);
    this.uniform1f('uNoiseChroma', u.noiseChroma);
    this.uniform1f('uNoiseSize', u.noiseSize);
    this.uniform1f('uNoiseTemporal', u.noiseTemporal);
    this.uniform1f('uNoiseLowLight', u.noiseLowLight);

    this.uniform1f('uVignette', u.vignette);
    this.uniform1f('uHalation', u.halation);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    const aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.videoTexture) gl.deleteTexture(this.videoTexture);
    if (this.curveTexture) gl.deleteTexture(this.curveTexture);
    if (this.quad) gl.deleteBuffer(this.quad);
    if (this.program) gl.deleteProgram(this.program);
    this.gl = null;
    this.program = null;
  }

  /* ---------- внутреннее ---------- */

  private createShader(type: number, source: string): WebGLShader {
    const gl = this.gl!;
    const shader = gl.createShader(type);
    if (!shader) throw new Error('createShader вернул null');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? 'unknown';
      gl.deleteShader(shader);
      throw new Error(`компиляция шейдера: ${log}`);
    }
    return shader;
  }

  private createProgram(vs: string, fs: string): WebGLProgram {
    const gl = this.gl!;
    const v = this.createShader(gl.VERTEX_SHADER, vs);
    const f = this.createShader(gl.FRAGMENT_SHADER, fs);
    const program = gl.createProgram();
    if (!program) throw new Error('createProgram вернул null');
    gl.attachShader(program, v);
    gl.attachShader(program, f);
    gl.linkProgram(program);
    gl.deleteShader(v);
    gl.deleteShader(f);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? 'unknown';
      gl.deleteProgram(program);
      throw new Error(`линковка: ${log}`);
    }
    return program;
  }

  private createQuad(): WebGLBuffer {
    const gl = this.gl!;
    const buf = gl.createBuffer();
    if (!buf) throw new Error('createBuffer вернул null');
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    return buf;
  }

  private createTexture(): WebGLTexture | null {
    const gl = this.gl!;
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private loc(name: string): WebGLUniformLocation | null {
    const gl = this.gl!;
    if (!this.locations.has(name)) {
      this.locations.set(name, gl.getUniformLocation(this.program!, name));
    }
    return this.locations.get(name) ?? null;
  }

  private uniform1f(name: string, v: number): void {
    const loc = this.loc(name);
    if (loc) this.gl!.uniform1f(loc, v);
  }

  private uniform1i(name: string, v: number): void {
    const loc = this.loc(name);
    if (loc) this.gl!.uniform1i(loc, v);
  }

  private uniform2f(name: string, x: number, y: number): void {
    const loc = this.loc(name);
    if (loc) this.gl!.uniform2f(loc, x, y);
  }
}
