// The arithmetic of the image viewer: fitting, zooming, panning, versions and scopes. Pure.

import type { AgentSummary, MediaRef } from '@shared/types.ts';

export interface Size { w: number; h: number }
/**
 * What a stage shows. `cx` and `cy` name the point of the image (0 to 1) that sits in the middle of the stage, so two stages can
 * share one view. `scale` is what was asked for; what is drawn may be snapped (see `scaleOf`).
 */
export interface View { mode: 'fit' | 'free'; scale: number; cx: number; cy: number; aim?: { x: number; y: number } /* where the pointer was during the last zoom */ }
export const FIT: View = { mode: 'fit', scale: 1, cx: 0.5, cy: 0.5 };

export interface Frame { img: Size; stage: Size; pixel: boolean; dpr: number; pad?: number }

const MAX_ENLARGE = 3; // a small picture is not blown up further than this by itself
const clamp = (v: number, a: number, b: number): number => Math.min(Math.max(v, a), b);

/** Pixel art is drawn at whole multiples. On a fractional display that means whole device pixels. */
const step = (dpr: number): number => (Number.isInteger(dpr) || dpr <= 0 ? 1 : 1 / dpr);
export function snap(scale: number, dpr: number): number { const s = step(dpr); return scale < s ? scale : Math.max(1, Math.round(scale / s)) * s; }

export function fitScale({ img, stage, pixel, dpr, pad = 0 }: Frame): number {
  if (img.w <= 0 || img.h <= 0 || stage.w <= 0 || stage.h <= 0) return 1;
  const raw = Math.min(Math.max(1, stage.w - pad * 2) / img.w, Math.max(1, stage.h - pad * 2) / img.h);
  if (pixel) { const s = step(dpr); return raw < s ? raw : Math.floor(raw / s + 1e-9) * s; }
  return Math.min(raw, MAX_ENLARGE);
}
export const limits = (f: Frame): { min: number; max: number } => { const fit = fitScale(f); return { min: Math.min(fit, 1), max: Math.max(16, fit * 8) }; };

export function scaleOf(v: View, f: Frame): number {
  if (v.mode === 'fit') return fitScale(f);
  const { min, max } = limits(f), s = clamp(v.scale, min, max);
  return f.pixel ? snap(s, f.dpr) : s;
}

/** Keeps the picture on the stage: an axis that fits is centered, an axis that does not can be moved until its edge shows. */
export function center(v: View, f: Frame): { cx: number; cy: number } {
  if (v.mode === 'fit') return { cx: 0.5, cy: 0.5 };
  const s = scaleOf(v, f);
  const axis = (c: number, img: number, stage: number): number => { const d = img * s; if (d <= stage) return 0.5; const half = stage / 2 / d; return clamp(c, half, 1 - half); };
  return { cx: axis(v.cx, f.img.w, f.stage.w), cy: axis(v.cy, f.img.h, f.stage.h) };
}

export interface Placed { left: number; top: number; width: number; height: number; scale: number }
export function layout(v: View, f: Frame): Placed {
  const scale = scaleOf(v, f), { cx, cy } = center(v, f), px = (n: number): number => Math.round(n * f.dpr) / f.dpr;
  return { left: px(f.stage.w / 2 - cx * f.img.w * scale), top: px(f.stage.h / 2 - cy * f.img.h * scale), width: f.img.w * scale, height: f.img.h * scale, scale };
}

/**
 * Where a zoom starts from: what is drawn. Except while the pointer stays put: then the aim of the steps before is kept, which the
 * edges of the picture may be hiding. So many small steps end at the same place as one big one.
 */
