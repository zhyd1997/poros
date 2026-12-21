# Canvas 2D Performance -- Reference

## Draw call cost hierarchy (measured on M1 MacBook, Chrome 126, 1080p DPR 2)
| Operation | Approx cost per call | Notes |
|---|---|---|
| `fillRect(x,y,w,h)` | ~0.002ms | Fastest shape draw |
| `drawImage(cached, x, y)` | ~0.003ms | GPU texture blit |
| `fill(path2d)` | ~0.005ms | Pre-built path, no tessellation |
| `arc() + fill()` | ~0.01ms | Tessellation + rasterize |
| `bezierCurveTo() + stroke()` | ~0.015ms | Curve tessellation |
| `fillText('Hello', x, y)` | ~0.05ms | Font rasterization |
| `getImageData(0,0,100,100)` | ~0.5ms | GPU readback stall |
| `putImageData(data, 0, 0)` | ~0.3ms | CPU to GPU upload |

At 16ms budget: ~800 `fillText`, ~1600 `arc+fill`, ~8000 `fillRect` per frame.

## Common gotchas

1. **`clearRect` does not reset the path**: If you call `clearRect` without `beginPath`, the old path persists and the next `fill()` redraws everything.
2. **OffscreenCanvas worker transfer**: `canvas.transferControlToOffscreen()` is one-way. Once transferred, the main thread cannot draw to that canvas. Use it only for dedicated render workers.
3. **Canvas memory limits**: iOS Safari caps total canvas memory at ~250MB across all canvases. A single 4K DPR-2 canvas uses ~132MB. Two of them will crash the tab.
4. **`willReadFrequently` hint**: Pass `{ willReadFrequently: true }` to `getContext('2d')` if you need `getImageData` frequently. This keeps the bitmap on the CPU, avoiding the GPU readback stall (but disabling GPU compositing).
5. **Image smoothing**: `ctx.imageSmoothingEnabled = false` is required for pixel-art scaling. Default `true` applies bilinear filtering to `drawImage`, which blurs pixel art.
6. **`setTransform` vs `resetTransform`**: `resetTransform()` resets to identity. `setTransform(a,b,c,d,e,f)` sets a specific matrix. Both are cheaper than `save()`/`restore()` when you only need transform changes.

## Additional recipes

### OffscreenCanvas in a Web Worker
Move rendering entirely off the main thread. The canvas stays responsive even during heavy main-thread work.
```js
// main.js
const canvas = document.getElementById('game');
const offscreen = canvas.transferControlToOffscreen();
const worker = new Worker('render-worker.js');
worker.postMessage({ canvas: offscreen, width: 800, height: 600 }, [offscreen]);

// render-worker.js
self.onmessage = (e) => {
  const { canvas, width, height } = e.data;
  const ctx = canvas.getContext('2d');
  canvas.width = width * 2;
  canvas.height = height * 2;
  ctx.scale(2, 2);

  function frame() {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#333';
    ctx.fillRect(100 + Math.sin(performance.now() * 0.001) * 50, 200, 40, 40);
    requestAnimationFrame(frame);
  }
  frame();
};
```

### Batch line rendering with single stroke
Draw many lines in a single path + stroke call instead of individual strokes.
```js
function drawGrid(ctx, w, h, step) {
  ctx.beginPath();
  ctx.strokeStyle = '#ddd';
  ctx.lineWidth = 0.5;
  for (let x = 0; x <= w; x += step) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  for (let y = 0; y <= h; y += step) {
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke(); // ONE stroke call for entire grid
}
// This is 50-100x faster than calling stroke() per line
```

### Spatial hash for visible-element culling
Only draw elements that overlap the viewport (for panned/zoomed canvases).
```js
class SpatialHash {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.map = new Map();
  }
  key(x, y) {
    return `${Math.floor(x / this.cellSize)},${Math.floor(y / this.cellSize)}`;
  }
  insert(entity) {
    const k = this.key(entity.x, entity.y);
    if (!this.map.has(k)) this.map.set(k, []);
    this.map.get(k).push(entity);
  }
  query(x, y, w, h) {
    const results = [];
    const x0 = Math.floor(x / this.cellSize);
    const y0 = Math.floor(y / this.cellSize);
    const x1 = Math.floor((x + w) / this.cellSize);
    const y1 = Math.floor((y + h) / this.cellSize);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const cell = this.map.get(`${cx},${cy}`);
        if (cell) results.push(...cell);
      }
    }
    return results;
  }
}

// Usage: only draw entities in the camera viewport
const hash = new SpatialHash(100);
entities.forEach(e => hash.insert(e));
const visible = hash.query(camera.x, camera.y, camera.w, camera.h);
// draw only `visible`, not all `entities`
```

### createImageBitmap for async decode
Decode images off the main thread before drawing them.
```js
async function loadAndDraw(url, ctx, x, y) {
  const res = await fetch(url);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);
  ctx.drawImage(bitmap, x, y);
  bitmap.close(); // free memory
}
```
