// Closing prevents another tick and waits for the one already in progress.
export function periodicWorker(task, intervalMs) {
  let closed = false, inflight;
  function tick() {
    if (closed) return inflight;
    if (!inflight) inflight = Promise.resolve().then(task).finally(() => { inflight = undefined; });
    return inflight;
  }
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {tick, close() {
    closed = true;
    clearInterval(timer);
    return inflight;
  }};
}