function held(v: View, px: number, py: number, f: Frame): { cx: number; cy: number } {
  if (v.mode === 'fit') return { cx: 0.5, cy: 0.5 };
  return v.aim && Math.hypot(v.aim.x - px, v.aim.y - py) < 12 ? { cx: v.cx, cy: v.cy } : center(v, f);
}
/** Zoom by a factor and keep the image point under (px, py) where it is. The point is measured from the stage's top left corner. */
export function zoomBy(v: View, factor: number, px: number, py: number, f: Frame): View {
  const { min, max } = limits(f), from = scaleOf(v, f);
  return about(held(v, px, py, f), clamp((v.mode === 'fit' ? from : v.scale) * factor, min, max), from, px, py, f);
}
/** Zoom to an exact scale around a point. */
export function zoomTo(v: View, scale: number, px: number, py: number, f: Frame): View {
  const { min, max } = limits(f);
  return about(held(v, px, py, f), clamp(scale, min, max), scaleOf(v, f), px, py, f);
}
function about(c: { cx: number; cy: number }, raw: number, from: number, px: number, py: number, f: Frame): View {
  const dx = px - f.stage.w / 2, dy = py - f.stage.h / 2, next: View = { mode: 'free', scale: raw, ...c, aim: { x: px, y: py } }, to = scaleOf(next, f);
  next.cx = c.cx + dx / (f.img.w * from) - dx / (f.img.w * to);
  next.cy = c.cy + dy / (f.img.h * from) - dy / (f.img.h * to);
  return next;
}
export function panBy(v: View, dx: number, dy: number, f: Frame): View {
  const s = scaleOf(v, f), at = center(v, f);
  const next: View = { mode: 'free', scale: v.mode === 'fit' ? s : v.scale, cx: at.cx - dx / (f.img.w * s), cy: at.cy - dy / (f.img.h * s) };
  return { ...next, ...center(next, f) };
}
/** True when some of the picture is off the stage, so dragging moves it. */
export function overflows(v: View, f: Frame): boolean { const p = layout(v, f); return p.width > f.stage.w + 0.5 || p.height > f.stage.h + 0.5; }

/** One box that two pictures share, so they line up when they are compared: both as wide as the open one. */
export function sharedBox(open: Size, other: Size): { box: Size; other: Size } {
  const o = { w: open.w, h: other.w > 0 ? other.h * (open.w / other.w) : open.h };
  return { box: { w: open.w, h: Math.max(open.h, o.h) }, other: o };
}

/** Wheel travel to a zoom factor. A trackpad pinch arrives as a wheel with ctrlKey and small steps. */
export function wheelFactor(deltaY: number, deltaMode: number, pinch: boolean): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-clamp(px, -200, 200) * (pinch ? 0.01 : 0.0022));
}

/* ------------------------------------------------------------- pixel art */

const PIXEL_SIDE = 1024, PIXEL_COLORS = 64;
export const maybePixelArt = (mime: string, s: Size): boolean => /^image\/(png|gif|webp|bmp)$/.test(mime) && s.w > 0 && s.h > 0 && Math.max(s.w, s.h) <= PIXEL_SIDE;
/** Few distinct colors in a sample of real pixels. Anti-aliased drawings, screenshots and photos have far more. */
export function isPixelArt(rgba: ArrayLike<number>): boolean {
  const seen = new Set<number>();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    seen.add(a === 0 ? -1 : (rgba[i]! << 16) | (rgba[i + 1]! << 8) | rgba[i + 2]!);
    if (seen.size > PIXEL_COLORS) return false;
  }
  return seen.size > 1;
}

/* ------------------------------------------------------ lists of images */

export const isImage = (m: MediaRef): boolean => m.mime.startsWith('image/');
/** A file on disk keeps one id while it is rewritten, so the id alone does not name a version. */
export const keyOf = (m: MediaRef): string => `${m.id}|${m.version?.n ?? m.ts}`;
export function unique(list: readonly MediaRef[]): MediaRef[] {
  const seen = new Set<string>(), out: MediaRef[] = [];
  for (const m of list) { const k = keyOf(m); if (!seen.has(k)) { seen.add(k); out.push(m); } }
  return out;
}
/** Where an image is in a list: itself, else another version of the same file. */
export function indexIn(list: readonly MediaRef[], m: MediaRef): number {
  const k = keyOf(m), i = list.findIndex(x => keyOf(x) === k);
  return i >= 0 || !m.path ? i : list.findLastIndex(x => x.path === m.path);
}

