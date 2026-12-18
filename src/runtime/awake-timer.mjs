// Counts only the time the Mac is awake. A gap between ticks longer than
// maxGapMs means the Mac slept (a dark wake dispatch freezes the child too),
// so the gap is not added to the elapsed time.
const systemClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};

export function startAwakeTimer(ms, onExpire, { tickMs = 1_000, maxGapMs = 30_000, clock = systemClock } = {}) {
  let elapsed = 0;
  let last = clock.now();
  const id = clock.setInterval(() => {
    const now = clock.now();
    const gap = now - last;
    last = now;
    elapsed += gap > maxGapMs ? tickMs : gap;
    if (elapsed >= ms) {
      clock.clearInterval(id);
      onExpire();
    }
  }, tickMs);
  return () => clock.clearInterval(id);
}
