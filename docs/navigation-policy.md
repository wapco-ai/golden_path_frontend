# Haram navigation policy

The public policy is loaded before mounting from `/api/v1/navigation-settings`, validated, and cached for offline use. The defaults disable GPS, warn at a route discrepancy greater than 20 m (`snap_distance_m`), and use a 3 m arrival radius. Offline or malformed responses retain the last valid policy. Settings are edited in the existing administrator settings dialog and take effect on the next application load.

## Walking observations

A verified QR or a selected origin anchors the raw pedestrian position. Endpoint selection and live navigation have separate GPS gates. With GPS disabled, walking uses directed steps from the anchor. With GPS enabled, fresh and plausible fixes take priority. A stationary fix can yield to sustained motion. Reacquisition after a gap, a backward jump outside the base window or a lateral observation requires consistent samples. Within the configured departure distance, consistent parallel travel may advance instructions even when the marker is off the line. Stationary or sideways fixes alone cannot advance the walk. Beyond the boundary, progress holds and the first confirmed departure triggers recalculation. Directed steps can recover once their independent estimate returns to the corridor. Stale or repeated observations cannot advance a step.

## Marker and route

| Policy | Offline default | Purpose |
| --- | --- | --- |
| `marker_snap_m` | 5 m | Maximum walking display offset. Accepts 1–10 m. |
| `route_window_m` | 3 m | Base search window along the route, plus the time-based travel allowance. |
| `gps_progress_accuracy_m` | 6 m | Maximum reported GPS uncertainty for progress. |
| `reroute_distance_m` | 12 m | Inclusive lateral limit for walking progress. Beyond it, confirmed departure initiates rerouting. |
| `snap_distance_m` | 20 m | Existing discrepancy advisory. |

Above 5 m the selected maximum is available only within an identified courtyard interval between two consecutive access points on one floor segment. The marker must be more than 10 m from each boundary and on a straight, unambiguous approach with a fresh stable step course. Unknown areas, stale courses and bends retain the smaller of 5 m and the configured maximum. A confirmed departure or an ambiguous return leg keeps the measured position visible. Earlier policy responses receive a 5 m runtime fallback. The administrator form omits this field when connected to an older server.

Matched motion interpolates the accepted route fraction for 300 ms. The marker uses the first coordinate of the remaining line on each frame. A pause, route change, transfer or unmatched point cancels the animation. The 3 CSS pixel tolerance is a browser test of alignment. GPS, inertial estimates, QR references, image lookup and emergency reporting retain their separate input positions. The walking camera holds the accepted bearing during a turn of the phone in place.

## Final approach

Live walking instructions count down on the current floor segment and omit a distance when the location is uncertain or rounds to zero. A turn at the apex uses its action without a zero-metre count. The step preview retains its original length. GPS arrival requires the final segment and floor, endpoint proximity, sufficient accuracy and the configured sample count and dwell. A lateral offset greater than the reported accuracy (with a 1 m minimum allowance) excludes automatic arrival even inside the endpoint radius. Estimated arrival still requires confirmation. Enabled speech announces arrival once.

During walking guidance without GPS, an escalator with a valid server duration and landings changes floors automatically. Timing starts when tracked progress reaches the entrance, freezes during a pause, and guides from the server exit after the configured duration. Other transfers use the existing floor confirmation.

Pausing stores the raw position, route progress and last measured discrepancy. Without a new QR, resuming requires the user to confirm they are still at the pause location. Floor transfer remains an explicit user action. QR correction preserves the existing camera and cancellation behavior.

Validation covers motion-event navigation without GPS, arrival with missing or biased heading, progress after a distance warning, both panel states, pause/resume, settings persistence, hairpin projection, live completion on the destination floor and administrator-enabled GPS scenarios. Physical device accuracy has not been measured by these automated tests.
