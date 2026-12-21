---
name: canvas-2d-performance
description: Use when pushing the Canvas 2D API to its limits -- high-element-count rendering, dirty-rect redraw, offscreen canvas, layered compositing, or deciding when canvas is no longer enough and WebGL is needed.
---

# Canvas 2D Performance

## When to use this
- You are rendering 500-5,000 moving shapes or a complex scene graph on a 2D canvas.
- Frame rate is dropping below 60fps and you need to diagnose and fix the bottleneck.
- You need layered canvases, offscreen canvas workers, or dirty-rect invalidation.
- You are building a chart, game, or interactive visualization that must stay in 2D.
- Do NOT use this for particle systems above 10k elements or shader-driven effects -- see `webgl-particle-systems` or `ogl-lightweight-webgl` instead.

## Mental model
The Canvas 2D context is an immediate-mode rasterizer. Every `fillRect`, `stroke`, `drawImage` call rasterizes pixels into the bitmap immediately. There is no retained scene graph. If you want to move a circle, you clear the area and redraw it.

The performance hierarchy, from cheapest to most expensive per frame:
1. `drawImage()` of a pre-rendered canvas/bitmap -- the GPU copies a texture. Fastest.
2. `fillRect()` -- simple axis-aligned fill, no path tessellation.
3. Straight-line `lineTo()` paths -- path building is cheap, stroke is moderate.
4. `arc()`, `bezierCurveTo()` -- curve tessellation adds CPU work per segment.
5. `fillText()` / `strokeText()` -- font rasterization is the most expensive single call. Cache text to an offscreen canvas.
6. `getImageData()` / `putImageData()` -- pixel readback stalls the GPU pipeline. Avoid per-frame.

DPR (device pixel ratio) scaling is a silent performance killer. A 1920x1080 canvas at DPR 2 is 3840x2160 = 8.3M pixels. Every `clearRect` and fill touches 4x the pixels. Cap DPR at 2, and consider DPR 1 for high-element-count scenes where sharpness is less important than framerate.

## Setup
No dependencies. Canvas 2D is built into every browser.
```js
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d');
document.body.appendChild(canvas);

function resize() {
  const dpr = Math.min(window.devicePixelRatio, 2);
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  canvas.style.width = window.innerWidth + 'px';
  canvas.style.height = window.innerHeight + 'px';
  ctx.scale(dpr, dpr);
}
resize();
window.addEventListener('resize', resize);
```

## Core API
| Method | Cost | Notes |
|---|---|---|
| `clearRect(x, y, w, h)` | Low | Clears pixels. Full-canvas clear is the baseline. |
| `fillRect(x, y, w, h)` | Low | No path needed. Fastest shape. |
| `drawImage(src, dx, dy, dw, dh)` | Low | GPU texture blit. Pre-render complex shapes here. |
| `beginPath()` | Free | Resets the current path. Call before every new shape. |
| `moveTo/lineTo` | Low | Cheap path segments. |
| `arc(x, y, r, start, end)` | Medium | Tessellated to line segments internally. |
| `fill()` / `stroke()` | Medium-High | Rasterizes the current path. Cost scales with path complexity. |
| `fillText(str, x, y)` | High | Glyph rasterization. Cache results. |
| `save()` / `restore()` | Low | Push/pop full context state. Use sparingly in tight loops. |
| `globalCompositeOperation` | Varies | `source-over` is default and fastest. Others force CPU compositing. |
| `getImageData()` | Very High | Stalls GPU pipeline to read pixels back to CPU. |
| `createPattern()` | Low (once) | Repeated pattern fills. Create once, reuse. |

## Recipes

### 1. DPR-correct canvas setup
The foundational boilerplate. Gets crisp rendering without unnecessary pixel overhead.
```js
function createHiDPICanvas(w, h, maxDPR = 2) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio, maxDPR);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  ctx.scale(dpr, dpr);
  return { canvas, ctx, dpr, logicalWidth: w, logicalHeight: h };
}

const { canvas, ctx } = createHiDPICanvas(800, 600);
document.body.appendChild(canvas);
```

### 2. Offscreen canvas for pre-rendering
Cache expensive shapes (text, complex paths) to an offscreen canvas, then stamp with drawImage.
```js
function prerenderCircle(radius, color) {
  const size = radius * 2 + 4;
  const off = new OffscreenCanvas(size, size);
  const octx = off.getContext('2d');
  octx.beginPath();
  octx.arc(radius + 2, radius + 2, radius, 0, Math.PI * 2);
  octx.fillStyle = color;
  octx.fill();
  return off;
}

const cachedCircle = prerenderCircle(20, '#ff4444');
// In render loop -- drawImage is a GPU blit, much faster than re-drawing the arc
function render(entities) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const e of entities) {
    ctx.drawImage(cachedCircle, e.x - 22, e.y - 22);
  }
}
```

