// Only count active time. Drop background gaps on resume and limit the
// distance that a single delayed frame can move the particles.
export function createClock() {
  let elapsed = 0;
  let lastDraw = 0;
  let nextDraw = 0;
  let resumed = true;
  return {
    get time() {
      return elapsed / 1000;
    },
    resume() {
      resumed = true;
    },
    advance(deltaMs: number, fps: number) {
      if (resumed) {
        resumed = false;
        lastDraw = elapsed;
        nextDraw = elapsed + 1000 / fps;
        return 0;
      }
      elapsed += Math.min(deltaMs, 64);
      if (elapsed + 1 < nextDraw) return 0;
      const step = elapsed - lastDraw;
      lastDraw = elapsed;
      const interval = 1000 / fps;
      nextDraw = Math.max(nextDraw + interval, elapsed + interval / 2);
      return step / 1000;
    },
  };
}
