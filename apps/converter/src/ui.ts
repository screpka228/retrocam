import {
  getState,
  resetOverrides,
  setState,
  setOverrides,
  subscribe,
  type AppState,
  type DeviceOption,
  type Overrides,
  type SceneMode,
} from './state';
import { loadProfiles } from './profiles';

export interface UIHandlers {
  onFileSelected?: (file: File) => void;
  onPlayToggle?: () => void;
  onStop?: () => void;
  onSeek?: (fraction: number) => void;
  onSceneChange?: (mode: SceneMode) => void;
  onTargetChange?: (id: string) => void;
  onOverridesChange?: (overrides: Overrides) => void;
  onReset?: () => void;
  onExport?: () => void;
  onCancelExport?: () => void;
  onCompareToggle?: (on: boolean) => void;
  onBypassToggle?: (on: boolean) => void;
  onMuteToggle?: (muted: boolean) => void;
  onSplitChange?: (fraction: number) => void;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

let handlers: UIHandlers = {};

/* ---------- Formatting ---------- */

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(s)}`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  return `${(bytes / 1024).toFixed(0)} КБ`;
}

/* ---------- Slider labels ---------- */

function exposureLabel(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(1)} EV`;
}

function wbLabel(v: number): string {
  if (v === 50) return 'Авто';
  const d = v - 50;
  return `${d > 0 ? '+' : ''}${d}`;
}

function ratioLabel(v: number): string {
  if (v === 50) return 'По профилю';
  if (v === 0) return 'Выкл';
  return `${Math.round(v * 2)}%`;
}

function grainLabel(v: number): string {
  if (v === 0) return 'По профилю';
  return `+${v}%`;
}

/* ---------- Public setters (used by other modules) ---------- */

export function setStatus(text: string, isError = false): void {
  setState({ status: text, statusError: isError });
  renderStatus(getState());
}

export function setScreenNote(text: string | null, isError = false): void {
  const note = $('screenNote');
  note.hidden = text === null;
  if (text !== null) {
    note.textContent = text;
    note.classList.toggle('error', isError);
  }
}

export function setFileInfo(state: AppState): void {
  const file = state.file;
  if (!file) {
    $('fileName').textContent = 'Видео не выбрано';
    $('fileDesc').textContent = 'MP4, MOV, WebM · Выберите исходный файл';
    $('infoCamera').textContent = '—';
    $('infoFormat').textContent = '—';
    $('infoResolution').textContent = '—';
    $('infoDuration').textContent = '—';
    return;
  }
  $('fileName').textContent = file.name;
  $('fileDesc').textContent = `${formatSize(file.size)} · Файл выбран`;
  const ext = file.name.includes('.') ? file.name.split('.').pop()!.toUpperCase() : '—';
  $('infoFormat').textContent = ext;

  const meta = state.meta;
  if (meta) {
    const camera = meta.cameraModel
      ? `${meta.cameraMake ? meta.cameraMake + ' ' : ''}${meta.cameraModel}`
      : state.sourceDeviceLabel !== 'Автоопределение'
        ? state.sourceDeviceLabel
        : 'Не определена';
    $('infoCamera').textContent = camera;
    $('infoResolution').textContent = `${meta.width}×${meta.height}${meta.fps ? ` · ${meta.fps} fps` : ''}`;
    $('infoDuration').textContent = `${formatTime(meta.duration)} · ${formatSize(file.size)}`;
  }
}

let devicesSignature = '';

export function renderDevices(state: AppState): void {
  const signature = state.targetDeviceId + '|' + state.targets.map((d) => d.id).join(',');
  if (signature === devicesSignature) return;
  devicesSignature = signature;
  const wrap = $('devices');
  wrap.textContent = '';
  for (const d of state.targets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'device' + (d.id === state.targetDeviceId ? ' active' : '');
    btn.dataset.device = d.id;
    const strong = document.createElement('strong');
    strong.textContent = d.label;
    const small = document.createElement('small');
    small.textContent = d.sublabel;
    btn.append(strong, small);
    btn.addEventListener('click', () => {
      setState({ targetDeviceId: d.id });
      handlers.onTargetChange?.(d.id);
    });
    wrap.appendChild(btn);
  }
}

export function renderDeviceLabels(state: AppState): void {
  const target = state.targets.find((d) => d.id === state.targetDeviceId);
  $('profileName').textContent = target ? target.label.split(' ').slice(1).join(' ') || target.label : '—';
  $('overlayTarget').textContent = `Цель: ${target ? target.label : '—'}`;
  $('overlaySource').textContent = `Исходник: ${state.sourceDeviceLabel}`;
}

