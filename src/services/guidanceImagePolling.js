export function guidanceTurn(previous, current) {
  if (!Number.isFinite(previous) || !Number.isFinite(current)) {
    return Number.isFinite(previous) !== Number.isFinite(current);
  }
  const delta = Math.abs(current - previous) % 360;
  return Math.min(delta, 360 - delta) >= 15;
}

// One in-flight request, latest coordinates at each poll. Sensor updates must
// not continually abort/restart the request before it can finish.
export const startGuidanceImagePolling = ({
  readRequest, fetchImage, onResult, onError, onLoading,
  repeat = true, intervalMs = 1500, timeoutMs = 10000,
  schedule = setTimeout, cancel = clearTimeout
}) => {
  // Bound to one navigation context. The server revalidates the hint on every request.
  let previousImageId;
  let disposed = false;
  let timer;
  let controller;
  let deadline;
  const poll = async () => {
    if (disposed) return;
    controller = new AbortController();
    let timedOut = false;
    deadline = schedule(() => { timedOut = true; controller.abort(); }, timeoutMs);
    onLoading(true);
    try {
      const data = await fetchImage({ ...readRequest(), previousImageId, source: 'guidance_points', signal: controller.signal });
      previousImageId = data?.status === 'OK' && data.image?.url ? data.image.id : undefined;
      if (!disposed) onResult(data);
    } catch (error) {
      previousImageId = undefined;
      if (!disposed) onError(timedOut ? new Error('Guidance image request timed out.') : error);
    } finally {
      cancel(deadline);
      if (!disposed) {
        onLoading(false);
        if (repeat) timer = schedule(poll, intervalMs);
      }
    }
  };
  poll();
  return () => {
    disposed = true;
    cancel(timer);
    cancel(deadline);
    controller?.abort();
  };
};