### 3. Layered canvases (static + dynamic)
Separate rarely-changing background from frequently-updated foreground.
```js
function createLayer(zIndex) {
  const c = document.createElement('canvas');
  c.style.cssText = `position:absolute;top:0;left:0;z-index:${zIndex}`;
  c.width = window.innerWidth * 2;
  c.height = window.innerHeight * 2;
  c.style.width = window.innerWidth + 'px';
  c.style.height = window.innerHeight + 'px';
  const layerCtx = c.getContext('2d');
  layerCtx.scale(2, 2);
  document.getElementById('container').appendChild(c);
  return { canvas: c, ctx: layerCtx };
}

const bgLayer = createLayer(0);   // grid, labels -- redraw only on resize
const fgLayer = createLayer(1);   // moving entities -- redraw every frame
const uiLayer = createLayer(2);   // HUD, cursor -- redraw on interaction

// Background: draw once
function drawBackground() {
  const { ctx: bg } = bgLayer;
  bg.clearRect(0, 0, 9999, 9999);
  bg.strokeStyle = '#eee';
  bg.lineWidth = 0.5;
  for (let x = 0; x < window.innerWidth; x += 40) {
    bg.beginPath();
    bg.moveTo(x, 0);
    bg.lineTo(x, window.innerHeight);
    bg.stroke();
  }
}
drawBackground();

// Foreground: every frame
function drawEntities(entities) {
  const { ctx: fg } = fgLayer;
  fg.clearRect(0, 0, 9999, 9999);
  for (const e of entities) {
    fg.beginPath();
    fg.arc(e.x, e.y, e.r, 0, Math.PI * 2);
    fg.fillStyle = e.color;
    fg.fill();
  }
}
```

### 4. Dirty rect redraw
Only clear and redraw the regions that changed. Critical for large canvases with sparse updates.
```js
class DirtyRectRenderer {
  constructor(ctx, width, height) {
    this.ctx = ctx;
    this.width = width;
    this.height = height;
    this.dirtyRects = [];
  }

  markDirty(x, y, w, h, padding = 2) {
    this.dirtyRects.push({
      x: Math.max(0, x - padding),
      y: Math.max(0, y - padding),
      w: w + padding * 2,
      h: h + padding * 2,
    });
  }

  clearDirty() {
    for (const r of this.dirtyRects) {
      this.ctx.clearRect(r.x, r.y, r.w, r.h);
    }
  }

  clipDirty() {
    if (this.dirtyRects.length === 0) return false;
    this.ctx.save();
    this.ctx.beginPath();
    for (const r of this.dirtyRects) {
      this.ctx.rect(r.x, r.y, r.w, r.h);
    }
    this.ctx.clip();
    return true;
  }

  flush() {
    this.ctx.restore();
    this.dirtyRects = [];
  }
}

// Usage in game loop:
const dirty = new DirtyRectRenderer(ctx, 800, 600);
function frame(entities, prevPositions) {
  // Mark old and new positions as dirty
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    const p = prevPositions[i];
    dirty.markDirty(p.x - e.r, p.y - e.r, e.r * 2, e.r * 2);
    dirty.markDirty(e.x - e.r, e.y - e.r, e.r * 2, e.r * 2);
  }
  dirty.clearDirty();
  if (dirty.clipDirty()) {
    // Redraw only entities that intersect dirty rects
    for (const e of entities) {
      ctx.beginPath();
      ctx.arc(e.x, e.y, e.r, 0, Math.PI * 2);
      ctx.fillStyle = e.color;
      ctx.fill();
    }
    dirty.flush();
  }
}
```

### 5. Path caching with Path2D
Reuse complex paths without rebuilding them each frame.
```js
function buildStarPath(cx, cy, outerR, innerR, points) {
  const path = new Path2D();
  for (let i = 0; i < points * 2; i++) {
    const angle = (i * Math.PI) / points - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : innerR;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    if (i === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  }
  path.closePath();
  return path;
}

// Build once
const stars = [];
for (let i = 0; i < 200; i++) {
  stars.push({
    path: buildStarPath(0, 0, 15, 7, 5),
    x: Math.random() * 800,
    y: Math.random() * 600,
    rotation: Math.random() * Math.PI * 2,
  });
}

// Render every frame -- path is not rebuilt, only transformed
function renderStars() {
  ctx.fillStyle = '#ffd700';
  for (const s of stars) {
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(s.rotation);
    ctx.fill(s.path);
    ctx.restore();
  }
}
```