export function renderSourceDevices(state: AppState): void {
  const select = $<HTMLSelectElement>('sourceDevice');
  const signature = loadProfiles()
    .sources.map((s) => s.id)
    .join(',');
  if (select.dataset.signature !== signature) {
    select.dataset.signature = signature;
    select.textContent = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = 'Автоопределение';
    select.appendChild(auto);
    for (const s of loadProfiles().sources) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `${s.device.brand} ${s.device.model}`;
      select.appendChild(opt);
    }
  }
  select.value = state.sourceDeviceId ?? '';
}

export function setExportEnabled(enabled: boolean, note: string): void {
  $<HTMLButtonElement>('btnExport').disabled = !enabled;
  $('exportNote').textContent = note;
  const menuItem = document.querySelector<HTMLButtonElement>('[data-action="export"]');
  if (menuItem) menuItem.disabled = !enabled;
}

export function setExportProgress(fraction: number | null, label?: string): void {
  const box = $('exportProgress');
  const controls = $('exportControls');
  if (fraction === null) {
    box.hidden = true;
    controls.hidden = false;
  } else {
    box.hidden = false;
    controls.hidden = true;
    const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
    $('progressFill').style.width = `${pct}%`;
    $('progressLabel').textContent = label ?? `${pct}%`;
  }
}

export function setAnalysis(data: {
  light?: string;
  scene?: string;
  noise?: string;
  clipping?: string;
  whiteBalance?: string;
} | null): void {
  const box = $('analysis');
  if (!data) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  $('anLight').textContent = data.light ?? '—';
  $('anScene').textContent = data.scene ?? '—';
  $('anNoise').textContent = data.noise ?? '—';
  $('anClipping').textContent = data.clipping ?? '—';
  $('anWB').textContent = data.whiteBalance ?? '—';
}

export function setPlaybackUI(state: AppState): void {
  const on = state.videoLoaded;
  const play = $<HTMLButtonElement>('btnPlay');
  const stop = $<HTMLButtonElement>('btnStop');
  const mute = $<HTMLButtonElement>('btnMute');
  const compare = $<HTMLButtonElement>('btnCompare');
  play.disabled = stop.disabled = mute.disabled = compare.disabled = !on;
  play.textContent = state.playing ? 'II' : '▶';
  play.classList.toggle('active', state.playing);
  mute.textContent = state.muted ? 'ВЫКЛ' : 'ЗВУК';
  mute.classList.toggle('active', state.muted);
  compare.classList.toggle('active', state.compare);
  $('wipe').hidden = !state.compare;
  $('wipeLine').style.left = `${state.split * 100}%`;
}

export function setTimeline(current: number, duration: number): void {
  $('currentTime').textContent = formatTime(current);
  $('overlayTime').textContent = formatTime(current);
  $('duration').textContent = formatTime(duration);
  $('trackFill').style.width = `${duration > 0 ? (current / duration) * 100 : 0}%`;
}

function renderStatus(state: AppState): void {
  const bar = $('statusBar');
  bar.textContent = state.status;
  bar.classList.toggle('error', state.statusError);
}

/* ---------- Menus ---------- */

function initMenus(): void {
  const bar = $('menuBar');
  const items = Array.from(bar.querySelectorAll<HTMLElement>('.menu-item'));

  const closeAll = () => items.forEach((i) => i.classList.remove('open'));

  items.forEach((item) => {
    const trigger = item.querySelector<HTMLElement>('.menu-trigger');
    trigger?.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = item.classList.contains('open');
      closeAll();
      if (!wasOpen) item.classList.add('open');
    });
  });

  document.addEventListener('click', closeAll);

  bar.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!btn || btn.disabled) return;
    e.stopPropagation();
    const action = btn.dataset.action;
    switch (action) {
      case 'open':
        $('fileInput').click();
        break;
      case 'export':
        handlers.onExport?.();
        break;
      case 'reset':
        doReset();
        break;
      case 'compare':
        setState({ compare: !getState().compare });
        handlers.onCompareToggle?.(getState().compare);
        break;
      case 'bypass':
        setState({ bypass: !getState().bypass });
        handlers.onBypassToggle?.(getState().bypass);
        break;
      case 'about':
        $<HTMLDialogElement>('aboutDialog').showModal();
        break;
      default:
        break;
    }
    closeAll();
  });

  $('btnAboutClose').addEventListener('click', () => $<HTMLDialogElement>('aboutDialog').close());
}

/* ---------- Controls ---------- */

function syncOverrides(o: Overrides): void {
  const inputs: Array<[HTMLInputElement, keyof Overrides, (v: number) => string]> = [
    [$('inExposure'), 'exposure', exposureLabel],
    [$('inWb'), 'whiteBalance', wbLabel],
    [$('inSharpness'), 'sharpness', ratioLabel],
    [$('inDenoise'), 'denoise', ratioLabel],
    [$('inGrain'), 'grain', grainLabel],
  ];
  for (const [input, key, label] of inputs) {
    input.value = String(o[key]);
    const out = input.parentElement!.querySelector('span')!;
    out.textContent = label(Number(input.value));
  }
}