/** Every version of the file this image is, oldest first. */
export function versionsOf(m: MediaRef, media: readonly MediaRef[]): MediaRef[] {
  if (!m.path) return [m];
  const same = unique([...media.filter(x => x.path === m.path && isImage(x)), m]);
  const numbered = same.every(x => x.version);
  return same.sort((a, b) => (numbered ? a.version!.n - b.version!.n : 0) || a.ts - b.ts);
}

export type ScopeKey = 'agent' | 'workflow' | 'session';
export interface Scope { key: ScopeKey; label: string; items: MediaRef[] }
/** The wider sets an image belongs to, narrowest first. A set no wider than the one before it is left out. */
export function scopesOf(m: MediaRef, media: readonly MediaRef[], agents: readonly AgentSummary[]): Scope[] {
  const all = unique(media.filter(isImage));
  const out: Scope[] = [], id = m.source.agentId;
  const add = (key: ScopeKey, label: string, items: MediaRef[]) => { if (items.length && items.length > (out.at(-1)?.items.length ?? 0)) out.push({ key, label, items }); };
  if (id) {
    add('agent', 'Agent', all.filter(x => x.source.agentId === id));
    const flow = agents.find(a => a.id === id)?.workflowId;
    if (flow) { const ids = new Set(agents.filter(a => a.workflowId === flow).map(a => a.id)); add('workflow', 'Workflow', all.filter(x => x.source.agentId !== undefined && ids.has(x.source.agentId))); }
  }
  add('session', 'Session', all);
  return out;
}
/** The picture before or after this one: in the list that is shown, and past its end in the next wider one, so paging never stops at a small list. */
export function neighbour(m: MediaRef, strip: readonly MediaRef[], scopes: readonly Scope[], n: 1 | -1): { media: MediaRef; scope?: ScopeKey } | undefined {
  const at = indexIn(strip, m), here = at >= 0 ? strip[at + n] : n > 0 ? strip[0] : strip.at(-1);
  if (here && keyOf(here) !== keyOf(m)) return { media: here };
  for (const s of scopes) {
    if (s.items.length <= strip.length) continue;
    const i = indexIn(s.items, m), x = i >= 0 ? s.items[i + n] : undefined;
    if (x && keyOf(x) !== keyOf(m)) return { media: x, scope: s.key };
  }
  return undefined;
}
export const sameSet = (a: readonly MediaRef[], b: readonly MediaRef[]): boolean => a.length === b.length && a.every((m, i) => keyOf(m) === keyOf(b[i]!));

/** What compare opens with: the version before this one, else a neighbour in the strip. */
export function compareWith(m: MediaRef, versions: readonly MediaRef[], strip: readonly MediaRef[]): MediaRef | undefined {
  const v = versions.findIndex(x => keyOf(x) === keyOf(m));
  if (v > 0) return versions[v - 1];
  const i = indexIn(strip, m);
  return (i > 0 ? strip[i - 1] : undefined) ?? strip[i + 1] ?? strip.find(x => keyOf(x) !== keyOf(m)) ?? versions.find(x => keyOf(x) !== keyOf(m));
}

/** Which cells of a strip to draw. */
export function windowOf(scroll: number, width: number, cell: number, count: number, over = 6): { from: number; to: number } {
  const from = clamp(Math.floor(scroll / cell) - over, 0, Math.max(0, count - 1));
  return { from, to: clamp(Math.ceil((scroll + Math.max(width, cell)) / cell) + over, 0, count) };
}

/* --------------------------------------------------------------- words */

export function whoText(m: MediaRef, name: string): string {
  switch (m.how) {
    case 'pasted': return 'Sent by you';
    case 'seen': return 'Seen on disk';
    case 'read': return `Read by ${name}`;
    case 'sent': return `Sent by ${name}`;
    case 'mentioned': return `Named by ${name}`;
    default: return `Written by ${name}`;
  }
}
export const extOf = (m: Pick<MediaRef, 'name' | 'mime'>): string => {
  const e = /\.([a-z0-9]{1,5})$/i.exec(m.name)?.[1] ?? m.mime.split('/')[1]?.split(/[+;]/)[0] ?? '';
  return e.toUpperCase().slice(0, 5);
};
