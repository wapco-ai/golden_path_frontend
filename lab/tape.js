// Inputs are the time-stamped observations supplied to NavigationProgressTracker.
// A tape contains no executable actions, server URLs or storage snapshots.
export const FORMAT = 'golden-path/tracker-1';
export const MAX_BYTES = 64 * 1024 * 1024;
export const INITIAL_FIELDS = [
  'initialRouteM','distance','snappedGeo','routeDistance','walkDistance','walkStepAt',
  'walkGpsTimestamp','walkTrustedPosition','walkEstimated','walkDrAt','walkFix',
  'drGeometryPosition','display','unmatchedDr','resumeHistory','nearDismissed'
];

const xy = p => p && Number.isFinite(p.lng) && Number.isFinite(p.lat) ? [p.lng,p.lat] : null;

export function outcome(t, progress) {
  const origin = progress.rerouteFix ?? progress.drReroute;
  const accepted = t.routeDoors?.[t.passedDoors-1];
  return {
    decision: progress.arrived ? 'arrival' : origin ? 'reroute' : progress.lateralFix ? 'lateral' : progress.walkingFix ? 'gps'
      : progress.estimate ? 'step' : 'hold',
    next: progress.nextStep, along: t.along, marker: xy(t.display?.geo), position: xy(t.snappedGeo),
    pending: t.pendingDoor?.accessId ?? null, passed: t.passedDoors, lastAccess: accepted?.accessId ?? null,
    issue: t.walkIssue ?? null, review: Boolean(t.reviewDeparture), recovery: t.stall?.decision ?? null,
    origin: xy(origin), originError: origin?.accuracy ?? null, askArrival: Boolean(progress.askArrival),
    correction: progress.geometryCorrection?.correction ?? null, preserveDr: Boolean(progress.preserveDr)
  };
}