function bindSlider(id: string, apply: (v: number) => Partial<Overrides>, label: (v: number) => string): void {
  const input = $<HTMLInputElement>(id);
  input.addEventListener('input', () => {
    const v = Number(input.value);
    const out = input.parentElement!.querySelector('span')!;
    out.textContent = label(v);
    setOverrides(apply(v));
    handlers.onOverridesChange?.(getState().overrides);
  });
}

function doReset(): void {
  resetOverrides();
  handlers.onReset?.();
  handlers.onOverridesChange?.(getState().overrides);
}

function initControls(): void {
  bindSlider('inExposure', (v) => ({ exposure: v }), exposureLabel);
  bindSlider('inWb', (v) => ({ whiteBalance: v }), wbLabel);
  bindSlider('inSharpness', (v) => ({ sharpness: v }), ratioLabel);
  bindSlider('inDenoise', (v) => ({ denoise: v }), ratioLabel);
  bindSlider('inGrain', (v) => ({ grain: v }), grainLabel);

  $('btnReset').addEventListener('click', doReset);

  $<HTMLSelectElement>('sourceDevice').addEventListener('change', (e) => {
    const id = (e.target as HTMLSelectElement).value || null;
    const profile = id ? loadProfiles().source(id) : undefined;
    setState({
      sourceDeviceId: id,
      sourceDeviceLabel: profile ? `${profile.device.brand} ${profile.device.model}` : 'Автоопределение',
    });
  });

  const tabs = $('sceneTabs');
  tabs.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('.tab');
    if (!btn) return;
    const mode = btn.dataset.mode as SceneMode;
    setState({ sceneMode: mode });
    handlers.onSceneChange?.(mode);
  });

  $('btnOpen').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', () => {
    const input = $<HTMLInputElement>('fileInput');
    const file = input.files?.[0];
    if (!file) return;
    setState({ file, videoLoaded: false, meta: null });
    handlers.onFileSelected?.(file);
    input.value = '';
  });

  $('btnExport').addEventListener('click', () => handlers.onExport?.());
  $('btnCancelExport').addEventListener('click', () => handlers.onCancelExport?.());
}

function initViewerControls(): void {
  $('btnPlay').addEventListener('click', () => handlers.onPlayToggle?.());
  $('btnStop').addEventListener('click', () => handlers.onStop?.());
  $('btnMute').addEventListener('click', () => {
    setState({ muted: !getState().muted });
    handlers.onMuteToggle?.(getState().muted);
  });
  $('btnCompare').addEventListener('click', () => {
    setState({ compare: !getState().compare });
    handlers.onCompareToggle?.(getState().compare);
  });

  const track = $('track');
  const seek = (e: PointerEvent) => {
    const rect = track.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    handlers.onSeek?.(f);
  };
  track.addEventListener('pointerdown', (e) => {
    track.setPointerCapture(e.pointerId);
    seek(e);
    const move = (ev: PointerEvent) => seek(ev);
    const up = () => {
      track.removeEventListener('pointermove', move);
      track.removeEventListener('pointerup', up);
    };
    track.addEventListener('pointermove', move);
    track.addEventListener('pointerup', up);
  });

  // Перетаскивание шторки сравнения
  const screen = $('screen');
  const wipeDrag = (e: PointerEvent) => {
    if (!getState().compare) return;
    const rect = screen.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setState({ split: f });
    handlers.onSplitChange?.(f);
  };
  screen.addEventListener('pointerdown', (e) => {
    if (!getState().compare) return;
    screen.setPointerCapture(e.pointerId);
    wipeDrag(e);
    const move = (ev: PointerEvent) => wipeDrag(ev);
    const up = () => {
      screen.removeEventListener('pointermove', move);
      screen.removeEventListener('pointerup', up);
    };
    screen.addEventListener('pointermove', move);
    screen.addEventListener('pointerup', up);
  });
}

/* ---------- Init ---------- */

export function initUI(h: UIHandlers = {}): void {
  handlers = h;
  initMenus();
  initControls();
  initViewerControls();

  const state = getState();
  renderDevices(state);
  syncOverrides(state.overrides);

  subscribe((s) => {
    renderDevices(s);
    renderDeviceLabels(s);
    renderSourceDevices(s);
    syncOverrides(s.overrides);
    setFileInfo(s);
    setPlaybackUI(s);
    renderStatus(s);

    const tabs = document.querySelectorAll<HTMLElement>('#sceneTabs .tab');
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.mode === s.sceneMode));
  });

  renderDeviceLabels(getState());
  renderSourceDevices(getState());
  setFileInfo(getState());
  setPlaybackUI(getState());
  setScreenNote('Добавьте видео для просмотра');
}
