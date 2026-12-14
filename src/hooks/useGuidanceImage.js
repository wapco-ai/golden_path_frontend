import { useEffect, useRef, useState } from 'react';
import { fetchLandmarkViewImage } from '../services/landmarkViewImageService.js';
import { guidanceTurn, startGuidanceImagePolling } from '../services/guidanceImagePolling.js';
import { isNavigationGeo } from '../utils/rngNavigation.js';

export default function useGuidanceImage(request, baseKey, { repeat = true } = {}) {
  // A small bend should not clear the photo or restart polling. Compare against
  // the last reset, so a sequence of small bends still detects a turn.
  const heading = request?.heading;
  const [anchor, setAnchor] = useState({ baseKey, heading });
  const reset = baseKey !== anchor.baseKey || guidanceTurn(anchor.heading, heading);
  const reference = reset ? heading : anchor.heading;
  if (reset) setAnchor({ baseKey, heading });
  const contextKey = JSON.stringify([baseKey, reference]);
  const latest = useRef(request);
  latest.current = request;
  const enabled = isNavigationGeo(request?.geo) && Number.isFinite(request?.heading);
  const [state, setState] = useState({ key: null, data: null, error: null, loading: false });
  useEffect(() => {
    setState({ key: contextKey, data: null, error: null, loading: enabled });
    if (!enabled) return undefined;
    return startGuidanceImagePolling({
      repeat,
      readRequest: () => latest.current,
      fetchImage: fetchLandmarkViewImage,
      onResult: (data) => setState((previous) => ({ ...previous, data, error: null })),
      onError: (error) => setState((previous) => ({ ...previous, data: null, error })),
      // Keep the displayed image stable during background refreshes.
      // A fresh lookup object still lets failed downloads retry.
      onLoading: (loading) => setState((previous) =>
        previous.loading === loading || (loading && previous.data?.image?.url)
          ? previous : { ...previous, loading })
    });
  }, [contextKey, enabled, repeat]);
  // Do not render even one frame of the previous step/floor's image.
  return state.key === contextKey ? state : { data: null, error: null, loading: enabled };
}
