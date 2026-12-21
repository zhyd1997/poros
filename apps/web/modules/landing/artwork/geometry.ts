export const FLOW_CYCLE_SECONDS = 16;
export const ENTRANCE_SECONDS = 1.4;

export type Vec2 = { x: number; y: number };

export type CubicSegment = {
  p0: Vec2;
  p1: Vec2;
  p2: Vec2;
  p3: Vec2;
};

const P_SHAPE_SEGMENTS: readonly CubicSegment[] = [
  {
    p0: { x: 0.08, y: 0.92 },
    p1: { x: 0.05, y: 0.55 },
    p2: { x: 0.12, y: 0.2 },
    p3: { x: 0.28, y: 0.12 },
  },
  {
    p0: { x: 0.28, y: 0.12 },
    p1: { x: 0.55, y: 0.02 },
    p2: { x: 0.88, y: 0.08 },
    p3: { x: 0.94, y: 0.32 },
  },
  {
    p0: { x: 0.94, y: 0.32 },
    p1: { x: 1.02, y: 0.58 },
    p2: { x: 0.82, y: 0.9 },
    p3: { x: 0.58, y: 0.88 },
  },
  {
    p0: { x: 0.58, y: 0.88 },
    p1: { x: 0.42, y: 0.86 },
    p2: { x: 0.34, y: 0.72 },
    p3: { x: 0.34, y: 0.55 },
  },
  {
    p0: { x: 0.34, y: 0.55 },
    p1: { x: 0.34, y: 0.42 },
    p2: { x: 0.48, y: 0.34 },
    p3: { x: 0.62, y: 0.34 },
  },
  {
    p0: { x: 0.62, y: 0.34 },
    p1: { x: 0.78, y: 0.34 },
    p2: { x: 0.86, y: 0.44 },
    p3: { x: 0.86, y: 0.58 },
  },
  {
    p0: { x: 0.86, y: 0.58 },
    p1: { x: 0.86, y: 0.74 },
    p2: { x: 0.7, y: 0.86 },
    p3: { x: 0.52, y: 0.86 },
  },
  {
    p0: { x: 0.18, y: 0.78 },
    p1: { x: 0.12, y: 0.68 },
    p2: { x: 0.1, y: 0.55 },
    p3: { x: 0.14, y: 0.42 },
  },
  {
    p0: { x: 0.14, y: 0.42 },
    p1: { x: 0.18, y: 0.3 },
    p2: { x: 0.28, y: 0.24 },
    p3: { x: 0.4, y: 0.26 },
  },
  {
    p0: { x: 0.46, y: 0.52 },
    p1: { x: 0.5, y: 0.62 },
    p2: { x: 0.56, y: 0.68 },
    p3: { x: 0.64, y: 0.66 },
  },
];

function cubicPoint(segment: CubicSegment, t: number): Vec2 {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x:
      uuu * segment.p0.x +
      3 * uu * t * segment.p1.x +
      3 * u * tt * segment.p2.x +
      ttt * segment.p3.x,
    y:
      uuu * segment.p0.y +
      3 * uu * t * segment.p1.y +
      3 * u * tt * segment.p2.y +
      ttt * segment.p3.y,
  };
}

