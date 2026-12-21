// Paths share a 600 × 465 coordinate system with the server-rendered fallback.
type Point = [number, number];
export function contours(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const t = index / (count - 1);
    // Cluster the middle contours to bring out the fold in the passage.
    const u = t + 0.127 * Math.sin(2 * Math.PI * t);
    const spread = Math.pow(u, 1.35);
    const left = 256 - 110 * u;
    const top = 234 - 226 * u;
    const peak = 286 + 86 * spread;
    const right = 316 + 274 * u;
    const turn = 264 - 116 * u ** 1.65;
    const waist = 316 + 101 * u ** 2;
    const base = 302 - 6 * Math.sin(u * Math.PI) - 5 * u;
    const tail = Math.max(0, (t - 0.29) / 0.71);
    // A narrow arch opens out into a deep bowl. Its return curves fan
    // across the incoming streams, with the aperture left untouched.
    const points: Point[] = [
      [256 - 113 * u - 50 * u ** 9, 315 + 83 * u + 26 * u ** 8],
      [left - 8 * u - 5 * u ** 4, 300 + 87 * u],
      [left, 282 + 60 * u],
      [left, 264 - 44 * u],
      [left, 247 - 171 * u],
      [269 - 63 * u, top],
      [peak, top],
      [303 + 200 * u, top],
      [right, 247 - 193 * spread],
      [right, turn],
      [right, 282 - 62 * spread],
      [316 + 215 * u, base - 7 * (1 - u)],
      [waist, base],
      [260 + 70 * u, 310 - 13 * u],
      [
        147 + 197 * (2 * tail - tail ** 2),
        450 - 109 * tail - 110 * Math.max(0, 1 - t / 0.29),
      ],
      [
        6 + 336 * tail ** 1.25 + 105 * Math.max(0, 1 - t / 0.29),
        317 + 141 * Math.min(1, t / 0.29),
      ],
    ];
    return { points, u };
  });
}

// Resample the cubic segments once by distance so dots stay evenly spaced
// around turns. Each entry in the table is approximately one unit apart.
export function sample(points: Point[]) {
  const [start] = points;
  let [x, y] = start!;
  const samples = [x, y];
  let remainder = 0;
  for (let i = 0; i < points.length - 1; i += 3) {
    const a = points[i]!,
      b = points[i + 1]!,
      c = points[i + 2]!,
      d = points[i + 3]!;
    for (let j = 1; j <= 96; j++) {
      const t = j / 96,
        r = 1 - t;
      const at = (k: 0 | 1) =>
        r ** 3 * a[k] +
        3 * r * r * t * b[k] +
        3 * r * t * t * c[k] +
        t ** 3 * d[k];
      const nx = at(0),
        ny = at(1);
      const dx = nx - x,
        dy = ny - y;
      const distance = Math.hypot(dx, dy);
      for (let s = 1 - remainder; s <= distance; s++) {
        samples.push(x + (dx * s) / distance, y + (dy * s) / distance);
      }
      remainder = (remainder + distance) % 1;
      x = nx;
      y = ny;
    }
  }
  return new Float32Array(samples);
}
