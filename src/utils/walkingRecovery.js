// With GPS enabled, the sensor service already accumulates drift (including
// calibrated stride). In step-only mode it reports the reference accuracy.
export function stepUncertainty(accuracy, distance, policy) {
  if (!Number.isFinite(accuracy) || accuracy < 0 || !Number.isFinite(distance) || distance < 0) return null;
  return policy.gps_enabled ? accuracy : accuracy + distance * policy.drift_per_meter;
}

export function isCurrentDeparture(tracker, episode, estimated) {
  return episode != null && (estimated ? tracker.drDeparture === episode
    : tracker.walkDeparture?.since === episode);
}
