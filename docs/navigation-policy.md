# Haram navigation policy

The public policy is loaded before mounting from `/api/v1/navigation-settings`, validated, and cached for offline use. The defaults disable GPS, warn at a route discrepancy greater than 20 m (`snap_distance_m`), and use a 3 m arrival radius. Offline or malformed responses retain the last valid policy. Settings are edited in the existing administrator settings dialog and take effect on the next application load.

## Walking observations

A verified QR or a selected origin anchors the raw pedestrian position. Endpoint selection and live navigation have separate GPS gates. With GPS disabled, walking uses directed steps from the anchor. With GPS enabled, fresh and plausible fixes take priority. A stationary fix can yield to sustained motion. Reacquisition after a gap, a backward jump outside the base window or a lateral observation requires consistent samples. Within the configured departure distance, consistent parallel travel may advance instructions even when the marker is off the line. Stationary or sideways fixes alone cannot advance the walk. Beyond the boundary, progress holds and the first confirmed departure triggers recalculation. Directed steps can recover once their independent estimate returns to the corridor. Stale or repeated observations cannot advance a step.

## Marker and route

| Policy | Offline default | Purpose |
| --- | --- | --- |
| `marker_snap_m` | 5 m | Initial marker matching distance. Accepts 1–10 m. |
| `route_window_m` | 3 m | Base search window along the route, plus the time-based travel allowance. |
| `gps_progress_accuracy_m` | 6 m | Maximum reported GPS uncertainty for progress. |
| `reroute_distance_m` | 12 m | Inclusive lateral limit for walking progress. Beyond it, confirmed departure initiates rerouting. |
| `snap_distance_m` | 20 m | Existing discrepancy advisory. |

Above 5 m, a stable parallel GPS track can acquire the configured match on an unambiguous straight, more than 10 m from the segment ends, doors and transfers. In a known courtyard, stable directed steps can also establish this match. Only a previously matched courtyard track with stable GPS and no outward trend can retain it within the reported error allowance, capped by the rerouting distance. A dotted return hint uses a short forward section of an existing same-floor server alternative when it connects the marker to the remaining walk. No extra routing request is made for this hint.

Three directed steps (or the configured heading recovery count if higher) over at least two seconds can take over from stationary GPS. Fresh fixes use a short track to distinguish parallel movement from lateral jitter. After a gap, confirmed accurate fixes can recover beyond the ordinary search window using elapsed time since the last accepted fix on a clear straight leg. This does not widen initial acquisition.

Automatic walking rerouting requests only the primary route. A marginal two-sample departure needs more evidence when the position is uncertain. After a delayed response, the latest accepted position is checked against the first walking segment. One replacement request can be made from that position if the result is obsolete. The same departure is suppressed during cooldown until a confirmed return or a distinct departure. The server polyline is never rewritten.

Matched motion interpolates the accepted route fraction for 300 ms. The marker uses the first coordinate of the remaining line on each frame. A pause, route change, transfer or unmatched point cancels the animation. The 3 CSS pixel tolerance is a browser test of alignment. GPS, inertial estimates, QR references, image lookup and emergency reporting retain their separate input positions. The walking camera holds the accepted bearing during a turn of the phone in place. The arrow rotates independently relative to the rendered map bearing using fresh orientation, with GPS course or the accepted direction as fallback.

## Final approach

Live walking instructions count down on the current floor segment and omit a distance when the location is uncertain or rounds to zero. A turn at the apex uses its action without a zero-metre count. The step preview retains its original length. GPS arrival requires the final segment and floor, endpoint proximity, sufficient accuracy and the configured sample count and dwell. A lateral offset greater than the reported accuracy (with a 1 m minimum allowance) excludes automatic arrival even inside the endpoint radius. Estimated arrival still requires confirmation. Enabled speech announces arrival once.

During walking guidance without GPS, an escalator with a valid server duration and landings changes floors automatically. Timing starts when tracked progress reaches the entrance, freezes during a pause, and guides from the server exit after the configured duration. Other transfers use the existing floor confirmation.

Pausing stores the raw position, route progress and last measured discrepancy. Without a new QR, resuming requires the user to confirm they are still at the pause location. Floor transfer remains an explicit user action. QR correction preserves the existing camera and cancellation behavior.

Validation covers motion-event navigation without GPS, arrival with missing or biased heading, progress after a distance warning, both panel states, pause/resume, settings persistence, hairpin projection, live completion on the destination floor and administrator-enabled GPS scenarios. Physical device accuracy has not been measured by these automated tests.
