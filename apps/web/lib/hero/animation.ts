import { createClock } from "./clock";
import { createRenderer } from "./renderer";

export function mountPassage(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const compact = window.matchMedia("(max-width: 899px)");
  const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
  const pointer = { x: 0, y: 0, strength: 0 };
  const clock = createClock();
  let render: ReturnType<typeof createRenderer>;
  let target = 0;
  let paused = false;
  let visible = false;
  let disposed = false;
  let active = false;
  let ticker: typeof import("gsap").gsap.ticker | undefined;
  let loading = false;

  function draw() {
    // Smoothly accelerate from the static first frame for 800 ms.
    const time = clock.time;
    const flow = time < 0.8 ? (time * time) / 1.6 : time - 0.4;
    render(flow, pointer);
  }
  function resize() {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const dpr = Math.min(window.devicePixelRatio, compact.matches ? 1.5 : 2);
    canvas.width = Math.round(bounds.width * dpr);
    canvas.height = Math.round(bounds.height * dpr);
    ctx!.setTransform(canvas.width / 600, 0, 0, canvas.height / 465, 0, 0);
    render = createRenderer(ctx!, compact.matches);
    draw();
    canvas.dataset.ready = "true";
  }
  function tick(_time: number, delta: number) {
    const step = clock.advance(delta, compact.matches ? 30 : 60);
    if (!step || !render) return;
    pointer.strength +=
      (target - pointer.strength) * (1 - Math.exp(-step * 14));
    draw();
  }
  function update() {
    const play =
      !disposed && visible && !document.hidden && !motion.matches && !paused;
    if (play && !ticker && !loading) {
      loading = true;
      void import("gsap")
        .then(({ gsap }) => {
          if (disposed) return;
          ticker = gsap.ticker;
          update();
        })
        .catch(() => {
          canvas.hidden = true;
          delete canvas.dataset.ready;
        });
    }
    if (!ticker || active === play) return;
    active = play;
    if (play) {
      clock.resume();
      ticker.add(tick);
    } else {
      ticker.remove(tick);
      pointer.strength = target = 0;
    }
  }
  function move(event: PointerEvent) {
    if (!active || !fine.matches || event.pointerType === "touch") return;
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) * 600) / rect.width;
    pointer.y = ((event.clientY - rect.top) * 465) / rect.height;
    target = 1;
  }
  function leave() {
    target = 0;
  }

  const size = new ResizeObserver(resize);
  const viewport = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    update();
  });
  size.observe(canvas);
  viewport.observe(canvas);
  document.addEventListener("visibilitychange", update);
  motion.addEventListener("change", update);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerleave", leave);
  canvas.addEventListener("pointercancel", leave);
  return {
    pause(value: boolean) {
      paused = value;
      update();
    },
    dispose() {
      disposed = true;
      update();
      size.disconnect();
      viewport.disconnect();
      document.removeEventListener("visibilitychange", update);
      motion.removeEventListener("change", update);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("pointercancel", leave);
    },
  };
}
