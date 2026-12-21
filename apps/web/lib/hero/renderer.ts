import { contours, sample } from "./geometry";

export type Pointer = { x: number; y: number; strength: number };

export function createRenderer(ctx: CanvasRenderingContext2D, mobile: boolean) {
  let seed = 1709;
  const random = () => {
    seed = Math.imul(seed, 1664525) + 1013904223;
    return (seed >>> 0) / 4294967296;
  };
  const ink = ctx.createLinearGradient(214, 214, 309, 249);
  ink.addColorStop(0, "#171615");
  ink.addColorStop(0.68, "#ff4500");
  ink.addColorStop(1, "#ff4700");
  const paths = contours(mobile ? 28 : 43).map(({ points, u }) => {
    const xy = sample(points);
    const length = xy.length / 2 - 1;
    const count = Math.round(
      length / ((2.45 + u * 5.25) * (mobile ? 1.58 : 1)),
    );
    // Interpolate between adjacent starting distances at runtime. The
    // wider gaps at either end keep the edges light as the stream flows.
    const positions = Float32Array.from({ length: count + 1 }, (_, j) => {
      const t = j / count;
      return length * (0.88 * t + 0.036 * (1 - (1 - t) ** 8) + 0.084 * t ** 12);
    });
    return {
      xy,
      positions,
      length,
      count,
      phase: random(),
      period: 12 + 8 * random(),
      radius: (0.76 + 0.38 * u + 0.12 * random()) * (mobile ? 1.36 : 1),
    };
  });

  return (seconds: number, pointer: Pointer) => {
    ctx.clearRect(0, 0, 600, 465);
    ctx.fillStyle = ink;
    for (let n = 0; n < paths.length; n++) {
      const { xy, positions, length, phase, period, count, radius } = paths[n]!;
      const offset = (phase + (seconds * count) / period) % 1;
      ctx.globalAlpha = 0.89 + 0.09 * Math.sin(seconds * 0.8 + n);
      ctx.beginPath();
      for (let j = 0; j < count; j++) {
        const s = positions[j]! * (1 - offset) + positions[j + 1]! * offset;
        const index = Math.floor(s);
        const f = s - index;
        const i = index * 2;
        let x = xy[i]! * (1 - f) + xy[i + 2]! * f;
        let y = xy[i + 1]! * (1 - f) + xy[i + 3]! * f;
        if (pointer.strength > 0.001) {
          const dx = x - pointer.x,
            dy = y - pointer.y;
          const distance = (dx * dx + dy * dy) / 4900;
          if (distance < 1) {
            const force = 0.22 * (1 - distance) ** 2 * pointer.strength;
            x += dx * force;
            y += dy * force;
          }
        }
        // Fade alternate contours into the fold before the outgoing fan.
        const fade = n % 2 ? Math.max(0, Math.min(1, (405 - y) / 55)) : 1;
        if (!fade) continue;
        const r = radius * fade * Math.min(1, (length - s) / 9, s / 9);
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, 2 * Math.PI);
      }
      ctx.fill();
    }
  };
}