function deterministicFraction(seed: number): number {
  const x = Math.sin(seed * 12.9898 + seed * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export type ArcLengthTable = {
  segmentIndex: number;
  cumulative: Float32Array;
  total: number;
};

export function buildArcLengthTable(
  segment: CubicSegment,
  samples = 64,
): Float32Array {
  const cumulative = new Float32Array(samples + 1);
  let prev = cubicPoint(segment, 0);
  cumulative[0] = 0;
  for (let i = 1; i <= samples; i += 1) {
    const t = i / samples;
    const next = cubicPoint(segment, t);
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    cumulative[i] = (cumulative[i - 1] ?? 0) + Math.hypot(dx, dy);
    prev = next;
  }
  return cumulative;
}

function pointAtArcLength(
  segment: CubicSegment,
  table: Float32Array,
  distance: number,
): Vec2 {
  const total = table[table.length - 1] ?? 0;
  const target = Math.max(0, Math.min(distance, total));
  let lo = 0;
  let hi = table.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((table[mid] ?? 0) < target) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(1, lo);
  const t0 = (i - 1) / (table.length - 1);
  const t1 = i / (table.length - 1);
  const span = (table[i] ?? 0) - (table[i - 1] ?? 0) || 1;
  const t = t0 + ((target - (table[i - 1] ?? 0)) / span) * (t1 - t0);
  return cubicPoint(segment, t);
}

export type ParticleGeometry = {
  segments: readonly CubicSegment[];
  arcTables: Float32Array[];
  segmentLengths: Float32Array;
  particleCount: number;
  curveIndex: Uint16Array;
  baseOffset: Float32Array;
  lateralOffset: Float32Array;
  colorMix: Float32Array;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
};

export function getPSegments(): readonly CubicSegment[] {
  return P_SHAPE_SEGMENTS;
}

export function resolveParticleCount(width: number, mobile: boolean): number {
  if (mobile) {
    return width < 380 ? 1200 : 1800;
  }
  if (width >= 1440) return 7200;
  if (width >= 1024) return 5600;
  return 4000;
}

export function buildParticleGeometry(
  width: number,
  height: number,
  particleCount: number,
): ParticleGeometry {
  const padding = Math.min(width, height) * 0.06;
  const scaleX = width - padding * 2;
  const scaleY = height - padding * 2;
  const offsetX = padding;
  const offsetY = padding;

  const segments = P_SHAPE_SEGMENTS;
  const arcTables = segments.map((segment) => buildArcLengthTable(segment));
  const segmentLengths = new Float32Array(
    arcTables.map((table) => table[table.length - 1] ?? 0),
  );
  const totalLength = segmentLengths.reduce((sum, len) => sum + len, 0);

  const curveIndex = new Uint16Array(particleCount);
  const baseOffset = new Float32Array(particleCount);
  const lateralOffset = new Float32Array(particleCount);
  const colorMix = new Float32Array(particleCount);

  for (let i = 0; i < particleCount; i += 1) {
    const r = deterministicFraction(i + 1);
    let pick = r * totalLength;
    let seg = 0;
    for (let s = 0; s < segmentLengths.length; s += 1) {
      const segLen = segmentLengths[s] ?? 0;
      if (pick <= segLen) {
        seg = s;
        break;
      }
      pick -= segLen;
    }
    curveIndex[i] = seg;
    baseOffset[i] = pick / (segmentLengths[seg] || 1);
    lateralOffset[i] = (deterministicFraction(i + 17) - 0.5) * 0.012;
    colorMix[i] = deterministicFraction(i + 41);
  }

  return {
    segments,
    arcTables,
    segmentLengths,
    particleCount,
    curveIndex,
    baseOffset,
    lateralOffset,
    colorMix,
    scaleX,
    scaleY,
    offsetX,
    offsetY,
  };
}

export function sampleParticlePosition(
  geometry: ParticleGeometry,
  particleIndex: number,
  phaseOffset: number,
): Vec2 {
  const segIndex = geometry.curveIndex[particleIndex] ?? 0;
  const segment = geometry.segments[segIndex];
  const table = geometry.arcTables[segIndex];
  if (!segment || !table) {
    return { x: 0, y: 0 };
  }
  const len = geometry.segmentLengths[segIndex] ?? 1;
  const along = (geometry.baseOffset[particleIndex] ?? 0) + phaseOffset;
  const wrapped = ((along % 1) + 1) % 1;
  const point = pointAtArcLength(segment, table, wrapped * len);
  const mix = geometry.colorMix[particleIndex] ?? 0;
  const lateral =
    (geometry.lateralOffset[particleIndex] ?? 0) * (1 + mix * 0.5);
  return {
    x: geometry.offsetX + (point.x + lateral) * geometry.scaleX,
    y: geometry.offsetY + (point.y + lateral * 0.6) * geometry.scaleY,
  };
}

export function mixChannel(black: number, orange: number, t: number): number {
  return Math.round(black + (orange - black) * t);
}

export function particleColor(mix: number): string {
  const t = Math.max(0, Math.min(1, mix));
  const r = mixChannel(17, 255, t);
  const g = mixChannel(17, 77, t);
  const b = mixChannel(17, 0, t);
  const alpha = 0.35 + t * 0.55;
  return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

export function flowPhase(elapsedSeconds: number): number {
  return (elapsedSeconds % FLOW_CYCLE_SECONDS) / FLOW_CYCLE_SECONDS;
}
