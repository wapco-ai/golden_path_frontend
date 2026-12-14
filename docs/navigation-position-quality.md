# Navigation position quality

Route geometry remains server-owned: door_access_points -> routing_nodes -> routing_edges_static. The client projects observations onto the returned polyline; it does not build edges from doors or alter a route to match GPS.

## Observation policy

- All GPS entry points retain acquisition time and reported accuracy, request high accuracy without cached fixes, and reject invalid, stale (>15 seconds), future or non-increasing timestamps. The map/origin may accept reported accuracy up to 25 m; automatic progress requires <=6 m and arrival <=3 m.
- Walking progress uses `route_window_m` and the elapsed travel allowance. The matching branch is bounded by the current segment and floor. A backward jump beyond the base window needs consistent fixes. Stable reverse steps may return to earlier instructions on the same segment.
- While walking, GPS arrival uses the active policy for radius, accuracy, sample count and dwell. The distance from the approach line must also be consistent with reported accuracy, subject to a 1 m minimum allowance. A displayed marker alone cannot trigger arrival. A confirmed inertial approach prompts the existing arrival decision. See [walking policy](navigation-policy.md).
- Resuming requires a new observation. Ambiguous nearby nonadjacent route legs require a better position or QR; successful resume seeds tracking at the revalidated along-route position.
- Hiding the application pauses the active trip with the existing pause control. Returning to the foreground requires explicit resume.

## QR and inertial estimates

- Registered QR links resolve ID, coordinates and floor through the server before mounting the application. URL coordinates cannot override the registered QR. Invalid/disabled lookups clear the previous QR. Numeric and poi_N cultural links retain the legacy POI lookup only after a QR 404.
- Route correction uses that same POI lookup for printed place QR codes. It requires the matching public place and its server coordinates and floor before recalculating to the selected destination.
- A QR capture time is not refreshed by a repeated lookup. A 2 m working allowance is assigned to a verified QR anchor; this is not proof of surveying accuracy or physical proximity to a shared link.
- Dead reckoning starts only with a fresh trusted GPS/QR anchor. The 0.7 m default stride is an estimate. Two consistent straight GPS-measured walks can calibrate stride (at least 20 steps, 20 m, 8 seconds, <=3 m GPS accuracy and combined endpoint allowance <=15% of distance). Turns invalidate the calibration segment.
- Dead reckoning expires after 60 seconds or 30 m, and uncertainty increases with distance. The 10 m cap is a conservative software budget, not a statistical accuracy guarantee. Automatic progress stops earlier when the 6 m budget is exceeded. Wheelchair/vehicle navigation does not translate phone steps into walking distance.
- Coarse GPS cannot replace a recent better anchor. Timestamp ordering and a speed/accuracy envelope reject implausible sequential GPS jumps.

## Local diagnostics

During a test trip with `?step-test=1`, listen for the window event `walking-decision`. Its detail contains elapsed time, step, floor, segment, sample ages, GPS accuracy, progress, display reason, offset, limit, source, arrival and rerouting status. This opt-in event has no raw coordinates or user identifiers. It is neither persisted nor sent to a service. Capture the build and effective policy with each test. A source change within one nearby departure and cooldown does not by itself warrant another request. Discard aborted or superseded responses.

## Validation and limits

Unit regressions cover parallel return legs, duplicate measurements, arrival debounce, bad GPS origins, anchor expiry, calibration, authoritative QR lookup, legacy cultural links and lookup races. Browser regressions cover continuous GPS motion, background pause, existing QR camera correction, pause/resume, floor transfers and unchanged controls.

No model-specific centimetre/metre accuracy is promised. GNSS reception, multipath, surveyed QR placement, phone bearing versus walking direction, browser permissions and sensor availability require on-site measurements. Browser tests do not replace a physical phone walk test.

References: [W3C Geolocation](https://www.w3.org/TR/geolocation/), [W3C Device Orientation](https://www.w3.org/TR/orientation-event/).