### 6. RAF budget monitor
Measure actual frame time and dynamically reduce quality when budget is exceeded.
```js
class FrameBudget {
  constructor(targetMs = 16) {
    this.targetMs = targetMs;
    this.avgMs = targetMs;
    this.quality = 1.0; // 0-1 quality multiplier
  }

  begin() {
    this.frameStart = performance.now();
  }

  end() {
    const elapsed = performance.now() - this.frameStart;
    this.avgMs = this.avgMs * 0.9 + elapsed * 0.1;
    if (this.avgMs > this.targetMs * 1.1) {
      this.quality = Math.max(0.3, this.quality - 0.05);
    } else if (this.avgMs < this.targetMs * 0.8) {
      this.quality = Math.min(1.0, this.quality + 0.02);
    }
  }
}

const budget = new FrameBudget(16);

function animate() {
  budget.begin();
  const drawCount = Math.floor(entities.length * budget.quality);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < drawCount; i++) {
    // draw entity i
  }
  budget.end();
  requestAnimationFrame(animate);
}
animate();
```

## Tuning the feel
- **Clear strategy**: `clearRect(0, 0, w, h)` for full redraws. Dirty rects for sparse scenes with <20% coverage changing per frame.
- **DPR**: 2 for crisp UI/text, 1 for game/visualization where element count matters more than edge sharpness.
- **drawImage vs arc**: drawImage of a cached 40x40 circle is ~5x faster than drawing the arc live. Cache any shape drawn more than 10 times per frame.
- **Path2D vs rebuild**: Path2D saves ~30% on complex shapes (10+ segments). Not worth it for simple rects.
- **Text rendering**: A single `fillText` call with a 16px font costs roughly the same as 20 `fillRect` calls. Always cache text to an offscreen canvas if it appears more than once per frame.
- **Batch by style**: Changing `fillStyle` has a cost. Sort draw calls by color/style to minimize state changes.

## Performance
- **CPU bound**: Canvas 2D path tessellation and rasterization runs on the CPU (except on Chrome which has GPU-accelerated canvas behind a flag). The GPU only helps with `drawImage` compositing.
- **Memory**: Each canvas allocates width * height * 4 bytes. A 4K canvas at DPR 2 is ~132MB. Layer judiciously.
- **Profile with**: Chrome DevTools Performance tab. Look for "Paint" and "Composite Layers" in the timeline. Enable "Rendering > Paint flashing" to see what repaints.
- **When to abandon canvas for WebGL**: When you hit any of these: 10k+ independently-moving elements, per-pixel shader effects, 3D transforms, or complex blend modes that force CPU compositing. At that point, even a simple WebGL setup outperforms the best-optimized canvas 2D.

## Accessibility
```js
const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)');
if (prefersReduced.matches) {
  // Reduce particle count, slow animations, or render static
  budget.quality = 0.3;
}
```
- Interactive canvas elements need keyboard and screen reader support. Use a parallel invisible DOM structure or ARIA live regions to announce state changes.
- For purely decorative canvases, `<canvas aria-hidden="true" role="presentation">`.
- Provide a fallback `<canvas>This content requires canvas support.</canvas>` inside the tag.

## Anti-slop rules
1. Never call `getImageData` or `putImageData` inside a render loop. It stalls the GPU pipeline by 1-3ms per call.
2. Never create new `OffscreenCanvas` objects inside the render loop. Create them once at init.
3. Never use `ctx.font = ...` every frame with the same value. The browser re-parses the font string each time. Set once, or check before setting.
4. Never use `globalCompositeOperation` other than `source-over` unless you have profiled the cost. `multiply`, `screen`, `difference` all force CPU compositing on most browsers.
5. Never omit `beginPath()` before drawing a new shape. Without it, the previous path accumulates and every `stroke()`/`fill()` redraws all accumulated segments.
6. Never use `save()`/`restore()` when only transform state needs resetting. Use `setTransform(1,0,0,1,0,0)` instead -- it is cheaper.
7. Never assume canvas is hardware-accelerated. On many devices, canvas 2D is fully CPU-rasterized.
8. Never draw shadows (`shadowBlur`, `shadowColor`) on animated elements. Shadow rasterization is extremely expensive.

## Checklist
- [ ] DPR capped at 2 (or 1 for high-element-count scenes)
- [ ] Resize handler updates both canvas dimensions and CSS size
- [ ] Static content on separate canvas layer, redrawn only on change
- [ ] Complex repeated shapes pre-rendered to offscreen canvas
- [ ] `beginPath()` called before every new shape
- [ ] Text cached to offscreen canvas if drawn more than once per frame
- [ ] Frame budget monitored; quality gracefully degrades
- [ ] `prefers-reduced-motion` reduces animation intensity
- [ ] No `getImageData` in the render loop
