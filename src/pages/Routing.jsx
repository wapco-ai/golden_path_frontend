import { beginWalkingTrace, navigationTraceEnabled, signalNavigation, traceNavigation } from '../utils/navigationTrace.js';
import { walkingSessionFor } from '../services/walkingAccess.js';
import { install as installTripDiagnostics } from '../diagnostics/session.js';
import { createWalkableTrip, accessVersions } from '../services/walkableAreasService.js';
import { fetchLandmarkPlaces } from '../services/landmarkService.js';
import { getNavigationPolicy, getNavigationOptions, getPolicyVersion } from '../services/navigationPolicy.js';
import { submitEmergency } from '../services/emergencyService';
import { emergencyLocation } from '../utils/emergencyLocation.js';
import { gpsMeasurement, isFresh, validGeo, GPS_OPTIONS } from '../utils/locationQuality.js';
import FloorControl from '../components/map/FloorControl';
import { routeCoordinates as getRouteCoordinates, isMultifloor, multifloorSteps, activeRouteCoordinates } from '../utils/multifloorRoute';
import { withDoorStepInstructions } from '../utils/routeStepInstructions';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useUserAuthStore } from '../auth/user/userAuthStore';
import { FormattedMessage, useIntl } from 'react-intl';
import { formatEndpointLabel } from '../hooks/useRouteEndpointLabel';
import BackButton from '../components/common/BackButton';
import RouteMap from '../components/map/RouteMap';
import RngGuidanceImage from '../components/map/RngGuidanceImage';
import RngQrCorrection from '../components/map/RngQrCorrection';
import RngPauseControl from '../components/map/RngPauseControl';
import RngMapControls from '../components/map/RngMapControls';
import NavigationDecision from '../components/map/NavigationDecision';
import { matchesDestinationQr, originAnchor, validDestination, validPoint, WALK_FIX_MS, zeroTrip } from '../utils/navigationDecisions';
import { recordStartPosition, directAccess, waitForStartFix, isCurrentSelection, checkedFix } from '../services/originSelection';
import { START, accurateLimit, canKeepFirstLeg } from '../utils/startFix';
import RngTrackingNotice from '../components/map/RngTrackingNotice';
import { RngCorrectionSheet, RngProgressBar, RngWalkPill, walkLabels } from '../components/map/RngWalkFeedback';
import { walkingRoutePoint, walkingMarker, validWalkingOrigin, stepUncertainty, isCurrentDeparture, sameWalkingDeparture, rerouteProgress, matchesWalkingDestination, walkingSourcesExpired, reviewRecovery, walkingDestinationPresence, trackDestinationPresence, trackNearbyDestination, trackDismissedDrArrival } from '../utils/walkingRecovery';
import NavigationStepDiagnostics from '../components/map/NavigationStepDiagnostics.jsx';
import advancedDeadReckoningService, { DR_MAX_ANCHOR_AGE, DR_MAX_DISTANCE, DR_MAX_UNCERTAINTY } from '../services/AdvancedDeadReckoningService';
import { NavigationProgressTracker } from '../utils/navigationProgressTracker.js';
import '../styles/Routing.css';
import '../styles/RoutingStartButton.css';
import { buildRngTurnGuide, remainingGuideTurns, internalTurnCue, reserveTurnCue } from '../utils/rngVisualDirections';
import { stepActionLabel, StepArrow, StepList, turnName } from '../components/map/RngStepGuide';
import { useRouteStore } from '../store/routeStore';
import { useLangStore } from '../store/langStore';
import { getPointFloor } from '../utils/floors';
import useLocaleDigits from '../utils/useLocaleDigits';
import { toast } from 'react-toastify';
import ttsService from '../services/ttsService';
import { getRouteBuild, requestRouting } from '../services/routingService';
import { RouteRequestOwner } from '../utils/routeRequestOwner.js';
import { clearQrLocation, resolveScannedQrPoint, readQrPoint } from '../services/qrLocationService';
import { prepareQrReader } from '../services/qrReader';
import { doorEndpoint, doorRouteErrorMessage } from '../utils/doorRouteEndpoint';
import useGuidanceImage from '../hooks/useGuidanceImage.js';
import { NAVIGATION_IMAGE_OPTIONS } from '../services/landmarkViewImageService.js';
import { nextDemoStep, projectPointOnRoute, resolveNavigationFrame } from '../utils/rngNavigation.js';
import { finalStepDistanceMeters, liveStepInstruction, rngInternetMessages, rngMessages, rngQrMessages, rngPauseMessages, withPreviewArrivalInstruction } from '../utils/rngMessages.js';
import { pauseRouteKey, readPausedNavigation, savePausedNavigation, getResumePosition, getWalkingResumePosition, walkingResumeEvidence, getCorrectionPosition, resumeStepAt, backgroundResumeStation, backgroundEstimatedResume } from '../utils/rngPause.js';
import { getSessionFloor, setSessionFloor, subscribeToSessionFloor } from '../utils/sessionFloor';
import { finishTripHistory } from '../utils/navigationHistory';
import { estimateTravelSeconds, serverStepDuration } from '../utils/routeDuration.js';
import {
  buildRouteMSegments,
  getLineDistanceMeters, routeTotals,
  haversineMeters,
  normalizeRouteMSteps
} from '../utils/routeSegments';

const ROUTE_OVERVIEW_HISTORY_KEY = 'routingRouteOverviewHistory';

const rngForeground = () => window.location.hash.split('?')[0] === '#/rng' && !document.hidden;
const resumeSession = () => {
  const { sessionGeneration, user } = useUserAuthStore.getState();
  return { sessionGeneration, userId:user?.id, navigationKey:window.history.state?.key, hash:window.location.hash };
};

const remainingEscalatorTime = clock => Math.max(0, clock.remainingMs
  - (clock.startedAt === null ? 0 : performance.now() - clock.startedAt));

const readRouteQrAnchor = (origin) => {
  const point = readQrPoint();
  if (!point?.verified || !isFresh(point.timestamp, Date.now(), DR_MAX_ANCHOR_AGE)
    || origin?.source !== 'qr' || !origin.coordinates?.every((value, index) => value === point.coordinates[index])) return null;
  if (origin.qrCode && String(origin.qrCode) !== point.qrCode) return null;
  return { geo: { lat: point.coordinates[0], lng: point.coordinates[1] }, timestamp: point.timestamp, floor: point.floor,
    linked: sessionStorage.getItem('qrEntry') === 'link' || sessionStorage.getItem('locationEntrySource') === 'link' };
};

const RoutingPage = ({ stepPreviewActive = false }) => {
  const policy = getNavigationPolicy();
  const showStepDiagnostics = new URLSearchParams(window.location.search).get('step-test') === '1';
  const [snappedGeo, setSnappedGeo] = useState(null);
  const {
    origin, destination, routeSteps, routeGeo, alternativeRoutes, transportMode, gender
  } = useRouteStore();
  const pauseKey = useMemo(() => pauseRouteKey(routeGeo, destination, transportMode, gender),
    [routeGeo, destination, transportMode, gender]);
  const [pausedNavigation, setPausedNavigation] = useState(() => readPausedNavigation(pauseKey));
  const [pausedPreviewStep, setPausedPreviewStep] = useState(null);
  const pauseRef = useRef(pausedNavigation);
  const legRef = useRef(null);
  const backgroundPause = useRef(null);
  const foregroundAcquisition = useRef(null);
  const startForegroundResume = useRef(null);

  const [routeRequests] = useState(() => new RouteRequestOwner(kind => {
    const state = useRouteStore.getState();
    return {
      origin: state.origin, destination: state.destination, route: state.routeGeo,
      steps: state.routeSteps, mode: state.transportMode, gender: state.gender,
      floor: getSessionFloor(), pause: pauseRef.current,
      ...(['foreground-resume','walking'].includes(kind) && resumeSession()),
      // Ordinary instruction changes within a walking leg are safe.
      leg: ['walking', 'correction', 'qr'].includes(kind) ? legRef.current : null
    };
  }));
  const savedTransferTime = pausedNavigation?.escalatorRemainingMs;
  const escalatorClock = useRef(Number.isFinite(savedTransferTime) && savedTransferTime >= 0
    ? { step: pausedNavigation.step, remainingMs: savedTransferTime, startedAt: null } : null);
  const resumeRequest = useRef(null);
  const walkingRerouteRequest = useRef(null);
  const rerouteSeed = useRef(null);
  const lastDeparture = useRef(null);
  const [routeUpdate, setRouteUpdate] = useState(null);
  const [review, setReview] = useState(null);
  const [reviewed, setReviewed] = useState(Boolean(pausedNavigation?.dr?.reviewed));
  const [correcting, setCorrecting] = useState(false);
  const correctionRequest = useRef(null);
  const [correctionError, setCorrectionError] = useState(null);
  const reviewFixes = useRef(null);
  const clearReview = useCallback(() => {
    reviewFixes.current = null;
    setReviewed(false);
    setReview(null);
    setCorrectionError(null);
    correctionRequest.current?.abort();
    correctionRequest.current = null;
    setCorrecting(false);
  }, []);
  const cancelReroute = useCallback((keepCooldown = false) => {
    if (walkingRerouteRequest.current && !keepCooldown) lastDeparture.current = null;
    routeRequests.cancel('walking');
    walkingRerouteRequest.current?.abort();
    walkingRerouteRequest.current = null;
    setRouteUpdate(null);
  }, [routeRequests]);
  useEffect(() => {
    if (!routeUpdate || routeUpdate === 'rerouting') return;
    const id = setTimeout(() => setRouteUpdate(null), 3000);
    return () => clearTimeout(id);
  }, [routeUpdate]);
  const [isResuming, setIsResuming] = useState(false);
  const [resumeError, setResumeError] = useState(null);
  const gpsResumeAnchor = useRef(null);
  const [pendingResume, setPendingResume] = useState(null);
  const pauseEvidence = useRef(walkingResumeEvidence(pausedNavigation?.startedAt ?? Infinity));
  const resumeTrackingGraceUntil = useRef(0);
  const isPaused = Boolean(pausedNavigation);
  const updatePause = useCallback(value => {
    const presence = destinationPresence.current;
    destinationPresence.current = presence?.dismissed ? {...presence, exact:null, nearby:null} : null;
    estimatedDestinationPresence.current = null;
    setResumeError(null);
    pauseEvidence.current = walkingResumeEvidence(value?.startedAt ?? Infinity);
    pauseRef.current = value;
    setPausedNavigation(value);
    setPausedPreviewStep(null);
    savePausedNavigation(value);
  }, []);
  const saveActivePause = useCallback(snapshot => {
    const clock = escalatorClock.current;
    updatePause({ ...snapshot, escalatorRemainingMs: clock?.step === snapshot.step ? remainingEscalatorTime(clock) : null });
  }, [updatePause]);
  const cancelResume = useCallback(() => {
    rerouteSeed.current = null;
    cancelReroute();
    routeRequests.cancel();
    lastDeparture.current = null;
    resumeRequest.current?.abort();
    resumeRequest.current = null;
    correctionRequest.current?.abort();
    correctionRequest.current = null;
    setCorrecting(false);
    setIsResuming(false);
    setPendingResume(null);
  }, [cancelReroute, routeRequests]);
  useEffect(() => () => {
    routeRequests.cancel();
    resumeRequest.current?.abort();
    correctionRequest.current?.abort();
    walkingRerouteRequest.current?.abort();
  }, [routeRequests]);
  useEffect(() => useRouteStore.subscribe(() => routeRequests.invalidate()), [routeRequests]);
  useEffect(() => useUserAuthStore.subscribe(() => routeRequests.invalidate()), [routeRequests]);
  const intl = useIntl();
  const formatDigits = useLocaleDigits();
  const location = useLocation()
  const { accessToken, user } = useUserAuthStore();
  const routeMapRef = useRef(null);
  const rngMapContainer = useRef(null);
  const showMapNorth = useCallback(bearing => {
    if (!Number.isFinite(bearing)) return;
    const style = rngMapContainer.current?.style;
    const north = `${-((bearing % 360 + 360) % 360)}deg`;
    if (style && style.getPropertyValue('--rng-map-north') !== north) {
      style.setProperty('--rng-map-north', north);
    }
  }, []);
  const voiceOwner = useRef(0);
  const audioRef = useRef(typeof Audio !== 'undefined' ? new Audio() : null);
  const audioUrlRef = useRef(null);
  const arrivalAnnounced = useRef(false);
  const hasShownTtsErrorRef = useRef(false);
  const [largePhoto, setLargePhoto] = useState(false);
  const [isMapModalOpen, setIsMapModalOpen] = useState(true);
  const [isInfoModalOpen, setIsInfoModalOpen] = useState(!pausedNavigation);
  const infoModalRef = useRef(null);
  const infoDragRef = useRef({ active: false, startY: 0, lastY: 0, lastTime: 0, velocity: 0, moved: false });
  const [isInfoModalDragging, setIsInfoModalDragging] = useState(false);
  const [routeData, setRouteData] = useState(null);
  const [currentStep, setCurrentStep] = useState(pausedNavigation?.step ?? 0);
  const storedRouteSahns = sessionStorage.getItem('routeSahns')
    ? JSON.parse(sessionStorage.getItem('routeSahns'))
    : [];
  const [userLocation, setUserLocation] = useState(
    validPoint(origin) ? origin.coordinates : [36.2880, 59.6157]
  );
  const [prevInfoModalState, setPrevInfoModalState] = useState(true);
  const [wasInfoModalOpenBeforeSound, setWasInfoModalOpenBeforeSound] = useState(false);
  const [showEmergencyModal, setShowEmergencyModal] = useState(false);
  const [showSoundModal, setShowSoundModal] = useState(false);
  const [selectedEmergency, setSelectedEmergency] = useState(null);
  const [emergencyDescription, setEmergencyDescription] = useState('');
  const userSessionGeneration = useUserAuthStore(state => state.sessionGeneration);
  const emergencyInFlight = useRef(false);
  const emergencyRequest = useRef(null);
  const mountedRef = useRef(true);
  const [gpsTimestamp, setGpsTimestamp] = useState(null);
  const [drTimestamp, setDrTimestamp] = useState(null);
  const [drStep, setDrStep] = useState({ timestamp: null, distance: 0 });
  const [positionClock, setPositionClock] = useState(Date.now());
  const gpsFixRef = useRef(null);
  const walkingGpsRef = useRef(null);
  const [walkingGpsTimestamp, setWalkingGpsTimestamp] = useState(null);
  const lastDrFix = useRef(null);
  const confirmedLanding = useRef(null);
  const qrAnchorRef = useRef(readRouteQrAnchor(origin));
  const walkingStart = useRef(null);
  const qrButton = useRef(null);
  const [startSheetHeight, setStartSheetHeight] = useState(0);
  const [confirmStart, setConfirmStart] = useState(false);
  const starting = useRef(null);
  const [navigationStarting, setNavigationStarting] = useState(false);
  const startClickedAt = useRef(null);
  const stopAvailableAt = useRef(0);
  const traceStart = useCallback(stage => {
    traceNavigation('navigation.start', {stage, elapsedMs:Math.round(performance.now() - startClickedAt.current)});
  }, []);
  useEffect(() => {
    if (navigationStarting) traceStart('feedback');
  }, [navigationStarting, traceStart]);
  const pendingWalkingStart = useRef(null);
  const acceptedOrigin = useRef(null);
  const [confirmArrival, setConfirmArrival] = useState(false);
  const destinationPresence = useRef(null);
  const estimatedDestinationPresence = useRef(null);
  const dismissArrival = () => {
    const evidence = destinationPresence.current;
    if (evidence) {
      evidence.dismissed = true;
      evidence.dismissedGps = evidence.nearby?.confirmed
        ? {last:evidence.nearby.last,distance:evidence.nearby.distance} : null;
      evidence.dismissedDr = !evidence.dismissedGps && evidence.lastDr
        ? {...evidence.lastDr,exited:false} : null;
    }
    progressTracker.current.dismissArrival();
    setConfirmArrival(false);
  };
  const [walkingTrackingSource, setWalkingTrackingSource] = useState(null);
  const progressTracker = useRef(new NavigationProgressTracker());
  const activeSnapshot = useRef(null);
  const [confirmedProgress, setConfirmedProgress] = useState(null);
  const [liveRouteM, setLiveRouteM] = useState(null);
  const [routeDistance, setRouteDistance] = useState(null);
  const [showDistanceMessage, setShowDistanceMessage] = useState(false);
  const distanceMessageTimer = useRef(null);
  const [drAccuracy, setDrAccuracy] = useState(null);
  const resetProgress = useCallback((routeM = null, distance = 0, displayGeo = null, discrepancy = null, resume = false) => {
    const tracker = progressTracker.current;
    setConfirmArrival(false);
    const presence = destinationPresence.current;
    destinationPresence.current = presence?.dismissed ? {...presence, exact:null, nearby:null} : null;
    estimatedDestinationPresence.current = null;
    setConfirmStart(false);
    walkingStart.current = null;
    tracker.reset(routeM, distance, resume);
    tracker.snappedGeo = displayGeo;
    tracker.routeDistance = discrepancy;
    setConfirmedProgress(null);
    setLiveRouteM(routeM);
    setSnappedGeo(displayGeo);
    setRouteDistance(discrepancy);
  }, []);
  const [selectedSoundOption, setSelectedSoundOption] = useState('on');
  const [isRoutingActive, setIsRoutingActive] = useState(Boolean(pausedNavigation));
  const canPrepareQr = Boolean(destination?.coordinates && navigator.mediaDevices?.getUserMedia);
  useEffect(() => {
    if (canPrepareQr) void prepareQrReader().catch(() => {
      // Opening the scanner retries a failed background download.
    });
  }, [canPrepareQr]);
  const [isClosingEmergency, setIsClosingEmergency] = useState(false);
  const [isClosingSound, setIsClosingSound] = useState(false);
  const [showAllRoutesView, setShowAllRoutesView] = useState(false);
  const [showAlternativeRoutes, setShowAlternativeRoutes] = useState(false);
  const isOverviewMode = showAllRoutesView || showAlternativeRoutes;
  const [gpsPermission, setGpsPermission] = useState(null);
  const permissionMissing = gpsPermission === 'denied';
  const [is3DView, setIs3DView] = useState(pausedNavigation?.is3DView ?? Boolean(pausedNavigation));
  const [navigationZoom, setNavigationZoom] = useState(pausedNavigation?.navigationZoom);
  useEffect(() => {
    // Keep the pause object used by an in-flight resume unchanged.
    if (pausedNavigation) savePausedNavigation({ ...pausedNavigation, is3DView, navigationZoom });
  }, [pausedNavigation, is3DView, navigationZoom]);
  const [drPosition, setDrPosition] = useState(null);
  const [showAlternativeRoutesOnMap, setShowAlternativeRoutesOnMap] = useState(false);
  const [isDrActive, setIsDrActive] = useState(advancedDeadReckoningService.isActive);
  const [hasPreciseGps, setHasPreciseGps] = useState(false);
  const [userHeading, setUserHeading] = useState(null);
  const [isDemoMode, setIsDemoMode] = useState(false);
  const [hasArrived, setHasArrived] = useState(false);
  const finishNavigation = useCallback(() => {
    cancelResume();
    clearReview();
    setConfirmArrival(false);
    signalNavigation('arrival');
    setHasArrived(true);
    setIsRoutingActive(false);
    setIs3DView(false);
    advancedDeadReckoningService.stop();
  }, [cancelResume, clearReview]);

  // GPS offline notice dismissal state & refs
  const gpsNoticeRef = useRef(null);
  const [isGpsNoticeDismissed, setIsGpsNoticeDismissed] = useState(false);
  const [isGpsNoticeClosing, setIsGpsNoticeClosing] = useState(false);

  const [sessionFloor, setCurrentFloor] = useState(getSessionFloor);
  useEffect(() => subscribeToSessionFloor(floor => {
    routeRequests.invalidate();
    setCurrentFloor(floor);
  }), [routeRequests]);
  const navigate = useNavigate();

  const handleLandmarkSelection = useCallback(({ id, coords, title, place }) => {
    const params = new URLSearchParams({ id, lat: coords.lat, lng: coords.lng });
    navigate(`/location?${params}`, {
      state: {
        guidanceBackground: location,
        location: { id, title, floor: getPointFloor(place), coordinates: [coords.lat, coords.lng] }
      }
    });
  }, [location, navigate]);

  const handleBackNavigation = useCallback(() => {
    let overviewHistory = null;

    try {
      overviewHistory = JSON.parse(
        sessionStorage.getItem(ROUTE_OVERVIEW_HISTORY_KEY) || 'null'
      );
    } catch {
      overviewHistory = null;
    }

    sessionStorage.removeItem(ROUTE_OVERVIEW_HISTORY_KEY);

    const currentHistoryIndex = window.history.state?.idx;
    const routingHistoryIndex = overviewHistory?.routingHistoryIndex;
    const isReturnedRoutingEntry =
      overviewHistory?.routingPath === location.pathname &&
      Number.isInteger(currentHistoryIndex) &&
      Number.isInteger(routingHistoryIndex) &&
      currentHistoryIndex > routingHistoryIndex;

    if (isReturnedRoutingEntry && routingHistoryIndex > 0) {
      navigate((routingHistoryIndex - 1) - currentHistoryIndex);
      return;
    }

    navigate(-1);
  }, [location.pathname, navigate]);

  const stepListDialog = useRef(null);
  const restoreStepList = useRef(false);
  const openStepList = useCallback(() => {
    const dialog = stepListDialog.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    const list = dialog.querySelector('ol');
    const active = list?.querySelector('[aria-current="step"]');
    if (active) list.scrollTop = active.offsetTop - list.offsetTop;
  }, []);

  useEffect(() => {
    if (stepPreviewActive) {
      restoreStepList.current = true;
      stepListDialog.current?.close();
      return;
    }
    if (!restoreStepList.current || !stepListDialog.current) return;
    restoreStepList.current = false;
    openStepList();
  }, [openStepList, stepPreviewActive]);

  const handleRouteOverviewClick = useCallback((stepPreview) => {
    const routingHistoryIndex = window.history.state?.idx;

    sessionStorage.setItem(
      ROUTE_OVERVIEW_HISTORY_KEY,
      JSON.stringify({
        routingPath: location.pathname,
        routingHistoryIndex: Number.isInteger(routingHistoryIndex)
          ? routingHistoryIndex
          : null
      })
    );

    navigate('/rop', { state: { guidanceBackground: location, stepPreview } });
  }, [location, navigate]);

  const language = useLangStore(state => state.language);
  const rngText = rngMessages[language] || rngMessages.fa;
  const nearbyDestination = routeGeo?.properties?.nearbyDestination;
  const nearbyName = nearbyDestination ? formatEndpointLabel(intl, nearbyDestination.label) : null;
  const destinationName = destination?.name;
  const arrivalAnnouncement = nearbyDestination
    ? intl.formatMessage({id:'nearbyDestinationEndpoint'},{name:nearbyName
      || intl.formatMessage({id:'nearbyEndpointName'},{name:destinationName ?? ''}).trim()})
    : rngText.arrived;
  const finalStepContext = useCallback((step, previousStep, liveM) => {
    const meters = step?.type === 'stepArriveDestination'
      ? Math.round(finalStepDistanceMeters(routeGeo, step, previousStep, liveM)) : 0;
    return {
      nearby: Boolean(nearbyDestination), name: nearbyDestination ? nearbyName : destinationName,
      distance: meters > 0 ? intl.formatNumber(meters) : null
    };
  }, [intl, routeGeo, nearbyDestination, nearbyName, destinationName]);
  const qrText = rngQrMessages[language] || rngQrMessages.fa;
  const pauseText = rngPauseMessages[language] || rngPauseMessages.fa;
  useEffect(() => {
    if (pauseRef.current && pauseRef.current.key !== pauseKey) {
      cancelResume();
      updatePause(null);
      setIsRoutingActive(false);
      advancedDeadReckoningService.stop();
    }
  }, [pauseKey, cancelResume, updatePause]);
  const previousRoute = useRef(routeGeo);
  useEffect(() => {
    if (previousRoute.current === routeGeo) return;
    previousRoute.current = routeGeo;
    cancelResume();
    clearReview();
    gpsResumeAnchor.current = null;
    resetProgress();
    // Session hydration can replace the route object without changing the trip.
    if (pauseRef.current?.key === pauseKey) return;
    escalatorClock.current = null;
    qrAnchorRef.current = readRouteQrAnchor(origin);
    setCurrentStep(0);
    setIsDemoMode(false);
    setHasArrived(false);
    setIsRoutingActive(false);
    advancedDeadReckoningService.stop();
  }, [routeGeo, pauseKey, cancelResume, clearReview]);

  const formatViaItem = useCallback((item) => {
    if (typeof item === 'string' || typeof item === 'number') {
      return String(item);
    }

    if (!item || typeof item !== 'object') {
      return '';
    }

    const localizedOrRaw = (value) => {
      if (!value) return '';
      if (typeof value === 'string' || typeof value === 'number') {
        return String(value);
      }
      if (typeof value === 'object' && !Array.isArray(value)) {
        return value[language] || value.fa || value.en || Object.values(value)[0] || '';
      }
      return '';
    };

    return localizedOrRaw(item.title)
      || localizedOrRaw(item.name)
      || localizedOrRaw(item.label)
      || localizedOrRaw(item.subGroup)
      || localizedOrRaw(item.subGroupValue)
      || localizedOrRaw(item.properties?.title)
      || localizedOrRaw(item.properties?.name)
      || localizedOrRaw(item.properties?.subGroup)
      || localizedOrRaw(item.properties?.subGroupValue);
  }, [language]);

  const formatNamedViaItems = useCallback((viaItems) => {
    if (!Array.isArray(viaItems)) return '';

    const isUnnamedArea = (value) => {
      const cleaned = value.replace(/[\u200c\u200f]/g, '').trim();
      if (!cleaned) return true;
      if (/^area\s*\d*$/i.test(cleaned)) return true;
      if (/^\d+$/.test(cleaned)) return true;
      return false;
    };

    const uniqueNamedItems = [];
    const seen = new Set();

    viaItems
      .map(formatViaItem)
      .map(item => item?.trim())
      .filter(Boolean)
      .forEach((item) => {
        if (isUnnamedArea(item)) return;
        if (seen.has(item)) return;
        seen.add(item);
        uniqueNamedItems.push(item);
      });

    return uniqueNamedItems.join(' – ');
  }, [formatViaItem]);

  const [originalViewState, setOriginalViewState] = useState({
    zoom: is3DView ? 17 : 18,
    center: userLocation || [36.2880, 59.6157],
    pitch: is3DView ? 60 : 0,
    isAlternativeRoutes: false
  });

  const initialRouteCoordRef = useRef(null);

  const getRouteStartLocation = useCallback((geo = routeGeo) => {
    const startCoord = getRouteCoordinates(geo)?.[0];
    if (!Array.isArray(startCoord) || startCoord.length < 2) {
      return null;
    }

    const [startLng, startLat] = startCoord;
    if (!Number.isFinite(startLat) || !Number.isFinite(startLng)) {
      return null;
    }

    return [startLat, startLng];
  }, [routeGeo]);

  const getOriginStartLocation = useCallback(() => {
    const coords = origin?.coordinates;

    if (!Array.isArray(coords) || coords.length < 2) {
      return null;
    }

    const lat = Number(coords[0]);
    const lng = Number(coords[1]);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return null;
    }

    return [lat, lng];
  }, [origin]);

  const getNavigationStartLocation = useCallback((geo = routeGeo) => {
    if (geo?.properties?.nearbyOrigin) return getRouteStartLocation(geo);
    return getOriginStartLocation() || getRouteStartLocation(geo);
  }, [getOriginStartLocation, getRouteStartLocation, routeGeo]);



  const updateUserLocationToRouteStart = useCallback(() => {
    const startLocation = getNavigationStartLocation();
    if (!startLocation) {
      return false;
    }

    const [startLat, startLng] = startLocation;
    const startKey = `${startLat},${startLng}`;

    if (initialRouteCoordRef.current !== startKey) {
      setUserLocation([startLat, startLng]);
      initialRouteCoordRef.current = startKey;
    }

    return true;
  }, [getNavigationStartLocation]);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
        audioRef.current.src = '';
      }
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // Keep every step and GPS event synchronous. Coalesce only compass paints.
    let headingTimer = null;
    const remove = advancedDeadReckoningService.addListener(data => {
      if (data.type === 'orientationChanged') {
        if (headingTimer === null) headingTimer = setTimeout(() => {
          headingTimer = null;
          const heading = advancedDeadReckoningService.getHeading();
          if (Number.isFinite(heading)) setUserHeading(heading);
        }, 80);
        return;
      }
      traceNavigation('sensor.event',data);
      clearTimeout(headingTimer);
      headingTimer = null;
      if (Number.isFinite(data.positionTimestamp) && validGeo(data.geoPosition)
        && Number.isFinite(data.positionAccuracy) && data.positionAccuracy <= DR_MAX_UNCERTAINTY) {
        lastDrFix.current = {
          ...data.geoPosition, timestamp: data.positionTimestamp,
          accuracy: data.positionAccuracy, floor: getSessionFloor()
        };
      }
      setIsDrActive(data.isActive);
      setDrTimestamp(data.positionTimestamp);
      // A clock tick can render before React commits the following motion event.
      // Keep the distance paired with its own timestamp instead of reading the live counter.
      setDrStep(previous => previous.timestamp === data.stepTimestamp && previous.distance === data.walkedDistance
        ? previous : { timestamp: data.stepTimestamp, distance: data.walkedDistance });
      setDrAccuracy(data.positionAccuracy);
      if (data.geoPosition) setDrPosition(data.geoPosition);
      if (Number.isFinite(data.heading)) {
        setUserHeading(data.heading);
      }
    }, { includePath: false });
    mountedRef.current = true;
    const timer = setInterval(() => setPositionClock(Date.now()), 1000);
    const interrupt = () => {
      // Preview loading does not control a live trip and may finish hidden.
      if (routeRequests.current?.kind !== 'preview') cancelResume();
      const snapshot = activeSnapshot.current;
      if (snapshot && !pauseRef.current) {
        // A call can hide the page after the GPS callback but before React commits the marker.
        const fix = gpsFixRef.current;
        const pendingFix = !snapshot.gpsWalking && getNavigationPolicy().gps_enabled && fix && isFresh(fix.timestamp)
          && fix.floor === snapshot.frame.floor && fix.timestamp > (snapshot.renderedGpsAt ?? -Infinity)
          && fix.timestamp >= (advancedDeadReckoningService.positionTimestamp ?? -Infinity);
        const frame = pendingFix ? { ...snapshot.frame, markerGeo: null, markerMatched: false, geo: { lat: fix.lat, lng: fix.lng } } : snapshot.frame;
        saveActivePause({ ...snapshot, frame, reason: 'background', startedAt: Date.now() });
        const state = useRouteStore.getState();
        backgroundPause.current = { pause:pauseRef.current, route:state.routeGeo, steps:state.routeSteps,
          origin:state.origin, destination:state.destination, mode:state.transportMode, gender:state.gender,
          session:resumeSession(), permissions:advancedDeadReckoningService.activePermissions };
      }
      if (backgroundPause.current) backgroundPause.current.attempted = false;
      advancedDeadReckoningService.stop();
      setDrTimestamp(null);
    };
    const onVisible = () => { if (rngForeground()) startForegroundResume.current?.(); };
    const onVisibility = () => { if (document.hidden) interrupt(); else onVisible(); };
    const onNavigation = () => {
      if (routeRequests.current?.kind === 'foreground-resume') routeRequests.invalidate();
      if (!rngForeground() && !document.hidden) backgroundPause.current = null;
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', interrupt);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('hashchange', onNavigation);
    window.addEventListener('popstate', onNavigation);
    return () => {
      mountedRef.current = false;
      clearTimeout(headingTimer);
      remove();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', interrupt);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('hashchange', onNavigation);
      window.removeEventListener('popstate', onNavigation);
      advancedDeadReckoningService.stop();
    };
  }, [cancelResume, saveActivePause, routeRequests]);

  useEffect(() => {
    const voice = ++voiceOwner.current;
    const audioEl = audioRef.current;
    if (!audioEl) {
      return;
    }

    const stopPlayback = () => {
      audioEl.pause();
      audioEl.currentTime = 0;
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
      audioEl.src = '';
    };

    const steps = routeData?.steps || [];
    if (!hasArrived) arrivalAnnounced.current = false;
    if ((!isRoutingActive && !hasArrived) || isPaused || selectedSoundOption === 'off' || !steps[currentStep]) {
      stopPlayback();
      return;
    }
    if (hasArrived && arrivalAnnounced.current) return;

    const current = steps[currentStep];
    const alertDirections = new Set(['left', 'right', 'bend-left', 'bend-right', 'down', 'arrived']);
    if (!hasArrived && selectedSoundOption === 'alertOnly' && !alertDirections.has(current.direction)) {
      stopPlayback();
      return;
    }

    const segments = [];
    const currentInstruction = hasArrived ? arrivalAnnouncement
      : liveStepInstruction(current, rngText, finalStepContext(current, steps[currentStep - 1],
        progressTracker.current.display?.matched === false && progressTracker.current.display?.reason !== 'outside' ? null : progressTracker.current.display?.routeM));
    if (currentInstruction) segments.push(currentInstruction);
    if (!hasArrived && steps[currentStep + 1]) {
      const next = steps[currentStep + 1];
      const nextInstruction = liveStepInstruction(next, rngText, finalStepContext(next, current));
      if (nextInstruction) segments.push(intl.formatMessage({ id: 'nextStepAnnouncement' }, { instruction: nextInstruction }));
    }
    const textToSpeak = segments.join('. ').trim();

    if (!textToSpeak) {
      stopPlayback();
      return;
    }

    let isCancelled = false;

    const speak = async () => {
      try {
        stopPlayback();
        const audioBlob = await ttsService.fetchSpeech(textToSpeak, language ? { language } : {});
        if (isCancelled || voice !== voiceOwner.current || pauseRef.current) {
          return;
        }
        const objectUrl = URL.createObjectURL(audioBlob);
        audioUrlRef.current = objectUrl;
        audioEl.src = objectUrl;
        if (hasArrived) arrivalAnnounced.current = true;
        await audioEl.play();
      } catch (error) {
        if (!isCancelled) {
          console.error('Failed to play navigation audio', error);
          if (!hasShownTtsErrorRef.current) {
            // toast.error(intl.formatMessage({ id: 'ttsPlaybackError' }));
            hasShownTtsErrorRef.current = true;
          }
        }
      }
    };

    speak();

    return () => {
      isCancelled = true;
      audioEl.pause();
    };
  }, [arrivalAnnouncement, currentStep, finalStepContext, hasArrived, intl, isRoutingActive, isPaused, language, rngText, routeData?.steps, selectedSoundOption]);

  useEffect(() => {
    if (isDrActive) {
      setShowAlternativeRoutes(false);
    }
  }, [isDrActive]);

  const persistRouteData = useCallback((geo, steps, alternatives = [], sahns = [], newOrigin) => {
    useRouteStore.setState({
      routeGeo: geo, routeSteps: steps, alternativeRoutes: alternatives,
      ...(newOrigin && { origin: newOrigin })
    });
    if (newOrigin) sessionStorage.setItem('origin', JSON.stringify(newOrigin));
    sessionStorage.setItem('routeGeo', JSON.stringify(geo));
    sessionStorage.setItem('routeSteps', JSON.stringify(steps));
    sessionStorage.setItem('alternativeRoutes', JSON.stringify(alternatives));
    sessionStorage.setItem('routeSahns', JSON.stringify(sahns));
  }, []);

  const correctRouteFromQr = async (value, signal) => {
    cancelResume();
    const ticket = routeRequests.begin('qr', { signal });
    if (!ticket) return 'noRoute';
    try {
      const newOrigin = await resolveScannedQrPoint(value, language, ticket.controller.signal);
      if (!routeRequests.valid(ticket) || document.hidden) return 'noRoute';
      signalNavigation('qr', { floor:newOrigin?.floor, reason:newOrigin ? 'qr' : 'unavailable' });
      if (!newOrigin) return 'invalid';
      if (newOrigin.floor === null) return 'floor';
      const [lat,lng] = newOrigin.coordinates;
      if (resumeVerifiedBackgroundQr(currentInterruption(),ticket,
        {lat,lng,floor:newOrigin.floor,timestamp:newOrigin.timestamp,fromQr:true})) return;
      return await correctWalkingOrigin(newOrigin, ticket, 'qr');
    } finally { routeRequests.release(ticket); }
  };

  const correctWalkingOrigin = async (newOrigin, ticket, source) => {
    const { signal } = ticket.controller;
    if (!routeRequests.valid(ticket) || document.hidden) return 'noRoute';
    const floor = getSessionFloor();
    const [qrLat,qrLng] = newOrigin.coordinates;
    const snapshot = source === 'qr' && walkableTrip.current?.read(floor,gender,routeGeo);
    const publicDestinationQr = ['walk','walking'].includes(transportMode) && snapshot?.live
      && walkingDestinationPresence({...newOrigin,lat:qrLat,lng:qrLng},destination,routeGeo,floor,snapshot.areas,policy,Date.now(),'qr');
    if (!pauseRef.current && !routeGeo?.properties?.nearbyDestination
      && (publicDestinationQr || (!destination?.privateArea && matchesDestinationQr(newOrigin, destination, routeData?.steps, currentStep, floor, policy.arrival_radius_m)))) {
      if (!routeRequests.commit(ticket)) return 'noRoute';
      setCurrentStep(routeData.steps.length - 1);
      finishNavigation();
      return;
    }

    const destinationFloor = getPointFloor(destination, getPointFloor(routeSteps.at(-1), routeGeo?.properties?.floor));
    let result;
    try {
      result = await requestRouting({
        origin: newOrigin, destination: { ...destination, floor: destinationFloor },
        mode: transportMode, gender, lang: language, signal, allowNearbyDestination: true
      });
    } catch (error) {
      if (error.doorUnavailable) return doorRouteErrorMessage(error);
      if (error.status === 404 || error.status === 422) return 'noRoute';
      throw error;
    }
    if (!routeRequests.valid(ticket) || document.hidden || (source !== 'qr' && (pauseRef.current
      || getSessionFloor() !== newOrigin.floor))) return 'noRoute';
    const active = useRouteStore.getState();
    if (active.routeGeo !== routeGeo || active.destination !== destination
      || active.transportMode !== transportMode || active.gender !== gender) return;
    // The server may find a nearby start, but correction must keep the requested endpoint.
    if (result.geo?.properties?.nearbyDestination && !destination?.privateArea) return 'noRoute';
    if (!getRouteCoordinates(result.geo).length || !result.steps.length
      || !matchesWalkingDestination(result.geo, result.steps, { ...destination, floor: destinationFloor }, policy)) return 'noRoute';

    const [lat, lng] = newOrigin.coordinates;
    const geo = { lat, lng };
    const timestamp = source === 'gps' ? newOrigin.timestamp : Date.now();
    const accuracy = source === 'qr' ? policy.qr_accuracy_m : newOrigin.accuracy;
    if (source === 'gps' && !isFresh(timestamp)) return 'location';
    if (!routeRequests.commit(ticket)) return 'noRoute';
    gpsResumeAnchor.current = null;
    qrAnchorRef.current = source === 'qr' ? { geo, timestamp, floor: newOrigin.floor } : null;
    lastDrFix.current = null;
    confirmedLanding.current = null;
    escalatorClock.current = null;
    resetProgress();
    walkingStart.current = { geo, floor: newOrigin.floor, timestamp, accuracy, source };
    const manualGps = source === 'gps' && policy.gps_enabled ? { ...geo, timestamp, accuracy, floor: newOrigin.floor } : null;
    gpsFixRef.current = manualGps;
    walkingGpsRef.current = manualGps;
    setGpsTimestamp(manualGps?.timestamp ?? null);
    setHasPreciseGps(Boolean(manualGps));
    setUserLocation(newOrigin.coordinates);
    setUserHeading(null);
    setCurrentStep(0);
    setSessionFloor(newOrigin.floor);
    advancedDeadReckoningService.reset(geo, { timestamp, accuracy, mode: transportMode });
    if (source !== 'qr') setSnappedGeo(geo);
    clearReview();
    lastDeparture.current = null;

    // The route-change effect stops ordinary navigation. This replacement continues it.
    previousRoute.current = result.geo;
    if (pauseRef.current) {
      updatePause({
        ...pauseRef.current, key: pauseRouteKey(result.geo, destination, transportMode, gender),
        step: 0, escalatorRemainingMs: null, dr: { geo, accuracy, anchorTimestamp: timestamp, trusted: true,
          reference: { ...geo, accuracy, timestamp }, distance: 0, routeM: 0 },
        frame: { ...pauseRef.current.frame, geo, markerGeo: null, markerMatched: false, scopeGeo: geo, floor: newOrigin.floor, routeM: 0, heading: null }
      });
    }
    persistRouteData(result.geo, result.steps, result.alternatives, result.sahns, newOrigin);
    if (source === 'qr') toast.success(qrText.updated.replace('{place}', newOrigin.name));
    else setRouteUpdate('updated');
  };

  const changeReview = phase => {
    correctionRequest.current?.abort();
    correctionRequest.current = null;
    setCorrecting(false);
    setCorrectionError(null);
    setReview(phase);
  };

  const requestCorrection = async (source) => {
    if (correctionRequest.current || pauseRef.current || document.hidden
      || (routeRequests.current && routeRequests.current.kind !== 'walking')) return;
    const floor = getSessionFloor();
    const controller = new AbortController();
    const { signal } = controller;
    cancelReroute();
    const ticket = routeRequests.begin('correction', { controller });
    if (!ticket) return;
    correctionRequest.current = controller;
    signal.addEventListener('abort', () => {
      if (correctionRequest.current === controller) {
        correctionRequest.current = null;
        setCorrecting(false);
      }
    }, { once: true });
    setCorrecting(true);
    setCorrectionError(null);
    try {
      const location = source === 'gps'
        ? await getCorrectionPosition(signal)
        : routeMapRef.current?.getMap()?.getCenter();
      if (!routeRequests.valid(ticket)) return;
      if (!validGeo(location) || getSessionFloor() !== floor) throw new Error('location');
      const issue = await correctWalkingOrigin({
        coordinates: [location.lat, location.lng], source, floor,
        accuracy: source === 'gps' ? location.accuracy : policy.manual_accuracy_m,
        timestamp: location.timestamp ?? Date.now()
      }, ticket, source);
      if (issue && routeRequests.valid(ticket)) setCorrectionError(issue === 'location' ? 'location' : 'failed');
    } catch (error) {
      if (routeRequests.valid(ticket)) setCorrectionError(error.message === 'location' ? 'location' : 'failed');
    } finally {
      routeRequests.release(ticket);
      if (correctionRequest.current === controller) {
        correctionRequest.current = null;
        setCorrecting(false);
      }
    }
  };

  // Hydrate only missing data. A stale browser session must not overwrite
  // a new manual point, different door, floor or destination in the store.
  useEffect(() => {
    const active = useRouteStore.getState();
    if (active.routeGeo && active.routeSteps?.length && validPoint(active.origin) && validDestination(active.destination)) return;
    try {
      const read = key => JSON.parse(sessionStorage.getItem(key));
      const geo = read('routeGeo'), steps = read('routeSteps');
      if (!geo || !Array.isArray(steps) || !steps.length) return;
      const savedOrigin = read('origin'), savedDestination = read('destination');
      const matches = (current, saved) => !current || (saved
        && getPointFloor(current) === getPointFloor(saved)
        && JSON.stringify(doorEndpoint(current)) === JSON.stringify(doorEndpoint(saved))
        && (current.privateArea ? saved.privateArea && current.areaId === saved.areaId
          : !saved.privateArea && zeroTrip(current, saved)));
      if (!matches(active.origin, savedOrigin) || !matches(active.destination, savedDestination)) return;
      const from = active.origin || savedOrigin, to = active.destination || savedDestination;
      if (!validPoint(from) || !validDestination(to)) return;
      const alternatives = (read('alternativeRoutes') || []).map(a => ({
        ...a, from:a.from || from.name || '', to:a.to || to.name || ''
      }));
      useRouteStore.setState({origin:from, destination:to, routeGeo:geo, routeSteps:steps, alternativeRoutes:alternatives});
    } catch { /* An incomplete snapshot will be rebuilt from the active endpoints. */ }
  }, []);

  // Only one owner for rebuilding an absent preview. QR is a fallback when
  // there is no selected origin, never a competing second route request.
  useEffect(() => {
    const active = useRouteStore.getState();
    if (active.routeGeo && active.routeSteps?.length) return;
    const qr = !validPoint(origin) && readQrPoint();
    const available = qr?.verified && qr.floor !== null && isFresh(qr.timestamp, Date.now(), START.qrMs)
      && sessionStorage.getItem('qrEntry') !== 'link' && sessionStorage.getItem('locationEntrySource') !== 'link';
    const from = available ? { ...qr, name: intl.formatMessage({id:'mapCurrentLocationName'}) } : origin;
    if (!validPoint(from) || !validDestination(destination) || getPointFloor(from) === null) {
      if (qr) navigate('/mpr', {replace:true, state: validDestination(destination)
        ? {chooseOriginFor:destination} : available ? {chooseDestinationFor:from} : null});
      return;
    }
    const controller = new AbortController();
    const ticket = routeRequests.begin('preview', { controller });
    if (!ticket) return;
    const current = () => {
      const state = useRouteStore.getState();
      return routeRequests.valid(ticket) && state.origin === origin && state.destination === destination
        && state.routeGeo === routeGeo && state.transportMode === transportMode && state.gender === gender;
    };
    requestRouting({origin:from, destination, mode:transportMode, gender, lang:language,
      allowNearbyDestination:true, signal:controller.signal}).then(result => {
      if (!current()) return;
      if (!result.geo || !result.steps?.length) throw new Error('Empty route');
      if (!routeRequests.commit(ticket)) return;
      persistRouteData(result.geo, result.steps, result.alternatives, result.sahns || [], available ? from : undefined);
    }).catch(err => {
      if (!current() || err.name === 'AbortError') return;
      toast.error(intl.formatMessage({id: err.doorUnavailable ? doorRouteErrorMessage(err)
        : err.status && err.status < 500 ? 'noRouteFound' : 'generalErrorMessage'}));
    }).finally(() => routeRequests.release(ticket));
    return () => controller.abort();
  }, [origin, destination, routeGeo, routeSteps.length, transportMode, gender, language, intl, navigate, persistRouteData, routeRequests, sessionFloor]);

  const formatDurationFromSeconds = useCallback((durationSeconds) => {
    const normalizedSeconds = Math.max(0, Math.round(durationSeconds || 0));
    if (normalizedSeconds < 60) {
      return `${normalizedSeconds} ${intl.formatMessage({ id: 'secondsUnit' })}`;
    }

    const minutes = Math.floor(normalizedSeconds / 60);
    const seconds = normalizedSeconds % 60;
    if (seconds === 0) {
      return `${minutes} ${intl.formatMessage({ id: 'minutesUnit' })}`;
    }

    return `${minutes} ${intl.formatMessage({ id: 'minutesUnit' })} ${seconds} ${intl.formatMessage({ id: 'secondsUnit' })}`;
  }, [intl]);

  const buildStepInstruction = useCallback((baseInstruction, landmarkName, roundedDistance, hasPrebuiltInstruction = false) => {
    const normalizedBase = typeof baseInstruction === 'string' ? baseInstruction.trim() : '';

    if (hasPrebuiltInstruction || !landmarkName || roundedDistance <= 0) {
      return normalizedBase;
    }

    const landmarkSuffix = intl.formatMessage(
      { id: 'landmarkSuffix' },
      { name: landmarkName, distance: roundedDistance }
    );

    if (normalizedBase.includes(landmarkSuffix)) {
      return normalizedBase;
    }

    return normalizedBase ? `${normalizedBase}، ${landmarkSuffix}` : landmarkSuffix;
  }, [intl]);

  // Calculate total time in minutes from all steps
  const calculateTotalTime = useCallback((steps) => {
    if (!steps) return 0;

    const minuteUnit = intl.formatMessage({ id: 'minutesUnit' });
    const secondUnit = intl.formatMessage({ id: 'secondsUnit' });

    const totalSeconds = steps.reduce((acc, step) => {
      if (Number.isFinite(step?.durationSeconds)) {
        return acc + step.durationSeconds;
      }

      const timeStr = step?.time;
      if (!timeStr || typeof timeStr !== 'string') return acc;

      let stepSeconds = 0;
      const minuteMatch = timeStr.match(new RegExp(`(\\d+)\\s*${minuteUnit}`));
      const secondMatch = timeStr.match(new RegExp(`(\\d+)\\s*${secondUnit}`));
      if (minuteMatch) {
        stepSeconds += parseInt(minuteMatch[1], 10) * 60;
      }
      if (secondMatch) {
        stepSeconds += parseInt(secondMatch[1], 10);
      }

      return acc + stepSeconds;
    }, 0);

    return totalSeconds / 60;
  }, [intl]);

  const totals = useMemo(() => routeTotals({ geo: routeGeo, steps: routeSteps }, transportMode),
    [routeGeo, routeSteps, transportMode]);
  const alternativesData = useMemo(() => (alternativeRoutes || []).map((alt, index) => {
    const { distanceMeters, durationSeconds } = routeTotals(alt, transportMode);
    return {
      ...alt, id: index + 1,
      totalTime: formatDurationFromSeconds(durationSeconds),
      totalDistance: `${Math.round(distanceMeters)} ${intl.formatMessage({ id: 'meters' })}`,
      via: alt.via?.length ? alt.via : alt.sahns || []
    };
  }), [alternativeRoutes, transportMode, formatDurationFromSeconds, intl]);

  // Geometry-only responses use the current route, never an old trip's stored summary.
  useEffect(() => {
    if (!routeGeo || routeSteps.length) return;
    const dist = totals.distanceMeters;
    const minutes = (totals.durationSeconds ?? 0) / 60;
    setRouteData({
      sourceGeo: routeGeo,
      steps: [],
      totalTime: formatTotalTime(minutes),
      arrivalTime: calculateArrivalTime(minutes),
      totalDistance: `${Math.round(dist)} ${intl.formatMessage({ id: 'meters' })}`,
      alternativeRoutes: alternativesData,
      mode: transportMode
    });
  }, [routeGeo, routeSteps.length, transportMode, intl, totals, alternativesData]);

  const handleEmergencySubmit = async () => {
    if (emergencyInFlight.current) return;
    if (!selectedEmergency) {
      toast.error(intl.formatMessage({ id: 'emergencySelectType' }));
      return;
    }

    if (!emergencyDescription.trim()) {
      toast.error(intl.formatMessage({ id: 'emergencyEnterDetails' }));
      return;
    }
    const draftKey = JSON.stringify([userSessionGeneration, selectedEmergency, emergencyDescription.trim()]);
    if (emergencyRequest.current?.draftKey !== draftKey) {
      const now = Date.now();
      const location = emergencyLocation({
        walking: walkingGpsRef.current, confirmed: gpsFixRef.current,
        estimated: isDrActive && drPosition ? { ...drPosition, accuracy: drAccuracy, timestamp: drTimestamp } : null,
        floor: getSessionFloor(), now
      });
      emergencyRequest.current = {
        draftKey, payload: {
          requestId: crypto.randomUUID(), type: selectedEmergency,
          description: emergencyDescription.trim(),
          location
        }
      };
    }
    emergencyInFlight.current = true;
    try {
      await submitEmergency(emergencyRequest.current.payload);
      emergencyRequest.current = null;
      if (!mountedRef.current) return;
      toast.success(intl.formatMessage({ id: 'emergencySubmissionSuccess' }));
      setSelectedEmergency(null);
      setEmergencyDescription('');
      setShowEmergencyModal(false);
    } catch (error) {
      if (error?.response?.status === 422) emergencyRequest.current = null;
      if (mountedRef.current) toast.error(intl.formatMessage({ id: 'emergencySubmissionError' }));
    } finally {
      emergencyInFlight.current = false;
    }
  };

  const gpsWalking = policy.gps_enabled && ['walk', 'walking'].includes(transportMode);
  const walkingNoticeActive = gpsWalking && isRoutingActive && !isDemoMode && !hasArrived;
  const showGpsOffline = policy.gps_enabled && !isInfoModalOpen
    && (!navigator.geolocation || (permissionMissing && !walkingNoticeActive));

  useEffect(() => {
    if (!policy.gps_enabled || !navigator.geolocation || !navigator.permissions?.query) return;
    let active = true;
    let status;
    const onChange = () => setGpsPermission(status.state);
    navigator.permissions.query({ name: 'geolocation' }).then(result => {
      if (!active) return;
      status = result;
      // A watch callback may already have reported the result of the prompt.
      setGpsPermission(current => current ?? status.state);
      status.addEventListener?.('change', onChange);
    }).catch(() => { /* The GPS watch can report permission errors itself. */ });
    return () => {
      active = false;
      status?.removeEventListener?.('change', onChange);
    };
  }, [policy.gps_enabled]);

  // Dismiss GPS offline notice when tapping anywhere outside of it
  useEffect(() => {
    if (!showGpsOffline) return;

    const handleOutsideTap = (event) => {
      // Ignore if tap landed inside the notification itself
      if (gpsNoticeRef.current?.contains(event.target)) return;
      setIsGpsNoticeClosing(true);
      window.setTimeout(() => {
        setIsGpsNoticeDismissed(true);
        setIsGpsNoticeClosing(false);
      }, 250);
    };

    // Use capture so it runs before child handlers (e.g. buttons, map)
    document.addEventListener('pointerdown', handleOutsideTap, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutsideTap, true);
    };
  }, [showGpsOffline]);

  // Reset dismissal state when the GPS offline condition is cleared,
  // so the notice can appear again next time GPS goes offline.
  useEffect(() => {
    if (!showGpsOffline) {
      setIsGpsNoticeDismissed(false);
      setIsGpsNoticeClosing(false);
    }
  }, [showGpsOffline]);

  // Format total time as "X <minutes> Y <seconds>"
  const formatTotalTime = (totalMinutes) => formatDurationFromSeconds(totalMinutes * 60);

  // Calculate arrival time in HH:MM format with AM/PM indicator
  const calculateArrivalTime = (totalMinutes) => {
    const now = new Date();
    const arrival = new Date(now.getTime() + totalMinutes * 60000);

    let hours = arrival.getHours();
    const minutes = arrival.getMinutes().toString().padStart(2, '0');

    hours = hours % 12;
    hours = hours ? hours : 12;

    return `${hours}:${minutes}`;
  };

  const toRad = useCallback((deg) => (deg * Math.PI) / 180, []);
  const toDeg = useCallback((rad) => (rad * 180) / Math.PI, []);
  const bearing = useCallback((from, to) => {
    const [lng1, lat1] = from;
    const [lng2, lat2] = to;
    const y = Math.sin(toRad(lng2 - lng1)) * Math.cos(toRad(lat2));
    const x =
      Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
      Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }, [toDeg, toRad]);

  const computeTurn = useCallback((b1, b2) => {
    const diff = ((b1 - b2 + 540) % 360) - 180;
    const ad = Math.abs(diff);
    if (ad < 30) return 'up';
    if (ad > 150) return 'down';
    if (ad < 100) return diff > 0 ? 'left' : 'right';
    return diff > 0 ? 'bend-left' : 'bend-right';
  }, []);

  const normalizeInstructionSteps = useCallback((steps = []) => {
    const normalizedStepStart = intl.formatMessage({ id: 'stepStart' }).trim();
    const startAlias = new Set([
      normalizedStepStart,
      'شروع حرکت',
      'Start moving',
      'بدء الحركة',
      'حرکت شروع کریں'
    ]);

    const firstStep = steps[0];
    const firstInstruction = (firstStep?.instruction || '').trim();
    const firstTitle = (firstStep?.title || firstStep?.name || '').trim();
    const isStartPlaceholder =
      firstStep?.type === 'stepStart'
      || startAlias.has(firstInstruction)
      || startAlias.has(firstTitle);

    if (!isStartPlaceholder || steps.length <= 1) {
      return steps;
    }

    return steps.slice(0, -1).map((step, idx) => {
      const instructionSource = steps[idx + 1];

      return {
        ...step,
        instruction: instructionSource.instruction,
        services: instructionSource.services,
        type: instructionSource.type,
        title: instructionSource.title,
        name: instructionSource.name,
        landmark: instructionSource.landmark
      };
    });
  }, [intl]);

  const resolveLandmarkName = useCallback((step) => {
    const candidate =
      step?.landmark
      || step?.landmarkName
      || step?.landmark_name
      || step?.poi
      || step?.poiName
      || step?.poi_name
      || step?.referenceLandmark
      || step?.reference_landmark
      || null;

    if (!candidate) return null;
    if (typeof candidate === 'string') return candidate.trim() || null;
    if (typeof candidate === 'object') {
      const value = candidate.name || candidate.title || candidate.label || null;
      return typeof value === 'string' ? (value.trim() || null) : null;
    }

    return null;
  }, []);

  const resolveRouteMStepInstructionBase = useCallback((step, idx) => {
    const stepName = step?.name || step?.title;
    const stepTitle = typeof step?.title === 'string' ? step.title.trim() : '';

    if (typeof step?.instruction === 'string' && step.instruction.trim()) return step.instruction.trim();
    if (stepTitle) return stepTitle;
    if (!step?.type) return '';

    return intl.formatMessage(
      { id: step.type },
      { name: stepName, title: step?.title, num: idx + 1 }
    );
  }, [intl]);

  const buildDisplayStepFromRouteMSegment = useCallback((segment, idx, allSegments, routeCoords) => {
    const step = segment.step;
    const stepName = step?.name || step?.title;
    const distance = getLineDistanceMeters(segment.coordinates);
    const hasPrebuiltInstruction = typeof step?.instruction === 'string' && step.instruction.trim();
    const base = resolveRouteMStepInstructionBase(step, idx + 1);
    const landmarkName = resolveLandmarkName(step);
    const roundedDistance = Math.round(distance);
    const instruction = buildStepInstruction(base, landmarkName, roundedDistance, Boolean(hasPrebuiltInstruction));
    let direction = 'arrived';
    const nextSegment = allSegments[idx + 1];

    if (nextSegment?.coordinates?.length >= 2 && segment.coordinates?.length >= 2) {
      const b1 = bearing(
        segment.coordinates[Math.max(segment.coordinates.length - 2, 0)],
        segment.coordinates[segment.coordinates.length - 1]
      );
      const b2 = bearing(nextSegment.coordinates[0], nextSegment.coordinates[1]);
      direction = computeTurn(b1, b2);
    } else if (Array.isArray(routeCoords) && routeCoords.length >= 2 && idx < allSegments.length - 1) {
      const b1 = bearing(segment.coordinates[0], segment.coordinates[segment.coordinates.length - 1]);
      direction = computeTurn(b1, b1);
    }

    const durationSeconds = segment.durationSeconds ?? estimateTravelSeconds(distance, transportMode);

    return {
      id: idx + 1,
      type: step?.type,
      title: step?.title,
      name: stepName,
      instruction,
      distance: `${Math.round(distance)} ${intl.formatMessage({ id: 'meters' })}`,
      time: formatDurationFromSeconds(durationSeconds),
      durationSeconds,
      coordinates: segment.coordinates,
	  segmentId: step?.segmentId,
      floor: step?.floor,
      fromM: segment.fromM,
      toM: segment.toM,
      // This instruction describes the event at the end of the segment.
      previewAt: 'end',
      routeStep: step,
      doorId: step?.doorId ?? null,
      landmark: landmarkName,
      services: step?.services || {},
      direction: step?.maneuver || direction
    };
  }, [bearing, buildStepInstruction, computeTurn, formatDurationFromSeconds, intl, resolveLandmarkName, resolveRouteMStepInstructionBase, transportMode]);

  // One navigation frame feeds the image and map in both open/closed panel states.
  // In blind navigation, the raw DR estimate feeds the discrepancy calculation.
  const guideStep = routeData?.steps?.[currentStep];
  legRef.current = guideStep ? `${guideStep.segmentId ?? ''}|${guideStep.floor ?? sessionFloor}|${guideStep.type === 'stepChangeFloor' ? 'transfer' : 'leg'}` : null;
  useEffect(() => routeRequests.invalidate(), [routeRequests, guideStep?.segmentId, guideStep?.floor, guideStep?.type]);
  const browsingPause = isPaused && pausedPreviewStep !== null && Boolean(routeData?.steps?.[pausedPreviewStep]);
  const displayedIndex = browsingPause ? pausedPreviewStep : currentStep;
  const displayedStep = routeData?.steps?.[displayedIndex];
  const walkingTurns = ['walk', 'walking'].includes(transportMode);
  const turnGuide = useMemo(() => buildRngTurnGuide(routeData?.sourceGeo, routeData?.steps ?? [], walkingTurns),
    [routeData?.sourceGeo, routeData?.steps, walkingTurns]);
  const stepGuide = turnGuide[displayedIndex];
  const blindWalking = !policy.gps_enabled && ['walk', 'walking'].includes(transportMode);
  const escalator = blindWalking && isRoutingActive && !isDemoMode && routeData?.sourceGeo === routeGeo
    ? guideStep?.timedEscalator : null;
  const routePosition = escalator?.entry ?? snappedGeo;
  const routeOriginFloor = getPointFloor(origin, sessionFloor);
  const liveHeading = isDrActive ? advancedDeadReckoningService.getHeading() : null;
  const progressContext = `${pauseKey}|${guideStep?.segmentId ?? ''}|${guideStep?.floor ?? sessionFloor}`;
  const confirmedRouteM = policy.gps_enabled && confirmedProgress?.context === progressContext
    ? confirmedProgress.routeM : null;
  const trackingFrame = useMemo(() => pausedNavigation?.frame || resolveNavigationFrame({
    step: guideStep,
    stepIndex: currentStep,
    routeCoordinates: activeRouteCoordinates(routeGeo, guideStep),
    isRoutingActive, isDemoMode, hasArrived, isDrActive,
    drTimestamp: gpsWalking ? null : drTimestamp,
    gpsTimestamp: policy.gps_enabled && !gpsWalking ? gpsTimestamp : null, now: positionClock,
    drPosition: policy.gps_enabled ? drPosition : routePosition,
    confirmedRouteM,
    walking: walkingTurns,
    display: confirmedProgress?.context === progressContext ? confirmedProgress.display : null,
    liveRouteM: liveRouteM ?? progressTracker.current.routeM ?? 0,
    anchorGeo: (!policy.gps_enabled || gpsWalking) && routePosition ? routePosition
      : gpsResumeAnchor.current?.floor === sessionFloor ? gpsResumeAnchor.current.geo
        : qrAnchorRef.current?.floor === sessionFloor ? qrAnchorRef.current.geo : null,
    userLocation: gpsFixRef.current
      ? [gpsFixRef.current.lat, gpsFixRef.current.lng] : userLocation, userHeading, liveHeading,
    sessionFloor: isRoutingActive && !isDemoMode ? sessionFloor : routeOriginFloor
  }), [pausedNavigation, guideStep, currentStep, routeGeo, isRoutingActive, isDemoMode,
    hasArrived, isDrActive, drPosition, userLocation, userHeading, routeOriginFloor, sessionFloor, drTimestamp, gpsTimestamp, positionClock, liveRouteM, confirmedRouteM, confirmedProgress, progressContext, walkingTurns, routePosition, liveHeading, policy.gps_enabled, gpsWalking]);
  const navigationFrame = useMemo(() => browsingPause ? resolveNavigationFrame({
    step: displayedStep, stepIndex: displayedIndex,
    routeCoordinates: activeRouteCoordinates(routeGeo, displayedStep), sessionFloor: trackingFrame.floor
  }) : trackingFrame, [browsingPause, displayedStep, displayedIndex, routeGeo, trackingFrame]);
  useEffect(() => {
    if (isMultifloor(routeGeo) && (!isRoutingActive || isDemoMode)) setSessionFloor(navigationFrame.floor);
  }, [routeGeo, navigationFrame.floor, isRoutingActive, isDemoMode]);
  activeSnapshot.current = isRoutingActive && !isDemoMode && !isPaused
    ? {
      key: pauseKey, step: currentStep, frame: trackingFrame, startedAt: Date.now(), gpsWalking,
      renderedGpsAt: gpsTimestamp, is3DView, navigationZoom,
      dr: {
        geo: drPosition, accuracy: drAccuracy, distance: advancedDeadReckoningService.distanceSinceAnchor,
        trusted: Number.isFinite(advancedDeadReckoningService.anchorTimestamp), snappedGeo, reviewed,
        anchorTimestamp: advancedDeadReckoningService.anchorTimestamp,
        useEstimate: gpsWalking && progressTracker.current.walkEstimated,
        reference: progressTracker.current.walkTrustedPosition,
        routeM: liveRouteM, discrepancy: routeDistance
      }
    } : null;
  const effectiveHeading = navigationFrame.heading;
  const liveWalk = walkingTurns && navigationFrame.mode === 'live';
  const walkingAccess = confirmedProgress?.context === progressContext ? confirmedProgress : null;
  const markerGeo = liveWalk
    ? walkingMarker(navigationFrame, routeGeo, guideStep, sessionFloor, walkingAccess?.areas, walkingAccess?.requiresReview)
    : navigationFrame.markerGeo ?? navigationFrame.geo;
  // Do not interpolate from an invalidated position through a wall.
  const followDisplay = liveWalk && markerGeo != null && markerGeo === navigationFrame.markerGeo;
  useEffect(() => {
    if (isRoutingActive) traceNavigation('marker.frame',{geo:markerGeo,mode:navigationFrame.mode,floor:navigationFrame.floor,
      matched:navigationFrame.markerMatched,reason:navigationFrame.markerReason,routeM:navigationFrame.routeM,
      markerRouteM:navigationFrame.markerRouteM});
  }, [isRoutingActive, markerGeo?.lat, markerGeo?.lng, navigationFrame.mode, navigationFrame.floor,
    navigationFrame.markerMatched, navigationFrame.markerReason, navigationFrame.routeM, navigationFrame.markerRouteM]);
  const navigationLocation = useMemo(() => markerGeo
    ? [markerGeo.lat, markerGeo.lng] : liveWalk ? null : userLocation,
    [markerGeo?.lat, markerGeo?.lng, liveWalk, userLocation]);
  const routeImageKey = useMemo(() => JSON.stringify(routeGeo?.geometry || null), [routeGeo]);
  const previewingStep = navigationFrame.mode === 'preview' || navigationFrame.mode === 'demo';
  const guidanceContextKey = JSON.stringify([
    routeImageKey, displayedIndex, navigationFrame.mode, navigationFrame.floor, language,
    navigationFrame.mode === 'live' ? null : effectiveHeading,
    previewingStep ? navigationFrame.geo : null
  ]);
  const guidanceImage = useGuidanceImage({
    language, geo: navigationFrame.geo, scopeGeo: navigationFrame.scopeGeo, heading: effectiveHeading,
    floor: navigationFrame.floor, ...NAVIGATION_IMAGE_OPTIONS
  }, guidanceContextKey, { repeat: !previewingStep });
  const destinationPoiId = destination?.poiId ?? (destination?.fromLandmarkCard ? destination.value : null);
  const destinationPhotoEligible = !nearbyDestination && (hasArrived || (
    isRoutingActive && displayedIndex === routeData?.steps?.length - 1
    && displayedStep?.type === 'stepArriveDestination'
  ));
  const [destinationPhoto, setDestinationPhoto] = useState(null);
  useEffect(() => {
    if (!destinationPhotoEligible || !/^[1-9]\d*$/.test(String(destinationPoiId ?? ''))) {
      setDestinationPhoto(null);
      return undefined;
    }
    const controller = new AbortController();
    setDestinationPhoto(null);
    fetchLandmarkPlaces({ poiId: destinationPoiId, language, signal: controller.signal }).then(result => {
      const place = result?.places?.landmarkPlaces?.find(item => String(item.id) === String(destinationPoiId));
      if (!controller.signal.aborted && typeof place?.image === 'string' && place.image) {
        setDestinationPhoto({ id: String(destinationPoiId), url: place.image, title: place.title || place.name });
      }
    }).catch(() => { });
    return () => controller.abort();
  }, [destinationPoiId, destinationPhotoEligible, language]);
  const destinationLookup = destinationPhoto?.id === String(destinationPoiId)
    ? { image: { url: destinationPhoto.url }, content: { title: destinationPhoto.title } } : null;
  const imageLookup = destinationPhotoEligible && destinationLookup && (hasArrived || (
    !guidanceImage.loading && !guidanceImage.error && guidanceImage.data?.status === 'NO_MATCH'
  )) ? destinationLookup : guidanceImage.data;
  const guidanceImageUrl = imageLookup?.image?.url;

  useEffect(() => {
    const coords = getRouteCoordinates(routeGeo);
    if (!Array.isArray(coords) || coords.length === 0) {
      return;
    }

    if (!isDrActive && !hasPreciseGps && !gpsFixRef.current) {
      updateUserLocationToRouteStart();
    }

    if (coords.length > 1) {
      const initialHeading = bearing(coords[0], coords[1]);
      setUserHeading(initialHeading);
    }
  }, [bearing, hasPreciseGps, isDrActive, routeGeo, updateUserLocationToRouteStart]);

  // Load route data from JSON for initial display when no analyzed route exists
  useEffect(() => {
    if (routeSteps.length || routeGeo) return;
    fetch('./data/routeData.json')
      .then(response => response.json())
      .then(data => {
        const steps = data.route.steps;
        const totalMinutes = calculateTotalTime(steps);
        const formattedTotalTime = formatTotalTime(totalMinutes);
        const arrivalTime = calculateArrivalTime(totalMinutes);

        setRouteData({
          ...data.route,
          totalTime: formattedTotalTime,
          arrivalTime: arrivalTime
        });
      })
      .catch(error => console.error('Error loading route data:', error));
  }, [routeSteps.length, routeGeo]);

  // Build route data from stored steps
  useEffect(() => {
    if (!routeSteps || routeSteps.length === 0 || !routeGeo) return;
    const instructedSteps = withPreviewArrivalInstruction(withDoorStepInstructions(routeSteps, intl, routeGeo), intl, destinationName);
    const multi = multifloorSteps(routeGeo, instructedSteps, (step, idx) => intl.formatMessage({ id: step.type }, { name: step.name, title: step.title, num: idx + 1 }));
    if (multi) {
      const decorate = steps => steps.map(s => ({ ...s, distance: `${Math.round(s.distanceMeters)} ${intl.formatMessage({ id: 'meters' })}`, time: formatDurationFromSeconds(s.durationSeconds) }));
      const minutes = (totals.durationSeconds ?? 0) / 60;
      setRouteData({
        sourceGeo: routeGeo, steps: decorate(multi), instructionSteps: multi, mode: transportMode,
        totalTime: formatTotalTime(minutes), arrivalTime: calculateArrivalTime(minutes),
        totalDistance: `${Math.round(totals.distanceMeters)} ${intl.formatMessage({ id: 'meters' })}`,
        alternativeRoutes: alternativesData
      });
      return;
    }
    const coords = getRouteCoordinates(routeGeo);
    const [routeLng, routeLat] = coords[0] || [];
    const toLngLat = (coord) => {
      if (!Array.isArray(coord) || coord.length < 2) return null;

      const [first, second] = coord;
      if (!Number.isFinite(first) || !Number.isFinite(second)) return null;

      // Old selections saved display coordinates, including interpolated points off the vertex list.
      if (Math.hypot(first - routeLng, second - routeLat) < Math.hypot(second - routeLng, first - routeLat)) {
        return [first, second];
      }

      return [second, first];
    };

    const normalizeStepCoordinates = (stepCoordinates = []) => (Array.isArray(stepCoordinates) ? stepCoordinates : [])
      .map(toLngLat)
      .filter(Boolean);

    const getStepCoords = (stepIndex) => {
      const step = instructedSteps[stepIndex];
      if (Array.isArray(step?.coordinates?.[0])) {
        const normalizedCoordinates = normalizeStepCoordinates(step.coordinates);
        if (normalizedCoordinates.length >= 2) {
          return normalizedCoordinates;
        }
      }
      return coords.slice(stepIndex, stepIndex + 2);
    };

    const steps = instructedSteps.map((s, idx) => {
      const stepCoords = getStepCoords(idx);
      const distance = getLineDistanceMeters(stepCoords);
      const stepName = s.name || s.title;
      const hasPrebuiltInstruction = typeof s.instruction === 'string' && s.instruction.trim();
      const base = hasPrebuiltInstruction
        ? s.instruction
        : s.type
          ? intl.formatMessage(
            { id: s.type },
            { name: stepName, title: s.title, num: idx + 1 }
          )
          : '';
      const landmarkName = resolveLandmarkName(s);
      const roundedDistance = Math.round(distance);
      const instruction = buildStepInstruction(base, landmarkName, roundedDistance, Boolean(hasPrebuiltInstruction));
      let direction = 'arrived';
      if (idx < coords.length - 2) {
        const b1 = bearing(coords[idx], coords[idx + 1]);
        const b2 = bearing(coords[idx + 1], coords[idx + 2]);
        direction = computeTurn(b1, b2);
      }
      const durationSeconds = serverStepDuration(s) ?? estimateTravelSeconds(distance, transportMode);
      return {
        id: idx + 1,
        type: s.type,
        title: s.title,
        name: stepName,
        instruction,
        distance: `${Math.round(distance)} ${intl.formatMessage({ id: 'meters' })}`,
        time: formatDurationFromSeconds(durationSeconds),
        durationSeconds,
        coordinates: stepCoords,
        fromM: s.fromM,
        toM: s.toM,
        routeM: s.routeM,
		segmentId: s.segmentId,
        floor: s.floor,
        landmark: landmarkName,
        services: s.services || {},
        direction
      };
    });
    const routeMSegments = buildRouteMSegments(instructedSteps, coords);
    const displaySteps = routeMSegments.length
      ? routeMSegments.map((segment, idx) => buildDisplayStepFromRouteMSegment(segment, idx, routeMSegments, coords))
      : normalizeInstructionSteps(steps);
    const routeInstructionSteps = routeMSegments.length ? normalizeRouteMSteps(instructedSteps) : displaySteps;
    const totalMinutes = totals.durationSeconds != null ? totals.durationSeconds / 60 : calculateTotalTime(displaySteps);
    const totalDistance = Math.round(totals.distanceMeters);
    const formattedTotalTime = formatTotalTime(totalMinutes);
    const arrivalTime = calculateArrivalTime(totalMinutes);


    setRouteData({
      sourceGeo: routeGeo,
      steps: displaySteps,
      instructionSteps: routeInstructionSteps,
      totalTime: formattedTotalTime,
      arrivalTime,
      totalDistance: `${totalDistance} ${intl.formatMessage({ id: 'meters' })}`,
      alternativeRoutes: alternativesData,
      mode: transportMode
    });

    try {
      sessionStorage.setItem(
        'routeSummaryData',
        JSON.stringify({
          time: totalMinutes.toString(),
          distance: totalDistance.toString(),
          mode: transportMode
        })
      );
    } catch (err) {
      console.warn('failed to persist route summary', err);
    }
  }, [routeSteps, routeGeo, totals, alternativesData, transportMode, destinationName, resolveLandmarkName, formatDurationFromSeconds, calculateTotalTime, buildStepInstruction, normalizeInstructionSteps, buildDisplayStepFromRouteMSegment, intl, bearing, computeTurn]);


  // Update arrival time every minute
  useEffect(() => {
    if (!routeData || isPaused || hasArrived) return;

    const timer = setInterval(() => {
      const index = isRoutingActive ? currentStep : 0;
      const totalMinutes = index === 0 && totals.durationSeconds != null
        ? totals.durationSeconds / 60 : calculateTotalTime(routeData.steps.slice(index));
      const arrivalTime = calculateArrivalTime(totalMinutes);

      setRouteData(prev => ({
        ...prev,
        arrivalTime: arrivalTime
      }));
    }, 60000);

    return () => clearInterval(timer);
  }, [routeData, isPaused, hasArrived, isRoutingActive, currentStep, totals, calculateTotalTime]);

  // Continuous GPS tracking is independent of manual map selection.
  useEffect(() => {
    if (!policy.gps_enabled || !navigator.geolocation) return;
    let active = true;
    const watchId = navigator.geolocation.watchPosition((position) => {
      if (!active || !getNavigationPolicy().gps_enabled || document.hidden) return;
      if (pauseRef.current?.reason === 'background') {
        foregroundAcquisition.current?.receive(position);
        return;
      }
      signalNavigation('gps.sample', position.coords);
      setGpsPermission('granted');
      if (['walk', 'walking'].includes(useRouteStore.getState().transportMode)) {
        if (!walkingStart.current) recordStartPosition(position);
        const fix = gpsMeasurement(position, walkingGpsRef.current);
        const timestamp = position.timestamp;
        if (!isFresh(timestamp) || timestamp <= (walkingGpsRef.current?.timestamp ?? -Infinity)) return;
        const saved = gpsResumeAnchor.current;
        if (saved && timestamp < saved.resumedAt) return;
        // A rejected sample breaks a confirmation sequence without supplying a position.
        walkingGpsRef.current = { ...fix, timestamp, floor: getSessionFloor(),
          course: Number.isFinite(position.coords.heading) && position.coords.speed > 0
            ? position.coords.heading : null };
        if (pauseRef.current) {
          if (fix) pauseEvidence.current.push(fix, getSessionFloor());
          else pauseEvidence.current.reset();
        }
        setWalkingGpsTimestamp(timestamp);
        return;
      }
      const fix = gpsMeasurement(position, gpsFixRef.current);
      if (!fix) return;
      const saved = gpsResumeAnchor.current;
      if (saved && (fix.timestamp < saved.resumedAt || fix.accuracy > getNavigationPolicy().gps_progress_accuracy_m)) return;
      const geo = { lat: fix.lat, lng: fix.lng };
      const { accuracy, timestamp } = fix;
      const anchor = qrAnchorRef.current;
      if (anchor && timestamp <= anchor.timestamp) return;
      const dr = advancedDeadReckoningService;
      if (anchor && isFresh(anchor.timestamp, Date.now(), DR_MAX_ANCHOR_AGE) && !gpsFixRef.current) {
        const reference = isFresh(dr.positionTimestamp) ? dr.geoPosition : anchor.geo;
        if (accuracy > 6 || haversineMeters([geo.lng, geo.lat], [reference.lng, reference.lat]) > accuracy + 3) return;
      }
      if (!dr.processGpsData(geo, accuracy, timestamp)) return;
      gpsResumeAnchor.current = null;
      gpsFixRef.current = { ...fix, floor: getSessionFloor() };
      setGpsTimestamp(timestamp);
      setHasPreciseGps(true);
      setUserLocation([geo.lat, geo.lng]);
      if (Number.isFinite(position.coords.heading)) setUserHeading(position.coords.heading);
    }, (error) => {
      if (!active) return;
      signalNavigation('gps.unavailable', { reason:error?.code === 1 ? 'denied' : 'unavailable' });
      if (error?.code === 1) setGpsPermission('denied');
      if (pauseRef.current?.reason === 'background') {
        if (error?.code === 1) foregroundAcquisition.current?.fail();
        else foregroundAcquisition.current?.reset();
        return;
      }
      pauseEvidence.current.reset();
      if (!walkingStart.current) recordStartPosition(null);
      // Keep the last valid marker; its timestamp controls whether it can advance a route.
      setHasPreciseGps(false);
    }, GPS_OPTIONS);
    return () => { active = false; navigator.geolocation.clearWatch(watchId); };
  }, []);

  useEffect(() => {
    if (import.meta.env.VITE_TRIP_DIAGNOSTICS !== 'true') return;
    try {
      if (!window.gpTripDiagnostics) installTripDiagnostics(import.meta.env.VITE_DIAGNOSTICS_REVISION);
      signalNavigation('trip.context', {
        active:isRoutingActive && !isDemoMode && !hasArrived && Boolean(routeGeo),
        route:routeGeo, routeBuild:getRouteBuild(routeGeo), steps:routeSteps, paused:isPaused, floor:sessionFloor, step:currentStep,
        gpsEnabled:policy.gps_enabled, qr:origin?.source === 'qr', policyVersion:getPolicyVersion(),
      });
    } catch { /* Optional internal diagnostics cannot block navigation. */ }
  }, [isRoutingActive,isDemoMode,hasArrived,routeGeo,routeSteps,isPaused,sessionFloor,policy.gps_enabled,origin?.source,currentStep]);
  useEffect(() => () => signalNavigation('trip.context', null), []);

  const walkingTripRequired = !hasArrived && Boolean(routeGeo && routeSteps.length)
    && ['walk', 'walking'].includes(transportMode);
  useEffect(() => {
    if (walkingTripRequired && !isPaused) return beginWalkingTrace();
  }, [walkingTripRequired, isPaused]);

  useEffect(() => {
    if (!navigationTraceEnabled()) return;
    traceNavigation('route.context',{active:isRoutingActive,paused:isPaused,demo:isDemoMode,floor:sessionFloor,mode:transportMode,
      gpsEnabled:policy.gps_enabled,policy,options:getNavigationOptions(),
      steps:routeSteps.map(s=>{const step=s.routeStep??s;return {type:step.type,segmentId:step.segmentId,floor:step.floor,
        routeM:step.routeM,fromM:step.fromM,doorId:step.doorId,coord:step.coord};})});
  }, [routeGeo,routeSteps,sessionFloor,transportMode,isRoutingActive,isPaused,isDemoMode,policy]);
  const walkableTrip = useRef(null);
  const geometryFloor = isRoutingActive && !isDemoMode ? sessionFloor : routeOriginFloor;
  // Network notifications are transient; background geometry preparation
  // must not change the preview layout or delay an otherwise valid start.
  useEffect(() => {
    if (!isRoutingActive || isDemoMode || hasArrived) return;
    const toastId = 'rng-internet-offline';
    let notified = false;
    const check = () => {
      if (navigator.onLine === false) {
        if (notified) return;
        notified = true;
        toast.warn(rngInternetMessages[language] || rngInternetMessages.fa, {toastId, autoClose:6000});
      } else {
        notified = false;
        toast.dismiss(toastId);
      }
    };
    window.addEventListener('offline', check);
    window.addEventListener('online', check);
    check();
    return () => {
      window.removeEventListener('offline', check);
      window.removeEventListener('online', check);
      toast.dismiss(toastId);
    };
  }, [isRoutingActive, isDemoMode, hasArrived, language]);
  useEffect(() => {
    if (!walkingTripRequired) return;
    const session = walkingSessionFor(userSessionGeneration, user?.id, gender);
    const trip = createWalkableTrip(routeGeo, gender, routeSteps, undefined, undefined, session);
    walkableTrip.current = trip;
    return () => {
      walkableTrip.current = null;
      trip.close();
    };
  }, [walkingTripRequired, userSessionGeneration, user?.id, gender, routeGeo, routeSteps]);
  useEffect(() => {
    const trip = walkableTrip.current;
    let cancelled = false, stop;
    // React may replay effects before the first request has started.
    queueMicrotask(() => { if (!cancelled) stop = trip?.watch(geometryFloor); });
    return () => { cancelled = true; stop?.(); };
  }, [walkingTripRequired, userSessionGeneration, user?.id, gender, routeGeo, routeSteps, geometryFloor]);

  // An ordered passage needs current access geometry before the walk
  // starts. Preview data and layouts restored without grants are insufficient.
  const walkingGeometryReady = (floor, route = routeGeo, steps = routeSteps) => {
    const ordered = route?.properties?.doorPassages;
    const passages = Array.isArray(ordered) && ordered.length
      ? ordered : steps.map(step => step.routeStep ?? step);
    if (!passages.some(step => step.type === 'stepPassDoor' && getPointFloor(step) === floor)) return true;
    const snapshot = walkableTrip.current?.read(floor, gender, route);
    return Boolean(snapshot?.areas?.length && (snapshot.live || snapshot.leased));
  };

  // fromM is the real segment boundary, including unequal two-step routes.
  useEffect(() => {
    if (!isRoutingActive || isDemoMode || isPaused || pauseRef.current || routeData?.sourceGeo !== routeGeo) return;
    const seed = rerouteSeed.current;
    if (seed) {
      const active = useRouteStore.getState();
      const session = resumeSession();
      if (!rngForeground() || getSessionFloor() !== seed.floor
        || active.destination !== seed.destination || active.transportMode !== seed.mode || active.gender !== seed.gender
        || Object.keys(seed.session).some(key => seed.session[key] !== session[key])
        || (active.routeGeo !== seed.previousRoute && (active.routeGeo !== seed.route || active.routeSteps !== seed.steps
          || active.origin !== seed.origin))) {
        rerouteSeed.current = null;
        return;
      }
      // An older render can still run after the route store commits. Only
      // the first observation on the exact replacement can spend this seed.
      if (routeGeo !== seed.route || active.routeGeo !== seed.route || currentStep !== 0
        || sessionFloor !== seed.floor || routeSteps !== seed.steps) return;
      rerouteSeed.current = null;
      resetProgress(seed.fraction, seed.distance, seed.geo);
      Object.assign(progressTracker.current, seed.tracking);
    }
    const dr = advancedDeadReckoningService;
    const useDr = !policy.gps_enabled || (isDrActive && isFresh(drTimestamp, positionClock)
      && isFresh(dr.anchorTimestamp, positionClock, DR_MAX_ANCHOR_AGE)
      && drAccuracy <= DR_MAX_UNCERTAINTY && (!isFresh(gpsTimestamp, positionClock) || drTimestamp > gpsTimestamp));
    const measurement = useDr ? {
      ...drPosition, accuracy: drAccuracy,
      timestamp: isDrActive ? (policy.gps_enabled ? drTimestamp : drStep.timestamp) : null,
      positionTimestamp: drTimestamp, source: 'dead_reckoning',
      heading: dr.getHeading(), bridged: dr.stepUsedGyro,
      trusted: isFresh(dr.anchorTimestamp, Date.now(), DR_MAX_ANCHOR_AGE),
      distanceSinceAnchor: dr.distanceSinceAnchor
    }
      : isFresh(gpsTimestamp, positionClock) ? gpsFixRef.current : null;
    const step = routeData?.steps?.[currentStep];
    const fix = walkingGpsRef.current;
    const anchor = walkingStart.current ?? qrAnchorRef.current;
    const tracker = progressTracker.current;
    const now = Date.now();
    const walkingDr = gpsWalking && isDrActive && isFresh(drTimestamp, now)
      && drAccuracy <= DR_MAX_UNCERTAINTY && validGeo(drPosition)
      ? { ...drPosition, timestamp: drTimestamp, heading: dr.getHeading(now), accuracy: drAccuracy,
        trusted: isFresh(dr.anchorTimestamp, now, DR_MAX_ANCHOR_AGE), bridged: dr.stepUsedGyro } : null;
    const geometry = walkableTrip.current?.read(sessionFloor, gender, routeGeo, now);
    const walkableAreas = geometry?.areas ?? null;
    const liveAccess = geometry?.live && walkableAreas?.length;
    // A line reconstructed from instruction coordinates is not a routing edge.
    if ((gpsWalking || blindWalking) && routeGeo?.properties?.instructionOnly) {
      traceNavigation('dr.departureBlocked',{reason:'uncertified-route',floor:sessionFloor});
      return;
    }
    const activeCoordinates = activeRouteCoordinates(routeGeo,step);
    const progress = tracker.update({
      walkableAreas,
      reroutePending: Boolean(walkingRerouteRequest.current),
      measurement, steps: routeData?.steps, routeSteps, currentStep,
      doorPassages: routeGeo?.properties?.doorPassages,
      gpsWalk: gpsWalking ? {
        fix: fix?.floor === sessionFloor && (!anchor || fix.timestamp >= anchor.timestamp) ? fix : null,
        trustedAnchor: anchor?.floor === sessionFloor && isFresh(anchor.timestamp, now, DR_MAX_ANCHOR_AGE)
          ? { ...anchor.geo, timestamp: anchor.timestamp, accuracy: anchor.accuracy } : null,
        anchor: anchor?.floor === sessionFloor && isFresh(anchor.timestamp, Date.now(), DR_MAX_ANCHOR_AGE)
          ? { ...anchor.geo, timestamp: anchor.timestamp, accuracy: anchor.accuracy } : null,
        dr: walkingDr,
        distance: drStep.distance,
        stepTimestamp: isDrActive ? drStep.timestamp : null
      } : null,
      coordinates:activeCoordinates,
      context: `${pauseKey}|${step?.segmentId ?? ''}|${step?.floor ?? sessionFloor}`,
      floor: sessionFloor, mode: transportMode, now
    });
    if (navigationTraceEnabled() && (gpsWalking || blindWalking)) {
      traceNavigation('walking.decision',{
        decision:progress.arrived?'arrival':progress.rerouteFix||progress.drReroute?'reroute':progress.walkingFix?'gps':progress.estimate?'step':'hold',step:currentStep,nextStep:progress.nextStep,stepType:step?.type,segment:step?.segmentId,
        floor:sessionFloor,gpsEnabled:policy.gps_enabled,useDr,measurement,walkingDr,fix,drStep,anchorAt:dr.anchorTimestamp,
        heading:dr.getHeading(now),accuracy:drAccuracy,active:isDrActive,sensor:dr.getStepDiagnostics(),
        ...accessVersions(walkableAreas), policyVersion:getPolicyVersion(),
        geometrySource:geometry?.live?'live':geometry?.leased?'lease':geometry?'local':'unavailable',snapshotAge:geometry&&now-geometry.at,polygons:walkableAreas?.length??null,
        along:tracker.along,routeM:tracker.routeM,display:tracker.display,position:tracker.snappedGeo,
        routeDistance:tracker.routeDistance,issue:tracker.walkIssue,course:tracker.drCourse,
        correction:progress.geometryCorrection,estimate:progress.estimate,departure:progress.drReroute??progress.rerouteFix,
        uncertainty:stepUncertainty(drAccuracy,dr.distanceSinceAnchor,policy),rerouteDistance:policy.reroute_distance_m,
        warningLimit:policy.warning_uncertainty_m,source:tracker.walkingPositionSource(now,Number.isFinite(dr.getHeading(now)))});
    }
    if (progress.geometryCorrection && !progress.preserveDr) {
      const { lat, lng, timestamp, correction, expected } = progress.geometryCorrection;
      dr.applyWalkableCorrection({ lat, lng }, timestamp, correction, expected);
    }
    let awaitingArrival = false;
    if (gpsWalking || blindWalking) {
      const prior = destinationPresence.current;
      const arrival = prior?.route === routeGeo && prior.destination === destination
        && prior.session === userSessionGeneration && prior.floor === sessionFloor
        ? prior : {route:routeGeo,destination,session:userSessionGeneration,floor:sessionFloor};
      destinationPresence.current = arrival;
      const eligible = step && step.type !== 'stepChangeFloor' && liveAccess && !document.hidden;
      const estimate = walkingDr ?? measurement;
      const walkingEstimate = {...estimate,floor:sessionFloor};
      const directedStride = tracker.validStride && !tracker.geometryCorrection
        && tracker.displayCourse?.samples >= getNavigationOptions().heading_recovery_samples;
      if (eligible && directedStride && walkingDestinationPresence(walkingEstimate,destination,
        routeGeo,sessionFloor,walkableAreas,policy,now,'dr')) {
        estimatedDestinationPresence.current = {...walkingEstimate,context:progressContext,
          session:userSessionGeneration,route:routeGeo};
      } else if (!eligible || progress.walkingFix || progress.lateralFix
        || estimate?.timestamp > (estimatedDestinationPresence.current?.timestamp ?? Infinity)) {
        estimatedDestinationPresence.current = null;
      }
      const candidate = estimatedDestinationPresence.current;
      const publicEstimate = eligible && candidate?.context === progressContext
        && candidate.session === userSessionGeneration && candidate.route === routeGeo
        && walkingDestinationPresence(candidate,destination,routeGeo,sessionFloor,walkableAreas,policy,now,'dr');
      const arrivalFix = gpsWalking && eligible && fix?.timestamp >= (anchor?.timestamp ?? 0) ? fix : null;
      const previousGps = arrival.jumpAnchor ?? gpsFixRef.current;
      const elapsed = previousGps && arrivalFix ? (arrivalFix.timestamp - previousGps.timestamp) / 1000 : null;
      const gpsJump = elapsed > 0 && (arrival.jumpAnchor || elapsed * 1000 <= policy.measurement_max_age_ms)
        && haversineMeters([previousGps.lng,previousGps.lat],[arrivalFix.lng,arrivalFix.lat])
          > 3 * elapsed + previousGps.accuracy + arrivalFix.accuracy;
      if (arrivalFix) arrival.jumpAnchor = gpsJump ? previousGps : null;
      const exact = !gpsJump
        && walkingDestinationPresence(arrivalFix,destination,routeGeo,sessionFloor,walkableAreas,policy,now,'gps');
      arrival.exact = exact ? trackDestinationPresence(arrival.exact,arrivalFix,policy) : null;
      if (arrival.exact?.confirmed && !arrival.dismissed) {
        gpsFixRef.current = {...arrivalFix,floor:sessionFloor};
        arrival.finalGps = gpsFixRef.current;
        setGpsTimestamp(arrivalFix.timestamp);
        setUserLocation([arrivalFix.lat,arrivalFix.lng]);
        setCurrentStep(routeData.steps.length - 1);
        finishNavigation();
        return;
      }
      const approach = !gpsJump && walkingDestinationPresence(arrivalFix,destination,routeGeo,sessionFloor,walkableAreas,policy,now,'gps-approach');
      arrival.nearby = approach ? trackNearbyDestination(arrival.nearby,arrivalFix,destination,policy,publicEstimate,arrival.dismissedGps) : null;
      let drReturned = false;
      // Use the endpoint that supported the dismissed prompt, including
      // the routed finish for a route-based DR estimate.
      const drEndpoint = arrival.dismissedDr?.endpoint
        ?? (publicEstimate ? [...destination.coordinates].reverse() : activeCoordinates.at(-1));
      if (eligible && directedStride && estimate?.trusted && !estimate.bridged && validGeo(estimate)
        && isFresh(estimate.timestamp,now) && drEndpoint && getPointFloor(destination) === sessionFloor) {
        arrival.lastDr = {timestamp:estimate.timestamp,endpoint:drEndpoint,
          distance:haversineMeters([estimate.lng,estimate.lat],drEndpoint)};
        if (arrival.dismissedDr) {
          arrival.dismissedDr = trackDismissedDrArrival(arrival.dismissedDr,arrival.lastDr,
            policy.arrival_radius_m,publicEstimate || tracker.estimatedNear);
          drReturned = arrival.dismissedDr === null;
        }
      }
      if (arrival.nearby?.away >= 2 || drReturned) {
        arrival.dismissed = false;
        arrival.dismissedGps = null;
        arrival.dismissedDr = null;
        tracker.nearDismissed = false;
      }
      const source = tracker.walkingPositionSource(now,Number.isFinite(dr.getHeading(now)));
      setWalkingTrackingSource(source);
      const directedArrival = (progress.askArrival || publicEstimate)
        && Number.isFinite(dr.getHeading(now)) && isFresh(dr.anchorTimestamp,now,DR_MAX_ANCHOR_AGE);
      awaitingArrival = Boolean(!arrival.dismissed && getPointFloor(destination) === sessionFloor
        && (publicEstimate || arrival.nearby?.confirmed));
      setConfirmArrival(Boolean(awaitingArrival || (!arrival.dismissed && directedArrival
        && getPointFloor(destination) === sessionFloor)));
    }
    const { context, confirmedRouteM: routeM, display } = tracker;
    const requiresReview = Boolean(tracker.drDeparture?.requiresReview);
    setConfirmedProgress(previous => previous?.context === context && previous.routeM === routeM && previous.display === display
      && previous.areas === walkableAreas && previous.requiresReview === requiresReview
      ? previous : { context, routeM, display, areas: walkableAreas, requiresReview });
    setLiveRouteM(tracker.routeM);
    setSnappedGeo(tracker.snappedGeo);
    setRouteDistance(tracker.routeDistance);
    if (progress.nextStep !== currentStep) setCurrentStep(progress.nextStep);
    const confirmedFix = progress.walkingFix ?? progress.lateralFix ?? progress.rerouteFix;
    if (confirmedFix) {
      if (reviewed || review === 'confirm') {
        reviewFixes.current = reviewRecovery(reviewFixes.current, progress.walkingFix?.timestamp,
          Math.min(WALK_FIX_MS, policy.measurement_max_age_ms));
        if (reviewFixes.current?.samples >= getNavigationOptions().gps_recovery_samples
          && !correctionRequest.current && routeRequests.current?.kind !== 'qr') clearReview();
      }
      const { lat, lng, accuracy, timestamp } = confirmedFix;
      gpsFixRef.current = confirmedFix;
      gpsResumeAnchor.current = null;
      setGpsTimestamp(timestamp);
      setHasPreciseGps(true);
      setUserLocation([lat, lng]);
      if (!progress.preserveDr) dr.applyAcceptedWalkingGps({ lat, lng }, accuracy, timestamp);
    }

    if (gpsWalking && !confirmedFix && (progress.estimate || (fix && fix.timestamp > (reviewFixes.current?.timestamp ?? Infinity)))) {
      reviewFixes.current = null;
    }
    const nearbyEnd = nearbyDestination && activeCoordinates.at(-1);
    const preciseNearby = gpsWalking && progress.arrived && nearbyEnd && walkingDestinationPresence(fix,
      {coordinates:[...nearbyEnd].reverse(),floor:getPointFloor(nearbyDestination,getPointFloor(destination,step?.floor))},
      routeGeo,sessionFloor,walkableAreas,policy,now,'gps-nearby-finish');
    if (progress.arrived && (!gpsWalking || (preciseNearby && !destinationPresence.current?.dismissed))) {
      finishNavigation();
      return;
    }

    if (awaitingArrival) {
      if (walkingRerouteRequest.current) cancelReroute();
      return;
    }

    // A change of source cannot create a duplicate in the same departure area.
    const pending = walkingRerouteRequest.current;
    if (pending && (!routeRequests.valid(pending.ticket) || !isCurrentDeparture(tracker, pending.episode, pending.estimated))) {
      traceNavigation('reroute.cancel',{reason:'departure-or-request-context-changed',estimated:pending.estimated});
      cancelReroute(true);
    }
    const departure = progress.rerouteFix ?? progress.drReroute;
    const estimated = Boolean(progress.drReroute);
    const cooldownMs = getNavigationOptions().reroute_cooldown_ms;
    if (lastDeparture.current && (progress.walkingFix || progress.estimate) && tracker.display?.matched
      && tracker.along > policy.route_window_m) lastDeparture.current = null;
    const repeated = sameWalkingDeparture(lastDeparture.current, departure,
      sessionFloor, policy.reroute_distance_m, cooldownMs);
    if (showStepDiagnostics && (gpsWalking || blindWalking)) {
      window.dispatchEvent(new CustomEvent('walking-decision', { detail: {
        time: performance.now(), step: currentStep, nextStep: progress.nextStep, floor: sessionFloor,
        segment: step?.segmentId, along: tracker.along, confirmed: tracker.confirmedRouteM,
        source: tracker.walkingPositionSource(now, Number.isFinite(dr.getHeading(now))),
        gpsAge: fix && now - fix.timestamp, accuracy: fix?.accuracy, stepAge: drStep.timestamp && now - drStep.timestamp,
        courseAge: tracker.displayCourse && now - tracker.displayCourse.timestamp,
        position: tracker.display?.reason, offset: tracker.display?.offsetM, limit: tracker.display?.limitM,
        decision: tracker.walkIssue ?? (progress.lateralFix ? 'lateral' : progress.walkingFix ? 'gps'
          : progress.estimate ? 'step' : departure ? 'departure' : tracker.walkRecovery ? 'recovering' : 'hold'),
        walkable: walkableAreas === null ? 'unavailable' : !geometry.live ? 'local' : walkableAreas.length ? 'ready' : 'empty',
        corrected: Boolean(progress.geometryCorrection), heading: dr.getHeading(now),
        uncertainty: stepUncertainty(drAccuracy, dr.distanceSinceAnchor, policy),
        rerouteDistance: policy.reroute_distance_m, warningLimit: policy.warning_uncertainty_m,
        arrived: progress.arrived, repeated, pending: Boolean(walkingRerouteRequest.current)
      } }));
    }
    if (!departure || !liveAccess || routeRequests.current || walkingRerouteRequest.current || correctionRequest.current || document.hidden
      || repeated) {
      if (departure) traceNavigation('reroute.blocked',{reason:!liveAccess?'no-live-access':'busy-or-cooldown',origin:departure,estimated,owner:routeRequests.current?.kind,
        pending:Boolean(walkingRerouteRequest.current),correction:Boolean(correctionRequest.current),hidden:document.hidden,repeated,cooldownMs});
      return;
    }
    const controller = new AbortController();
    const episode = estimated ? tracker.drDeparture : tracker.walkDeparture?.since;
    if (episode == null || !isCurrentDeparture(tracker, episode, estimated)) {traceNavigation('reroute.blocked',{reason:'invalid-departure-episode',estimated});return;}
    const ticket = routeRequests.begin('walking', { controller });
    if (!ticket) {traceNavigation('reroute.blocked',{reason:'request-owner-unavailable'});return;}
    const pendingRequest = { episode, estimated, ticket, abort: () => controller.abort() };
    walkingRerouteRequest.current = pendingRequest;
    controller.signal.addEventListener('abort', () => {
      if (walkingRerouteRequest.current === pendingRequest) {
        walkingRerouteRequest.current = null;
        setRouteUpdate(value => value === 'rerouting' ? null : value);
      }
    }, { once: true });
    const currentAccess = point => {
      const active = useRouteStore.getState();
      if (!routeRequests.valid(ticket) || document.hidden || pauseRef.current || !isCurrentDeparture(tracker, episode, estimated)
        || active.routeGeo !== routeGeo || active.destination !== destination || active.transportMode !== transportMode
        || active.gender !== gender || getSessionFloor() !== sessionFloor) return null;
      const snapshot = walkableTrip.current?.read(sessionFloor, gender, routeGeo);
      const anchor = walkingRoutePoint(routeGeo, step, sessionFloor, tracker.routeM);
      return snapshot?.live && validWalkingOrigin(point, anchor, sessionFloor, snapshot.areas, episode, tracker.departureDoor)
        ? snapshot.areas : null;
    };
    const destinationFloor = getPointFloor(destination, getPointFloor(routeSteps.at(-1), routeGeo?.properties?.floor));
    const refresh = async (requested, retry) => {
      const asOrigin = point => ({
        coordinates: [point.lat, point.lng], floor: sessionFloor,
        source: estimated ? 'dead_reckoning' : 'gps', timestamp: point.timestamp, accuracy: point.accuracy
      });
      if (!currentAccess(requested)) {
        traceNavigation('reroute.blocked',{reason:'unverified-origin',estimated,retry});
        return;
      }
      lastDeparture.current = { ...requested, estimated, floor: sessionFloor };
      setRouteUpdate('rerouting');
      traceNavigation('reroute.request',{origin:asOrigin(requested),destinationFloor,estimated,retry,mode:transportMode});
      const requestedAt=Date.now();
      const result = await requestRouting({
        origin: asOrigin(requested), destination: { ...destination, floor: destinationFloor },
        mode: transportMode, gender, lang: language, signal: controller.signal, maxAlternatives: 0
      });
      traceNavigation('reroute.response',{elapsedMs:Date.now()-requestedAt,steps:result.steps?.length,nearbyOrigin:Boolean(result.geo?.properties?.nearbyOrigin),floor:result.geo?.properties?.floor});
      const latest = estimated ? episode.latest : tracker.walkDeparture;
      const areas = currentAccess(latest);
      if (!areas || result.geo?.properties?.instructionOnly) {
        traceNavigation('reroute.rejected',{reason:'stale-or-unverified-origin'});
        return;
      }
      if (!getRouteCoordinates(result.geo).length || !result.steps.length
        || result.geo?.properties?.nearbyOrigin
        || !matchesWalkingDestination(result.geo, result.steps, { ...destination, floor: destinationFloor }, policy)) {traceNavigation('reroute.rejected',{reason:'invalid-route-nearby-origin-or-destination',points:getRouteCoordinates(result.geo).length,steps:result.steps.length,nearbyOrigin:Boolean(result.geo?.properties?.nearbyOrigin)});return;}
      const coordinates = activeRouteCoordinates(result.geo, result.steps[0]);
      const segments = result.geo?.properties?.segments;
      const firstFloor = getPointFloor(segments?.[0], result.geo?.properties?.floor ?? result.steps[0]?.floor);
      const lastFloor = getPointFloor(segments?.at(-1), result.geo?.properties?.floor ?? result.steps.at(-1)?.floor);
      const fraction = rerouteProgress(requested, latest, coordinates, result.steps, policy, {
        floor: sessionFloor, routeFloor: firstFloor, destinationFloor, routeDestinationFloor: lastFloor, areas,
        doorPassages: result.geo?.properties?.doorPassages
      });
      if (fraction === null) {
        traceNavigation('reroute.rejected',{reason:'reroute-progress',requested,latest,firstFloor,lastFloor,destinationFloor,floor:sessionFloor,polygons:areas?.length??null,retry});
        // One replacement request per episode while moving. Never install a
        // stale result on top of a newer position, even after the retry.
        if (retry) return refresh(latest, false);
        return;
      }
      if (!routeRequests.commit(ticket)) {traceNavigation('reroute.rejected',{reason:'commit-owner-invalid'});return;}
      const newOrigin = asOrigin(latest);
      rerouteSeed.current = {
        previousRoute:routeGeo, route:result.geo, steps:result.steps, origin:newOrigin,
        destination, mode:transportMode, gender, floor:sessionFloor, session:resumeSession(),
        fraction, distance:estimated ? dr.distanceSinceAnchor : 0, geo:{lat:latest.lat,lng:latest.lng},
        tracking: {
          // Carry the sensor baseline, never old route grants or departure evidence.
          unmatchedDr:estimated ? tracker.unmatchedDr : null,
          walkStepAt:dr.stepTimestamp, walkDistance:dr.walkedDistance,
          walkGpsTimestamp:tracker.walkGpsTimestamp,
          walkTrustedPosition:estimated ? tracker.walkTrustedPosition : latest,
          ...(estimated ? { walkEstimated:true, walkDrAt:latest.timestamp }
            : latest.accuracy <= policy.gps_progress_accuracy_m
              ? {walkFix:{...latest,along:fraction*getLineDistanceMeters(coordinates)}} : {})
        }
      };
      previousRoute.current = result.geo;
      qrAnchorRef.current = null;
      if (!estimated) lastDrFix.current = null;
      escalatorClock.current = null;
      setCurrentStep(0);
      persistRouteData(result.geo, result.steps, result.alternatives, result.sahns, newOrigin);
      setRouteUpdate('updated');
      traceNavigation('reroute.committed',{fraction,latest,estimated});
    };
    refresh(departure, true).catch(error => {
      traceNavigation('reroute.failed',{name:error?.name,status:error?.response?.status,aborted:controller.signal.aborted});
      if (!controller.signal.aborted) console.warn('Walking route recalculation failed', error);
    }).finally(() => {
      routeRequests.release(ticket);
      if (walkingRerouteRequest.current === pendingRequest) {
        walkingRerouteRequest.current = null;
        setRouteUpdate(value => value === 'rerouting' ? 'failed' : value);
      }
    });
  }, [routeData?.steps, routeData?.sourceGeo, routeGeo, isRoutingActive, isDemoMode, isPaused, currentStep,
    isDrActive, drPosition, drAccuracy, userLocation, drTimestamp, drStep, gpsTimestamp, walkingGpsTimestamp,
    positionClock, pauseKey, sessionFloor, transportMode, gpsWalking, blindWalking, finishNavigation,
    destination, routeSteps, gender, language, userSessionGeneration, resetProgress, persistRouteData, cancelReroute, clearReview, routeRequests]);

  const toggleMapModal = () => {
    setIsMapModalOpen(!isMapModalOpen);
  };

  const toggleInfoModal = () => {
    setIsInfoModalOpen(!isInfoModalOpen);
  };

  const handleInfoDragStart = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button, a, input, textarea, select, [role="button"]')) return;

    const now = performance.now();
    infoDragRef.current = {
      active: true,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: now,
      velocity: 0,
      moved: false
    };
    e.target.setPointerCapture?.(e.pointerId);
    setIsInfoModalDragging(true);
  };

  const handleInfoDragMove = (e) => {
    const drag = infoDragRef.current;
    if (!drag.active || !infoModalRef.current) return;

    const now = performance.now();
    const elapsed = Math.max(now - drag.lastTime, 1);
    const totalDelta = e.clientY - drag.startY;
    drag.velocity = (e.clientY - drag.lastY) / elapsed;
    drag.lastY = e.clientY;
    drag.lastTime = now;
    drag.moved = drag.moved || Math.abs(totalDelta) > 4;

    const allowedDelta = isInfoModalOpen ? Math.max(0, totalDelta) : Math.min(0, totalDelta);
    infoModalRef.current.style.setProperty('--info-drag-y', `${allowedDelta}px`);
    if (drag.moved) e.preventDefault();
  };

  const handleInfoDragEnd = (e) => {
    const drag = infoDragRef.current;
    if (!drag.active) return;

    const delta = e.clientY - drag.startY;
    const shouldOpen = !isInfoModalOpen && (delta < -45 || drag.velocity < -0.45);
    const shouldClose = isInfoModalOpen && (delta > 45 || drag.velocity > 0.45);

    drag.active = false;
    infoModalRef.current?.style.removeProperty('--info-drag-y');
    setIsInfoModalDragging(false);
    if (shouldOpen) setIsInfoModalOpen(true);
    if (shouldClose) setIsInfoModalOpen(false);
  };

  const handleInfoToggleClick = (e) => {
    if (infoDragRef.current.moved) {
      e.preventDefault();
      infoDragRef.current.moved = false;
      return;
    }
    toggleInfoModal();
  };

  const toggleEmergencyModal = () => {
    if (emergencyInFlight.current) return;
    if (showEmergencyModal) {
      // Clear form when closing modal without submission
      setSelectedEmergency(null);
      setEmergencyDescription('');
      setIsClosingEmergency(true);
      setTimeout(() => {
        setShowEmergencyModal(false);
        setIsClosingEmergency(false);
      }, 300);
    } else {
      // Opening modal - keep existing behavior
      setShowEmergencyModal(true);
      if (showSoundModal) {
        setIsClosingSound(true);
        setTimeout(() => {
          setShowSoundModal(false);
          setIsClosingSound(false);
        }, 300);
      }
    }
  };

  const toggleSoundModal = () => {
    if (showSoundModal) {
      setIsClosingSound(true);
      setTimeout(() => {
        setShowSoundModal(false);
        setIsClosingSound(false);
        // Restore info modal to its previous state
        setIsInfoModalOpen(prevInfoModalState);
      }, 300);
    } else {
      // Store current info modal state before opening sound modal
      setPrevInfoModalState(isInfoModalOpen);
      setShowSoundModal(true);
      // Close info modal when opening sound modal
      setIsInfoModalOpen(false);

      if (showEmergencyModal) {
        setIsClosingEmergency(true);
        setTimeout(() => {
          setShowEmergencyModal(false);
          setIsClosingEmergency(false);
        }, 300);
      }
    }
  };

  const pauseNavigation = () => {
    if (!isRoutingActive || pauseRef.current) return;
    cancelResume();
    saveActivePause({ ...activeSnapshot.current, key: pauseKey, step: currentStep, frame: trackingFrame, startedAt: Date.now() });
    audioRef.current?.pause();
    if (policy.gps_enabled) advancedDeadReckoningService.stop();
    else advancedDeadReckoningService.pause();
    setDrTimestamp(null);
  };

  const canActivateResume = (index = currentStep) => !(gpsWalking || blindWalking)
    || routeData?.steps[index]?.type === 'stepChangeFloor' || walkingGeometryReady(getSessionFloor());

  const completeResume = (ticket, fix, index, routeM, interruption) => {
    if (document.hidden || !pauseRef.current || !routeRequests.valid(ticket)) return false;
    if (!canActivateResume(index)) {
      setResumeError('failed');
      return false;
    }
    if (!routeRequests.commit(ticket)) return false;
    resetProgress(routeM ?? projectPointOnRoute([fix.lng, fix.lat], activeRouteCoordinates(routeGeo, routeData.steps[index]))?.routeM ?? 0,
      0, gpsWalking || interruption ? { lat: fix.lat, lng: fix.lng } : null, null, true);
    if (gpsWalking || interruption) {
      const { lat, lng, timestamp } = fix;
      const accuracy = fix.fromQr ? policy.qr_accuracy_m : fix.accuracy;
      walkingStart.current = { geo: { lat, lng }, floor: getSessionFloor(), accuracy, timestamp };
      walkingGpsRef.current = fix.fromQr ? null : { ...fix, floor: getSessionFloor() };
    }
    setCurrentStep(index);
    setHasArrived(false);
    setUserLocation([fix.lat, fix.lng]);
    setDrPosition({ lat: fix.lat, lng: fix.lng });
    setDrTimestamp(null);
    clearReview();
    if (!fix.fromQr) {
      gpsFixRef.current = { ...fix, floor: getSessionFloor() };
      setGpsTimestamp(fix.timestamp);
      setHasPreciseGps(true);
    } else if (interruption) {
      gpsFixRef.current = null;
      setGpsTimestamp(null);
      setHasPreciseGps(false);
    }
    if (interruption) {
      backgroundPause.current = null;
      gpsResumeAnchor.current = null;
      lastDrFix.current = null;
      progressTracker.current.walkDistance = 0;
      setDrStep({ timestamp:null, distance:0 });
    }
    setPositionClock(Date.now());
    setRouteData(previous => ({
      ...previous,
      arrivalTime: calculateArrivalTime(index === 0 && totals.durationSeconds != null
        ? totals.durationSeconds / 60 : calculateTotalTime(previous.steps.slice(index)))
    }));
    updatePause(null);
    setIsResuming(false);
    resumeRequest.current = null;
    advancedDeadReckoningService.start({ lat: fix.lat, lng: fix.lng },
      { timestamp: fix.timestamp, accuracy: fix.fromQr ? policy.qr_accuracy_m : fix.accuracy, mode: transportMode,
        ...(interruption && { permissions:interruption.permissions, allowPermissionPrompt:false }) }).catch(() => {
        // GPS guidance can continue even when motion sensors are unavailable.
        advancedDeadReckoningService.stop();
      });
    return true;
  };

  const currentInterruption = () => {
    const saved = backgroundPause.current;
    const state = useRouteStore.getState();
    const session = resumeSession();
    if (!saved || saved.pause !== pauseRef.current || saved.pause.reason !== 'background'
      || !rngForeground() || !['walk','walking'].includes(saved.mode)
      || saved.route !== state.routeGeo || saved.steps !== state.routeSteps
      || saved.origin !== state.origin || saved.destination !== state.destination
      || saved.mode !== state.transportMode || saved.gender !== state.gender
      || saved.pause.frame.floor !== getSessionFloor()
      || Object.keys(saved.session).some(key => saved.session[key] !== session[key])) return null;
    return saved;
  };

  const backgroundStation = (saved, fix) => {
    if (routeData?.sourceGeo !== saved.route) return null;
    const step = routeData.steps[saved.pause.step];
    const snapshot = walkableTrip.current?.read(saved.pause.frame.floor,saved.gender,saved.route);
    return backgroundResumeStation(fix,saved.pause,step,saved.route,
      activeRouteCoordinates(saved.route,step),snapshot,saved.steps);
  };

  const resumeVerifiedBackgroundQr = (saved, ticket, fix) => {
    if (!saved || (!getNavigationPolicy().gps_enabled && !saved.permissions)) return false;
    const station = backgroundStation(saved,fix);
    return station !== null && completeResume(ticket,fix,saved.pause.step,station,saved);
  };

  const restoreSavedProgress = (paused, geo, trustedWalk, restoreWalking) => {
    const {frame,dr} = paused;
    resetProgress(dr.routeM ?? frame.routeM, dr.distance ?? 0, dr.snappedGeo ?? frame.geo, dr.discrepancy, true);
    // The sensor resumes at its estimated position, not at a visually
    // snapped route marker (which may be metres away).
    progressTracker.current.drGeometryPosition = geo;
    // start() resets walkedDistance, while distanceSinceAnchor retains drift.
    // Establish the baseline even if React batches the first step with resume.
    if (restoreWalking) progressTracker.current.walkDistance = 0;
    if (frame.markerGeo && frame.routeM === (dr.routeM ?? frame.routeM)) {
      progressTracker.current.display = { routeM: frame.routeM, markerRouteM: frame.markerRouteM, geo: frame.markerGeo,
        matched: frame.markerMatched, heading: frame.markerGuideHeading ?? frame.mapHeading,
        cameraHeading: frame.mapHeading, reason: 'resume' };
    }
    if (trustedWalk) {
      // Allow sensors to reconnect after resuming without changing the trusted timestamp.
      resumeTrackingGraceUntil.current = Date.now() + policy.measurement_max_age_ms;
      progressTracker.current.walkTrustedPosition = dr.reference ?? { ...geo, timestamp: dr.anchorTimestamp,
        accuracy: dr.accuracy ?? policy.manual_accuracy_m };
      progressTracker.current.walkEstimated = true;
    }
    lastDrFix.current = null;
    setUserLocation([geo.lat, geo.lng]);
    setDrPosition(geo);
    setDrTimestamp(null);
    setDrStep({ timestamp: null, distance: 0 });
    setPositionClock(Date.now());
    updatePause(null);
  };

  startForegroundResume.current = () => {
    const saved = currentInterruption();
    if (!saved || saved.attempted || routeData?.sourceGeo !== saved.route
      || routeRequests.current || resumeRequest.current) return;
    saved.attempted = true;
    const ticket = routeRequests.begin('foreground-resume');
    if (!ticket) return;
    const { controller } = ticket;
    const qr = readQrPoint();
    if (qr?.verified && resumeVerifiedBackgroundQr(saved,ticket,
      {lat:qr.coordinates[0],lng:qr.coordinates[1],floor:qr.floor,timestamp:qr.timestamp,fromQr:true})) return;

    // Consume samples from the one already installed watch. Unlock never
    // opens a permission prompt or installs a second location watcher.
    const started = Date.now();
    const evidence = walkingResumeEvidence(started);
    let lastTimestamp = started;
    let gpsUnavailable = !getNavigationPolicy().gps_enabled || gpsPermission === 'denied' || !navigator.geolocation;
    let timer;
    let releaseSensors;
    const stillCurrent = () => routeRequests.valid(ticket) && currentInterruption() === saved;
    const finish = (error = false, keepSensors = false) => {
      if (foregroundAcquisition.current?.ticket !== ticket) return;
      clearTimeout(timer);
      releaseSensors?.(keepSensors);
      controller.signal.removeEventListener('abort', abort);
      foregroundAcquisition.current = null;
      routeRequests.release(ticket);
      if (resumeRequest.current === controller) resumeRequest.current = null;
      setIsResuming(false);
      if (error && currentInterruption() === saved) setResumeError('failed');
    };
    const abort = () => finish();
    const complete = () => {
      if (!stillCurrent()) return finish();
      const { confirmed, latest } = evidence.read();
      if (!confirmed || !latest || backgroundStation(saved,latest) === null) return;
      const station = backgroundStation(saved,confirmed);
      if (station !== null) {
        releaseSensors?.();
        if (completeResume(ticket,confirmed,saved.pause.step,station,saved)) finish();
      }
    };
    const startEstimate = () => {
      const paused = saved.pause;
      const { dr, frame } = paused;
      const { floor } = frame;
      const step = routeData.steps[paused.step];
      const coordinates = activeRouteCoordinates(saved.route,step);
      const readSnapshot = () => walkableTrip.current?.read(floor,saved.gender,saved.route);
      // Account for the whole bounded handoff, including time spent waiting
      // for motion after unlock. A late sensor callback cannot extend it.
      const deadline = paused.startedAt + policy.heading_max_age_ms;
      const estimate = () => backgroundEstimatedResume(paused,step,saved.route,coordinates,readSnapshot(),saved.steps,deadline);
      const now = Date.now();
      const motionGranted = saved.permissions?.[0]?.status === 'fulfilled' && saved.permissions[0].value === 'granted';
      const accuracy = motionGranted && now < deadline && dr?.trusted && isFresh(dr.anchorTimestamp,now,DR_MAX_ANCHOR_AGE)
        && Number.isFinite(dr.distance) && dr.distance >= 0 && dr.distance < DR_MAX_DISTANCE && estimate();
      if (!Number.isFinite(accuracy)) return false;

      const sensors = advancedDeadReckoningService;
      const acceptMotion = () => {
        if (!stillCurrent()) return finish();
        if (!sensors.isActive || !sensors.getStepDiagnostics().samples || !Number.isFinite(sensors.getHeading())) return;
        const at = Date.now();
        if (at >= deadline || !isFresh(dr.anchorTimestamp,at,DR_MAX_ANCHOR_AGE) || !Number.isFinite(estimate())) {
          releaseSensors();
          if (gpsUnavailable) finish(true);
          return;
        }
        if (!routeRequests.commit(ticket)) return finish();
        // The saved reference is an estimate. No hidden steps or GPS fix are synthesized.
        finish(false,true);
        backgroundPause.current = null;
        gpsResumeAnchor.current = {geo:dr.geo,floor,resumedAt:Date.now()};
        walkingGpsRef.current = null;
        gpsFixRef.current = null;
        setGpsTimestamp(null);
        setHasPreciseGps(false);
        restoreSavedProgress(paused,dr.geo,true,paused.gpsWalking);
      };
      releaseSensors = keep => {
        releaseSensors = undefined;
        window.removeEventListener('devicemotion',acceptMotion);
        if (!keep) sensors.stop();
      };
      sensors.start(dr.geo,{ accuracy, timestamp:dr.anchorTimestamp, distanceSinceAnchor:dr.distance,
        mode:transportMode, permissions:saved.permissions, allowPermissionPrompt:false }).then(() => {
        if (!stillCurrent() || !releaseSensors) return;
        if (sensors.isActive) window.addEventListener('devicemotion',acceptMotion);
        else {
          releaseSensors();
          if (gpsUnavailable) finish(true);
        }
      }).catch(() => {
        releaseSensors?.();
        if (gpsUnavailable) finish(true);
      });
      return true;
    };
    foregroundAcquisition.current = {
      ticket, complete, reset:evidence.reset,
      fail() {
        gpsUnavailable = true;
        evidence.reset();
        if (!releaseSensors) finish(true);
      },
      receive(position) {
        if (!stillCurrent()) return finish();
        if (!getNavigationPolicy().gps_enabled || !Number.isFinite(position?.timestamp)
          || position.timestamp <= lastTimestamp) return;
        lastTimestamp = position.timestamp;
        const fix = gpsMeasurement(position);
        if (!fix || fix.accuracy > accurateLimit(getNavigationPolicy())) return evidence.reset();
        // An actual GPS observation takes precedence over estimates, even
        // if the second sample ultimately cannot confirm that position.
        gpsUnavailable = false;
        releaseSensors?.();
        evidence.push(fix,saved.pause.frame.floor);
        complete();
      }
    };
    resumeRequest.current = controller;
    controller.signal.addEventListener('abort',abort,{once:true});
    setResumeError(null);
    setIsResuming(true);
    timer = setTimeout(() => finish(true), GPS_OPTIONS.timeout + 1000);
    if (!startEstimate() && gpsUnavailable) finish(true);
  };
  useEffect(() => { foregroundAcquisition.current?.complete(); }, [positionClock]);

  // Keep the installed route and its fix together while access is pending.
  const applyPendingResume = () => {
    if (!pendingResume) return;
    if (!routeRequests.valid(pendingResume.ticket) || resumeRequest.current !== pendingResume.ticket.controller) {
      setPendingResume(null);
      return;
    }
    if (routeData?.sourceGeo !== pendingResume.routeGeo || document.hidden || !pauseRef.current) return;
    if (completeResume(pendingResume.ticket, pendingResume.fix, 0)) setPendingResume(null);
    else setIsResuming(false);
  };
  useEffect(applyPendingResume, [pendingResume, routeData, routeRequests]);

  const resumeNavigation = async () => {
    if (pendingResume) return applyPendingResume();
    const paused = pauseRef.current;
    if (!paused || resumeRequest.current || routeRequests.current || document.hidden) return;
    const dr = paused.dr ?? {};
    const frame = paused.frame;
    const restoreWalking = gpsWalking && paused.gpsWalking && frame.floor === getSessionFloor();
    const geo = (policy.gps_enabled && !(restoreWalking && dr.useEstimate)) || !validGeo(dr.geo) ? frame.geo : dr.geo;
    const now = Date.now();
    const trustedWalk = restoreWalking && dr.trusted === true
      && isFresh(dr.anchorTimestamp, now, DR_MAX_ANCHOR_AGE);
    const anchor = qrAnchorRef.current;
    const resumeQr = anchor && anchor.timestamp >= paused.startedAt && isFresh(anchor.timestamp, now);
    if (!resumeQr && !canActivateResume()) {
      setResumeError('failed');
      return;
    }
    const savedWalk = trustedWalk && validGeo(geo) && validGeo(frame.geo)
      && Number.isFinite(dr.accuracy) && dr.accuracy >= 0 && dr.accuracy <= DR_MAX_UNCERTAINTY
      && Number.isFinite(dr.distance) && dr.distance >= 0 && dr.distance < DR_MAX_DISTANCE;
    // The walking watcher stays active during a manual pause. A distant fix
    // must not relocate a confirmed manual start or discard accumulated steps.
    const evidence = pauseEvidence.current.read(now);
    const watch = evidence.confirmed;
    const pending = evidence.latest;
    // A plausible movement observed during a pause needs confirmation before
    // resuming from the old reference or moving to the new one.
    if (restoreWalking && !resumeQr && pending && isFresh(pending.timestamp, now, WALK_FIX_MS) && !watch && validGeo(frame.geo)
      && haversineMeters([frame.geo.lng, frame.geo.lat], [pending.lng, pending.lat])
        > pending.accuracy + Math.min(dr.accuracy ?? policy.manual_accuracy_m, policy.gps_progress_accuracy_m)
      && haversineMeters([frame.geo.lng, frame.geo.lat], [pending.lng, pending.lat])
        <= pending.accuracy + Math.min(dr.accuracy ?? policy.manual_accuracy_m, policy.gps_progress_accuracy_m)
          + 3 * Math.min(60, (pending.timestamp - paused.startedAt) / 1000)) {
      setResumeError('failed');
      return;
    }
    let resumeGps = !resumeQr && savedWalk && watch?.floor === frame.floor && validGeo(watch)
      && watch.timestamp > paused.startedAt && isFresh(watch.timestamp, now, Math.min(WALK_FIX_MS, policy.measurement_max_age_ms))
      && Number.isFinite(watch.accuracy) && watch.accuracy >= 0 && watch.accuracy <= policy.gps_progress_accuracy_m
      && haversineMeters([frame.geo.lng, frame.geo.lat], [watch.lng, watch.lat])
        <= watch.accuracy + Math.min(dr.accuracy, policy.gps_progress_accuracy_m)
          + 3 * Math.min(60, (watch.timestamp - paused.startedAt) / 1000)
      ? watch : null;
    let watchedStep;
    if (resumeGps) {
      try {
        watchedStep = resumeStepAt(resumeGps, routeData.steps, currentStep,
          activeRouteCoordinates(routeGeo, routeData.steps[currentStep]));
      } catch (error) {
        // A single fix at a crossing cannot identify the correct leg.
        if (error.message !== 'location') throw error;
        resumeGps = null;
      }
    }
    if (!resumeQr && (paused.reason === 'background' || (savedWalk && !resumeGps))) {
      if (!validGeo(geo)) {
        setResumeError('failed');
        return;
      }

      const controller = new AbortController();
      const ticket = routeRequests.begin('resume', { controller });
      if (!ticket) return;
      resumeRequest.current = controller;
      setIsResuming(true);
      setResumeError(null);
      const sensors = advancedDeadReckoningService;
      const stopPendingSensors = () => {
        if (resumeRequest.current === controller) {
          sensors.stop();
          resumeRequest.current = null;
          setIsResuming(false);
        }
      };
      controller.signal.addEventListener('abort', stopPendingSensors, { once: true });
      try {
        const starting = sensors.start(geo, {
          accuracy: Number.isFinite(dr.accuracy) ? dr.accuracy : policy.manual_accuracy_m,
          // A saved GPS reference can seed steps, never a new GPS observation.
          timestamp: dr.anchorTimestamp,
          trusted: policy.gps_enabled ? trustedWalk : dr.trusted === true,
          distanceSinceAnchor: dr.distance ?? 0, mode: transportMode
        });
        if (policy.gps_enabled) {
          // The saved marker is for display, never a new GPS measurement.
          // Motion permission is optional while the GPS watcher is guiding the trip.
          void starting.catch(error => console.warn('Motion tracking unavailable after interruption', error));
          gpsResumeAnchor.current = { geo, floor: frame.floor, resumedAt: Date.now() };
          walkingGpsRef.current = null;
          gpsFixRef.current = null;
          setGpsTimestamp(null);
          setHasPreciseGps(false);
        } else {
          await starting;
          if (!sensors.isActive) throw new Error('motion');
        }
        if (!routeRequests.valid(ticket) || document.hidden || pauseRef.current !== paused) return;
        if (!canActivateResume()) {
          sensors.stop();
          setResumeError('failed');
          return;
        }
        if (!routeRequests.commit(ticket)) return;
        restoreSavedProgress(paused, geo, trustedWalk, restoreWalking);
      } catch {
        if (!controller.signal.aborted && pauseRef.current === paused) setResumeError('sensorError');
      } finally {
        controller.signal.removeEventListener('abort', stopPendingSensors);
        routeRequests.release(ticket);
        if (resumeRequest.current === controller) {
          resumeRequest.current = null;
          setIsResuming(false);
        }
      }
      return;
    }
    if (!policy.gps_enabled && !(qrAnchorRef.current?.timestamp >= paused.startedAt && isFresh(qrAnchorRef.current.timestamp))) {
      if (!paused.dr?.geo || !Number.isFinite(paused.dr.accuracy)
        || !window.confirm(language === 'fa' ? 'آیا دقیقاً در محل توقف قبلی هستید؟ اگر جابه‌جا شده‌اید، لغو کنید و QR محل فعلی را اسکن کنید.'
          : 'Are you still at the exact pause location? If you moved, cancel and scan a nearby QR.')) return;
      if (document.hidden) return;
      resetProgress(paused.dr.routeM, paused.dr.distance, paused.dr.snappedGeo, paused.dr.discrepancy, true);
      progressTracker.current.drGeometryPosition = paused.dr.geo;
      updatePause(null);
      setPositionClock(Date.now());
      if (!advancedDeadReckoningService.resume()) {
        advancedDeadReckoningService.start(paused.dr.geo, {
          accuracy: paused.dr.accuracy,
          trusted: paused.dr.trusted, distanceSinceAnchor: paused.dr.distance, mode: transportMode
        })
          .catch(() => advancedDeadReckoningService.stop());
      }
      return;
    }
    const controller = new AbortController();
    const ticket = routeRequests.begin('resume', { controller });
    if (!ticket) return;
    resumeRequest.current = controller;
    controller.signal.addEventListener('abort', () => {
      if (resumeRequest.current === controller) {
        resumeRequest.current = null;
        setPendingResume(null);
        setIsResuming(false);
      }
    }, { once: true });
    setIsResuming(true);
    let replacingRoute = false;
    try {
      const fix = resumeQr
        ? { ...anchor.geo, timestamp: anchor.timestamp, fromQr: true }
        : resumeGps ?? await (gpsWalking ? getWalkingResumePosition(controller.signal, paused.frame.floor) : getResumePosition(controller.signal));
      if (!routeRequests.valid(ticket) || document.hidden || pauseRef.current !== paused) return;
      if (fix.fromQr && paused.step === 0 && routeGeo?.properties?.nearbyOrigin) {
        completeResume(ticket, fix, 0, 0);
        return;
      }
      const index = resumeGps ? watchedStep : resumeStepAt(fix, routeData.steps, currentStep,
        activeRouteCoordinates(routeGeo, routeData.steps[currentStep]));
      if (index !== null) {
        completeResume(ticket, fix, index);
        return;
      }
      const newOrigin = {
        coordinates: [fix.lat, fix.lng], floor: paused.frame.floor,
        source: fix.fromQr ? 'qr' : 'gps', timestamp: fix.timestamp,
        accuracy: fix.fromQr ? policy.qr_accuracy_m : fix.accuracy
      };
      const destinationFloor = getPointFloor(destination, getPointFloor(routeSteps.at(-1), routeGeo?.properties?.floor));
      const result = await requestRouting({
        origin: newOrigin, destination: { ...destination, floor: destinationFloor },
        mode: transportMode, gender, lang: language, signal: controller.signal,
        ...(gpsWalking && !fix.fromQr ? { maxAlternatives: 0 } : {})
      });
      const active = useRouteStore.getState();
      if (!routeRequests.valid(ticket) || document.hidden || pauseRef.current !== paused
        || active.routeGeo !== routeGeo || active.destination !== destination
        || active.transportMode !== transportMode || active.gender !== gender) return;
      if (!getRouteCoordinates(result.geo).length || !result.steps.length
        || (gpsWalking && !matchesWalkingDestination(result.geo, result.steps, { ...destination, floor: destinationFloor }, policy))) throw new Error('route');
      if (!routeRequests.commit(ticket)) return;
      previousRoute.current = result.geo;
      qrAnchorRef.current = null;
      advancedDeadReckoningService.reset(fix);
      setCurrentStep(0);
      setSessionFloor(newOrigin.floor);
      updatePause({
        ...paused, key: pauseRouteKey(result.geo, destination, transportMode, gender), step: 0,
        frame: { ...paused.frame, geo: fix, scopeGeo: fix, routeM: 0, heading: null }
      });
      persistRouteData(result.geo, result.steps, result.alternatives, result.sahns, newOrigin);
      // Re-own the display handoff against the newly installed route and pause.
      const handoff = routeRequests.begin('resume-apply', { controller });
      if (!handoff) return;
      setPendingResume({ fix, routeGeo: result.geo, ticket: handoff });
      replacingRoute = true;
    } catch (error) {
      if (!controller.signal.aborted) toast.error(error.message === 'location' ? pauseText.location : pauseText.failed);
    } finally {
      routeRequests.release(ticket);
      if (!replacingRoute && resumeRequest.current === controller) {
        resumeRequest.current = null;
        setIsResuming(false);
      }
    }
  };

  const endTrip = () => {
    const anchor = qrAnchorRef.current;
    const qr = anchor && { ...anchor.geo, timestamp: anchor.timestamp, floor: anchor.floor, accuracy: policy.qr_accuracy_m };
    const gpsOrigin = origin?.source === 'gps' && Number.isFinite(origin.timestamp) && {
      lat: origin.coordinates?.[0], lng: origin.coordinates?.[1], timestamp: origin.timestamp,
      floor: getPointFloor(origin), accuracy: origin.accuracy
    };
    const paused = pauseRef.current;
    const pausedFix = paused?.dr?.trusted && paused.dr.accuracy <= DR_MAX_UNCERTAINTY && {
      ...paused.dr.geo, timestamp: paused.startedAt, floor: paused.frame.floor, accuracy: paused.dr.accuracy
    };
    const fix = [gpsFixRef.current, lastDrFix.current, qr, gpsOrigin, pausedFix, confirmedLanding.current]
      .filter(candidate => validGeo(candidate) && Number.isFinite(candidate.timestamp))
      .sort((a, b) => b.timestamp - a.timestamp)[0];
    const dr = advancedDeadReckoningService;
    // A manually confirmed start/landing can be the only anchor before the first step.
    const confirmedAnchor = !policy.gps_enabled && Number.isFinite(dr.anchorTimestamp) && validGeo(dr.geoPosition)
      && dr.positionAccuracy <= DR_MAX_UNCERTAINTY && (!fix || dr.anchorTimestamp > fix.timestamp)
      ? { ...dr.geoPosition, floor: getSessionFloor(), timestamp: dr.anchorTimestamp, accuracy: dr.positionAccuracy }
      : null;
    const finalGps = hasArrived && destinationPresence.current?.finalGps;
    const position = finalGps || confirmedAnchor || fix;
    const finishedPosition = position ? {
      coordinates: [position.lat, position.lng], floor: getPointFloor(position), accuracy: position.accuracy,
      lastKnown: Boolean(paused) || !isFresh(position.timestamp)
    } : null;

    cancelResume();
    updatePause(null);
    activeSnapshot.current = null;
    audioRef.current?.pause();
    dr.stop();
    clearQrLocation();
    for (const key of [ROUTE_OVERVIEW_HISTORY_KEY, 'routeGeo', 'routeSteps', 'alternativeRoutes', 'routeSahns',
      'routeSummaryData', 'manualRouteSelected', 'origin', 'destination', 'currentOrigin', 'currentDestination',
      'updatedOrigin', 'updatedDestination', 'returnToFinalSearch', 'activeInput', 'transportMode', 'gender',
      'mapSelectedLat', 'mapSelectedLng', 'mapSelectedId']) {
      sessionStorage.removeItem(key);
    }
    useRouteStore.getState().clearRoute();
    setSessionFloor(finishedPosition?.floor ?? 0);
    finishTripHistory(finishedPosition);
    navigate('/mpb', { replace: true, state: { finishedTrip: finishedPosition } });
    toast.success(intl.formatMessage({ id: 'tripEnded' }));
  };

  const accessPoint = routeGeo?.properties?.nearbyOrigin;
  const startPoint = validPoint(accessPoint) ? { ...origin, ...accessPoint, source: 'manual',
    name: accessPoint.label?.name || origin?.name, floor: getPointFloor(accessPoint, getPointFloor(origin)) } : origin;
  useEffect(() => {
    const cancel = () => {
      starting.current?.abort();
      starting.current = null;
    };
    const cancelHiddenStart = () => {
      pendingWalkingStart.current = null;
      acceptedOrigin.current = null;
      cancel();
      setNavigationStarting(false);
    };
    const visibility = () => { if (document.hidden) cancelHiddenStart(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', cancelHiddenStart);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', cancelHiddenStart);
      cancel();
      acceptedOrigin.current = null;
    };
  }, [origin, destination, routeGeo, routeSteps, gender, transportMode,
    sessionFloor, userSessionGeneration, user?.id, location.key]);

  const startRouting = async (confirmed = false) => {
    const walking = gpsWalking || blindWalking;
    if (isRoutingActive || (!confirmed && confirmStart) || document.hidden || pendingWalkingStart.current
      || starting.current || routeRequests.current || !routeData?.steps?.length || !routeGeo) return;
    startClickedAt.current = performance.now();
    const deadline = startClickedAt.current + START.waitMs;
    traceStart('intent');
    if (!walking) return activateRoute(null);
    const reselect = () => navigate('/mpr', { state: { chooseOriginFor: destination } });
    if (!validPoint(startPoint) || getPointFloor(startPoint) === null || (accessPoint && !validPoint(accessPoint))) return reselect();
    if (zeroTrip(startPoint, destination)) return;
    const qr = readRouteQrAnchor(origin);
    if (qr && qr.floor !== null && qr.floor !== getPointFloor(origin)) {
      navigate('/fs', { replace: true });
      return;
    }
    if (origin.source === 'qr' && origin.qrCode && !qr) {
      const saved = readQrPoint();
      if (!saved?.verified || saved.qrCode !== String(origin.qrCode)
        || !saved.coordinates.every((v,i) => origin.coordinates[i] === v)) return reselect();
    }
    if (confirmed) acceptedOrigin.current = originAnchor(startPoint, null, null, policy, Date.now(), true);
    if (acceptedOrigin.current) return requestWalkingStart(acceptedOrigin.current);
    const initial = !accessPoint && originAnchor(origin, qr, null, policy, Date.now(), false, isCurrentSelection(origin));
    if (initial) return requestWalkingStart(initial);
    if (!policy.gps_enabled || accessPoint || origin.source === 'qr') return setConfirmStart(true);

    const request = new AbortController();
    const ticket = routeRequests.begin('start', { controller: request });
    if (!ticket) return;
    starting.current = request;
    setNavigationStarting(true);
    const { signal } = request;
    const startFloor = getSessionFloor();
    const stillCurrent = () => {
      const current = useRouteStore.getState();
      return starting.current === request && routeRequests.valid(ticket) && !document.hidden
        && getSessionFloor() === startFloor && current.origin === origin && current.destination === destination
        && current.routeGeo === routeGeo && current.transportMode === transportMode && current.gender === gender;
    };
    const fallback = () => {
      if (stillCurrent()) {
        traceStart('manual-confirmation');
        setConfirmStart(true);
      }
      request.abort();
    };
    // One deadline for sensors, spatial proof and routing. Leave 100 ms for React
    // to show the existing sheet, even if a transport ignores cancellation.
    const timer = setTimeout(fallback, Math.max(0, deadline - performance.now() - 100));
    const release = () => {
      clearTimeout(timer);
      routeRequests.release(ticket);
      if (starting.current === request) {
        starting.current = null;
        if (!pendingWalkingStart.current) setNavigationStarting(false);
      }
    };
    signal.addEventListener('abort', release, {once:true});
    const pending = () => stillCurrent() && performance.now() < deadline;
    try {
      const permissions = advancedDeadReckoningService.requestStartPermissions();
      const fix = await waitForStartFix(signal);
      const base = { lat: origin.coordinates[0], lng: origin.coordinates[1] };
      const candidate = () => originAnchor(origin, null, checkedFix(fix, base), policy);
      if (!pending() || !candidate()) return fallback();
      traceStart('gps-ready');
      const allowed = await directAccess(origin, fix, transportMode, gender, signal);
      if (!allowed || !pending()) return fallback();
      traceStart('access-ready');
      const start = candidate();
      if (!pending() || getSessionFloor() !== fix.floor || !start) return fallback();
      // Door identity is part of the routing request, even with nearby GPS evidence.
      if (doorEndpoint(origin)) return requestWalkingStart(originAnchor(origin,null,null,policy,Date.now(),true),permissions);
      const point = { name: origin.name, coordinates: [fix.lat,fix.lng], floor: fix.floor,
        source: 'gps', timestamp: fix.timestamp, accuracy: fix.accuracy };
      if (zeroTrip(point, destination)) return fallback();
      // Start from the verified GPS anchor without replacing a chosen itinerary
      // or recomputing a first leg for a shift inside the GPS uncertainty.
      if (sessionStorage.getItem('manualRouteSelected') === 'true'
        || canKeepFirstLeg(base, fix, routeSteps[0]?.coord, policy)) return requestWalkingStart(start, permissions);
      if (!zeroTrip(origin, point)) {
        const result = await requestRouting({ origin: point, destination, mode: transportMode,
          gender: gender === 'family' ? 'both' : gender, lang: language, signal, allowNearbyDestination: true });
        const verified = candidate();
        if (!pending() || getSessionFloor() !== fix.floor || !verified || !result.steps?.length
          || !getRouteCoordinates(result.geo).length || result.geo.properties?.nearbyOrigin
          || (result.geo.properties?.nearbyDestination && !routeGeo.properties?.nearbyDestination)) return fallback();
        if (!routeRequests.commit(ticket)) return;
        traceStart('replacement-ready');
        previousRoute.current = result.geo;
        persistRouteData(result.geo, result.steps, result.alternatives, result.sahns,
          { ...point, timestamp: verified.timestamp, accuracy: verified.accuracy });
        return requestWalkingStart(verified, permissions);
      }
      requestWalkingStart(start, permissions);
    } catch { fallback(); }
    finally { release(); }
  };

  const requestWalkingStart = (start, permissions = advancedDeadReckoningService.requestStartPermissions()) => {
    if (!start) {
      setNavigationStarting(false);
      setConfirmStart(true);
      return;
    }
    const current = useRouteStore.getState();
    const ready = current.routeGeo === routeGeo && routeData?.sourceGeo === routeGeo
      && walkingGeometryReady(start.floor, routeGeo, current.routeSteps);
    traceNavigation('geometry.start',{status:ready ? 'ready' : 'waiting',limited:!ready,
      replacedRoute:current.routeGeo !== routeGeo});
    if (ready) return activateRoute(start, permissions);
    setNavigationStarting(true);
    traceStart('geometry-wait');

    // Keep the permission request from the original click, including when
    // a verified origin installed a new route. The clock polls the existing
    // watcher and never starts a second request for geometry.
    pendingWalkingStart.current = {
      start, permissions, origin:current.origin, destination:current.destination,
      route:current.routeGeo, mode:current.transportMode, gender:current.gender,
      floor:getSessionFloor(), userSessionGeneration, userId:user?.id, locationKey:location.key,
      deadline:performance.now()+25000
    };
  };

  const activateRoute = (start, permissions) => {
    const walking = gpsWalking || blindWalking;
    setNavigationStarting(false);
    setConfirmStart(false);
    setIsInfoModalOpen(false);
    gpsResumeAnchor.current = null;
    cancelResume();
    lastDeparture.current = null;
    clearReview();
    updatePause(null);
    if (!routeData?.steps?.length || !routeGeo) return;
    // A real start must not resume a simulated step with a real origin position.
    setIsDemoMode(false);
    setHasArrived(false);
    setCurrentStep(0);
    lastDrFix.current = null;
    confirmedLanding.current = null;
    escalatorClock.current = null;
    resetProgress();
    const anchor = qrAnchorRef.current;
    const trustedQr = anchor && isFresh(anchor.timestamp, Date.now(), DR_MAX_ANCHOR_AGE);
    walkingStart.current = start || null;
    if (gpsWalking) {
      progressTracker.current.walkDistance = 0;
      setDrStep({ timestamp: null, distance: 0 });
    }
    // A selected origin may predate activation. Allow one sensor interval
    // without extending the actual age of the anchor.
    resumeTrackingGraceUntil.current = Date.now() + policy.measurement_max_age_ms;
    if (start && blindWalking) {
      progressTracker.current.snappedGeo = start.geo;
      setSnappedGeo(start.geo);
    }
    if (walking && start.source !== 'qr') qrAnchorRef.current = null;
    if (walking && start.source === 'gps') {
      walkingGpsRef.current = { ...start.geo, floor: start.floor, timestamp: start.timestamp, accuracy: start.accuracy };
    }

    setWalkingTrackingSource(null);
    const selectedGpsOrigin = !policy.gps_enabled && origin?.source === 'gps' ? getOriginStartLocation() : null;
    const routeStart = trustedQr && routeGeo.properties?.nearbyOrigin
      ? [anchor.geo.lat, anchor.geo.lng] : selectedGpsOrigin || getNavigationStartLocation();
    const [lat, lng] = start ? [start.geo.lat, start.geo.lng] : routeStart || userLocation;
    setSessionFloor(start ? start.floor : trustedQr ? anchor.floor ?? routeOriginFloor : routeOriginFloor);
    setUserLocation([lat, lng]);
    setDrPosition({ lat, lng });
    // A burst of clicks on Start must not become an End trip action.
    stopAvailableAt.current = performance.now() + 500;
    traceStart('active');
    setIsRoutingActive(true);
    const fix = !walking && policy.gps_enabled && isFresh(gpsFixRef.current?.timestamp) ? gpsFixRef.current : null;
    const manualAnchor = !policy.gps_enabled && origin?.source !== 'gps' && origin?.source !== 'qr' && origin?.coordinates?.length === 2;
    advancedDeadReckoningService.start(fix ? { lat: fix.lat, lng: fix.lng } : { lat, lng }, fix
      ? { timestamp: fix.timestamp, accuracy: fix.accuracy, mode: transportMode }
      : start ? { timestamp: start.timestamp, accuracy: start.accuracy, trusted: true, mode: transportMode, permissions, source: start.source }
        : {
          timestamp: trustedQr ? anchor.timestamp : Date.now(),
          accuracy: trustedQr ? policy.qr_accuracy_m : selectedGpsOrigin && Number.isFinite(origin.accuracy)
            ? origin.accuracy : policy.manual_accuracy_m,
          trusted: Boolean(trustedQr || manualAnchor || selectedGpsOrigin), mode: transportMode
        }).catch((error) => {
          console.warn('Unable to start navigation sensors', error);
          advancedDeadReckoningService.stop();
          setIsRoutingActive(false);
          setIs3DView(false);
        });
    if (!showAllRoutesView && !showAlternativeRoutes) setIs3DView(true);
  };

  useEffect(() => {
    const pending = pendingWalkingStart.current;
    if (!pending) return;
    const current = useRouteStore.getState();
    if (document.hidden || isRoutingActive || current.routeGeo !== pending.route
      || current.origin !== pending.origin || current.destination !== pending.destination
      || current.transportMode !== pending.mode || current.gender !== pending.gender
      || getSessionFloor() !== pending.floor || userSessionGeneration !== pending.userSessionGeneration
      || user?.id !== pending.userId || location.key !== pending.locationKey) {
      pendingWalkingStart.current = null;
      setNavigationStarting(false);
      return;
    }
    if (performance.now() >= pending.deadline) {
      pendingWalkingStart.current = null;
      setNavigationStarting(false);
      traceStart('geometry-timeout');
      toast.info(qrText.retry, {toastId:'rng-geometry-retry', autoClose:4000});
      return;
    }
    if (routeGeo !== pending.route || routeData?.sourceGeo !== pending.route || routeRequests.current
      || !walkingGeometryReady(pending.start.floor, pending.route, current.routeSteps)) return;
    pendingWalkingStart.current = null;
    traceNavigation('geometry.start',{status:'ready',limited:false,resumedIntent:true});
    activateRoute(pending.start, pending.permissions);
  });

  const liveRouting = isRoutingActive && !isDemoMode;
  const walkActive = (gpsWalking || blindWalking) && liveRouting && !hasArrived && !isPaused;
  const walkingUi = walkActive && guideStep?.type !== 'stepChangeFloor' && !confirmArrival
    && !showAllRoutesView && !showAlternativeRoutes && !browsingPause;
  const uncertainty = stepUncertainty(drAccuracy, advancedDeadReckoningService.distanceSinceAnchor, policy);
  const reviewMode = walkingUi && routeUpdate !== 'rerouting' ? review : null;
  const selectingPosition = reviewMode === 'map';
  const showMapControls = liveRouting && !isOverviewMode && !reviewMode && !confirmStart;
  const rerouting = walkingUi && routeUpdate === 'rerouting';
  const uncertainMarker = liveWalk && (!markerGeo || walkingAccess?.requiresReview);
  const noticeSource = uncertainMarker ? 'waiting' : walkingTrackingSource;
  const labels = walkLabels[language] || walkLabels.fa;
  const estimatedPosition = walkingUi && (walkingTrackingSource === 'dr' || Boolean(reviewMode)
    || (rerouting && walkingRerouteRequest.current?.estimated));
  useEffect(() => {
    // A prolonged ambiguous departure also uses this review. Rerouting and acknowledging
    // the sheet never modify sensor accuracy or reset the reference.
    if (!walkingUi || reviewed || review) return;
    const tracker = progressTracker.current;
    const now = Date.now();
    const sourcesExpired = gpsWalking && now >= resumeTrackingGraceUntil.current
      && ['waiting', 'direction', 'reverse'].includes(walkingTrackingSource)
      && walkingSourcesExpired(tracker.walkTrustedPosition, tracker.walkFix?.timestamp, isDrActive ? drTimestamp : null,
        now, policy.measurement_max_age_ms);
    const uncertaintyHigh = Number.isFinite(drStep.timestamp) && Number.isFinite(uncertainty)
      && uncertainty >= policy.warning_uncertainty_m
      && (!gpsWalking || (tracker.walkEstimated && !tracker.walkDeparture?.confirmedAt));
    if (sourcesExpired || uncertaintyHigh || tracker.needsWalkingReview) {
      reviewFixes.current = null;
      setReview('confirm');
    }
  }, [walkingUi, reviewed, review, drStep, uncertainty, policy.warning_uncertainty_m, policy.measurement_max_age_ms,
    gpsWalking, walkingTrackingSource, positionClock, isDrActive, drTimestamp]);
  const distanceWarning = !blindWalking && liveRouting && Boolean(destination?.coordinates) && !policy.gps_enabled
    && Number.isFinite(routeDistance) && routeDistance > policy.snap_distance_m;
  const openDistanceMessage = useCallback(() => {
    window.clearTimeout(distanceMessageTimer.current);
    setShowDistanceMessage(true);
    distanceMessageTimer.current = window.setTimeout(() => setShowDistanceMessage(false), 4000);
  }, []);
  useEffect(() => {
    if (distanceWarning) openDistanceMessage();
    else setShowDistanceMessage(false);
    return () => window.clearTimeout(distanceMessageTimer.current);
  }, [distanceWarning, openDistanceMessage]);
  const stepCount = routeData?.steps?.length ?? 0;
  const nextGuideStep = routeData?.steps?.[currentStep + 1];
  const remainingM = !walkingTurns || browsingPause ? undefined
    : (navigationFrame.markerMatched === false && navigationFrame.markerReason !== 'outside') || rerouting || reviewMode
      || (navigationFrame.routeM > 0 && ['waiting', 'direction', 'reverse'].includes(walkingTrackingSource))
      ? null : navigationFrame.routeM;
  const guideInstruction = hasArrived ? arrivalAnnouncement
    : liveRouting ? liveStepInstruction(displayedStep, rngText, finalStepContext(displayedStep, routeData?.steps?.[displayedIndex - 1], remainingM)) : displayedStep?.instruction;
  const finalApproach = liveRouting && !hasArrived && displayedStep?.type === 'stepArriveDestination';
  const stepPreview = browsingPause || previewingStep;
  const visualProgress = stepPreview ? displayedStep?.fromM ?? navigationFrame.routeM : navigationFrame.routeM;
  const mapTurns = useMemo(() => remainingGuideTurns(stepGuide, visualProgress, stepPreview), [stepGuide, visualProgress, stepPreview]);
  const previewDestination = stepPreview && !finalApproach && displayedStep?.type === 'stepArriveDestination';
  const nextTurn = !hasArrived && !previewDestination ? mapTurns[0] : null;
  const turnMemory = useRef({ route: null, step: null, history: new Map() });
  const activeCue = walkingUi && !stepPreview && !reviewMode && !rerouting && !routeUpdate
    && selectedSoundOption !== 'off' && navigationFrame.mode === 'live' && nextTurn
    ? internalTurnCue(stepGuide, mapTurns, visualProgress) : null;
  const cueKey = activeCue ? activeCue.group.map(t => t.index).join(',') + '/' + activeCue.stage : null;
  const currentCue = useRef(null);
  currentCue.current = activeCue;

  useEffect(() => {
    const memory = turnMemory.current;
    if (!isRoutingActive || memory.route !== routeGeo || memory.step !== currentStep) {
      memory.route = routeGeo;
      memory.step = currentStep;
      memory.history.clear();
    }
    const cue = currentCue.current;
    const audio = audioRef.current;
    if (!cueKey || !audio || !cue || pauseRef.current) return;
    let cancelled = false;
    let owner;
    const announce = async () => {
      if (cancelled || pauseRef.current || !currentCue.current || document.hidden) return;
      const fresh = currentCue.current;
      if (!reserveTurnCue(memory.history, fresh, Date.now())) return;
      const [first, ...others] = fresh.group;
      const then = { fa: '، سپس ', ar: '، ثم ', ur: '، پھر ', en: ', then ' }[language] || ', then ';
      const message = [stepActionLabel(intl, first.direction, '', first, fresh.meters),
        ...others.map(t => turnName(intl, t.direction, t.angle))].join(then);
      try {
        const blob = await ttsService.fetchSpeech(message, language ? { language } : {});
        if (cancelled || pauseRef.current || document.hidden || !currentCue.current) return;
        owner = ++voiceOwner.current;
        audio.pause();
        if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = URL.createObjectURL(blob);
        audio.src = audioUrlRef.current;
        await audio.play();
      } catch (error) {
        if (!cancelled) console.warn('Turn audio unavailable', error);
      }
    };
    const wait = Math.max(0, (memory.history.get('time') || 0) + 2400 - Date.now());
    const timer = window.setTimeout(announce, wait);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (owner === voiceOwner.current) audio.pause();
    };
  }, [cueKey, routeGeo, currentStep, isRoutingActive, intl, language]);

  const turnDistance = nextTurn ? Math.max(0, Math.round(nextTurn.distance - visualProgress * stepGuide.shape.distance)) : null;
  const pastManeuver = !stepPreview && stepGuide?.shape
    && (stepGuide.sequence.length > 0 || ['left', 'right', 'bend-left', 'bend-right', 'down'].includes(stepGuide.direction));
  const displayedDirection = hasArrived ? 'arrived' : nextTurn?.direction
    ?? (finalApproach || pastManeuver ? 'up' : stepGuide?.direction);
  const actionLabel = nextTurn && turnDistance === 0 && !stepPreview
    ? turnName(intl, nextTurn.direction, nextTurn.angle)
    : stepActionLabel(intl, displayedDirection, guideInstruction, nextTurn, turnDistance);
  const stepNumberLabel = intl.formatMessage({ id: 'stepNumber' }, { num: formatDigits(displayedIndex + 1) });
  const confirmsFloor = liveRouting && !isPaused && guideStep?.type === 'stepChangeFloor' && !escalator;
  const waitingForEscalator = escalator || (liveRouting && blindWalking && nextGuideStep?.timedEscalator);
  const directionDisabled = hasArrived || !routeGeo || !displayedStep || isResuming
    || (!isPaused && Boolean(waitingForEscalator))
    || (liveRouting && !confirmsFloor && displayedIndex >= stepCount - 1);

  const completeFloorTransfer = useCallback((nextIndex, floor, landing, manual) => {
    cancelResume();
    const dr = advancedDeadReckoningService;
    const { positionAccuracy, distanceSinceAnchor } = dr;
    qrAnchorRef.current = null;
    walkingGpsRef.current = null;
    const blindLanding = policy.gps_enabled && !(gpsWalking && manual) ? null : landing;
    const displayLanding = gpsWalking ? landing : blindLanding;
    resetProgress(displayLanding ? 0 : null, distanceSinceAnchor, displayLanding);
    if (gpsWalking && manual && landing) {
      walkingStart.current = { geo: landing, floor, timestamp: Date.now(), accuracy: policy.manual_accuracy_m };
    }
    setSessionFloor(floor);
    if (manual && landing) confirmedLanding.current = { ...landing, floor, timestamp: Date.now() };
    if (blindLanding && Number.isFinite(positionAccuracy)) {
      dr.reset(blindLanding, { accuracy: positionAccuracy, distanceSinceAnchor, mode: transportMode });
    } else dr.reset(null);
    setCurrentStep(previous => Math.max(previous, nextIndex));
  }, [policy.gps_enabled, policy.manual_accuracy_m, gpsWalking, resetProgress, transportMode, cancelResume]);

  useEffect(() => {
    if (!escalator || isPaused || document.hidden) return;
    if (escalatorClock.current?.step !== currentStep) {
      escalatorClock.current = { step: currentStep, remainingMs: escalator.durationMs, startedAt: null };
    }
    const clock = escalatorClock.current;
    clock.remainingMs = Math.min(escalator.durationMs, clock.remainingMs);
    clock.startedAt = performance.now();
    const timer = setTimeout(() => {
      if (pauseRef.current || document.hidden || escalatorClock.current !== clock) return;
      escalatorClock.current = null;
      completeFloorTransfer(currentStep + 1, escalator.toFloor, escalator.exit, false);
      // A timer confirms transfer timing only. It cannot certify destination arrival.
    }, clock.remainingMs);
    return () => {
      clearTimeout(timer);
      clock.remainingMs = remainingEscalatorTime(clock);
      clock.startedAt = null;
    };
  }, [escalator, isPaused, currentStep, nextGuideStep, guideStep?.segmentId, completeFloorTransfer, finishNavigation]);

  const handleDirectionIconClick = (event) => {
    event.stopPropagation();
    if (directionDisabled) return;
    if (pauseRef.current) {
      setPausedPreviewStep(previous => Math.min((previous ?? currentStep) + 1, stepCount - 1));
      return;
    }
    if (liveRouting) {
      const nextStep = Math.min(currentStep + 1, stepCount - 1);
      if (confirmsFloor) {
        const point = activeRouteCoordinates(routeGeo, nextGuideStep)?.[0];
        completeFloorTransfer(nextStep, guideStep.toFloor, point ? { lng: point[0], lat: point[1] } : null, true);
        return;
      }
      if (policy.gps_enabled && !gpsWalking) resetProgress(null, advancedDeadReckoningService.distanceSinceAnchor, null, routeDistance);
      // GPS may already have advanced this step by the time the tap is applied.
      setCurrentStep(previous => Math.max(previous, nextStep));
      return;
    }
    cancelResume();
    advancedDeadReckoningService.stop();
    setIsRoutingActive(false);
    setHasArrived(false);
    setIsDemoMode(true);
    setCurrentStep(previous => nextDemoStep(previous, stepCount));
  };

  const handleEmergencySelect = (type) => {
    if (emergencyInFlight.current) return;
    setSelectedEmergency(type);
  };

  const handleSoundOptionSelect = (option) => {
    setSelectedSoundOption(option);
  };

  const changeNavigationZoom = delta => {
    const map = routeMapRef.current?.getMap();
    if (!map) return;
    setNavigationZoom(zoom => Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), (zoom ?? map.getZoom()) + delta)));
  };

  const handleAllRoutesClick = () => {
    if (routeMapRef.current) {
      const map = routeMapRef.current.getMap();
      if (map) {
        setOriginalViewState({
          zoom: map.getZoom(),
          center: [map.getCenter().lat, map.getCenter().lng], // Store as [lat, lng]
          pitch: map.getPitch()
        });
      }
    }

    setShowAllRoutesView(true);
    setIsInfoModalOpen(true);

    if (routeMapRef.current && routeMapRef.current.fitRouteBounds) {
      routeMapRef.current.fitRouteBounds();
    }
  };

  const handleReturnToRoute = () => {
    if (routeMapRef.current) {
      const map = routeMapRef.current.getMap();
      if (map) {
        map.flyTo({
          center: [originalViewState.center[1], originalViewState.center[0]], // Convert to [lng, lat]
          zoom: originalViewState.zoom,
          pitch: originalViewState.pitch,
          duration: 700
        });
      }
    }

    setShowAllRoutesView(false);
  };

  const handleShowAlternativeRoutes = () => {
    if (routeMapRef.current?.getMap) {
      const map = routeMapRef.current.getMap();
      setOriginalViewState({
        zoom: map.getZoom(),
        center: [map.getCenter().lat, map.getCenter().lng],
        pitch: map.getPitch(),
        isAlternativeRoutes: true
      });
    }

    setShowAlternativeRoutes(true);
    setShowAlternativeRoutesOnMap(true);
    setIsInfoModalOpen(true);

    if (routeMapRef.current?.fitRouteBounds) {
      routeMapRef.current.fitRouteBounds();
    }
  };

  const handleReturnFromAlternativeRoutes = () => {
    if (routeMapRef.current?.getMap) {
      const map = routeMapRef.current.getMap();
      map.flyTo({
        center: [originalViewState.center[1], originalViewState.center[0]],
        zoom: originalViewState.zoom,
        pitch: originalViewState.pitch,
        duration: 700
      });
    }

    setShowAlternativeRoutes(false);
    setShowAlternativeRoutesOnMap(false);
  };

  const handleSelectAlternativeRoute = (displayRoute) => {
    const route = alternativeRoutes.find(alt => alt.geo === displayRoute?.geo);
    if (!route?.geo || !route?.steps) {
      console.warn('Selected alternative route is missing geo or steps');
      return;
    }

    const currentRoute = {
      geo: routeGeo,
      steps: routeSteps,
      from: origin?.name || '',
      to: destination?.name || '',
      via: storedRouteSahns,
      sahns: storedRouteSahns
    };
    const newAlternatives = alternativeRoutes.filter(
      (alt) => alt.geo !== route.geo
    );

    if (currentRoute.geo && currentRoute.steps) {
      newAlternatives.push(currentRoute);
    }

    cancelResume();
    // Update the route, instructions and alternatives as one store snapshot.
    useRouteStore.setState({ routeGeo: route.geo, routeSteps: route.steps, alternativeRoutes: newAlternatives });
    const routeStart = getNavigationStartLocation(route.geo);
    if (routeStart) {
      const [startLat, startLng] = routeStart;
      initialRouteCoordRef.current = `${startLat},${startLng}`;
      setUserLocation(routeStart);
    }
    sessionStorage.setItem('routeGeo', JSON.stringify(route.geo));
    sessionStorage.setItem('routeSteps', JSON.stringify(route.steps));
    sessionStorage.setItem('alternativeRoutes', JSON.stringify(newAlternatives));
    sessionStorage.setItem('routeSahns', JSON.stringify(route.via?.length ? route.via : route.sahns || []));
    sessionStorage.removeItem('routeSummaryData');
    sessionStorage.setItem('manualRouteSelected', 'true');
    setCurrentStep(0);
    setIsDemoMode(false);
    setHasArrived(false);
    advancedDeadReckoningService.stop();
    setIsRoutingActive(false);
    setShowAlternativeRoutes(false);
    setShowAlternativeRoutesOnMap(false);
  };

  const getTransportIcon = (mode) => {
    switch (mode) {
      case 'walking':
        return (
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-walk"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M13 4m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M7 21l3 -4" /><path d="M16 21l-2 -4l-3 -3l1 -6" /><path d="M6 12l2 -3l4 -1l3 3l3 1" /></svg>
        );
      case 'electric-car':
        return (
          <svg width="24" height="24" viewBox="0 0 25 25" fill="none" xmlns="http://www.w3.org/2000/svg"><path fillRule="evenodd" clipRule="evenodd" d="M12.5 2.5C8.72876 2.5 6.84315 2.5 5.67157 3.67157C4.60848 4.73467 4.51004 6.3857 4.50093 9.5H3.5C2.94772 9.5 2.5 9.94772 2.5 10.5V11.5C2.5 11.8148 2.64819 12.1111 2.9 12.3L4.5 13.5C4.50911 16.6143 4.60848 18.2653 5.67157 19.3284C5.91375 19.5706 6.18645 19.7627 6.5 19.9151V21.4999C6.5 22.0522 6.94772 22.4999 7.5 22.4999H9C9.55228 22.4999 10 22.0522 10 21.4999V20.4815C10.7271 20.5 11.5542 20.5 12.5 20.5C13.4458 20.5 14.2729 20.5 15 20.4815V21.4999C15 22.0522 15.4477 22.4999 16 22.4999H17.5C18.0523 22.4999 18.5 22.0522 18.5 21.4999V19.9151C18.8136 19.7627 19.0862 19.5706 19.3284 19.3284C20.3915 18.2653 20.4909 16.6143 20.5 13.5L22.1 12.3C22.3518 12.1111 22.5 11.8148 22.5 11.5V10.5C22.5 9.94772 22.0523 9.5 21.5 9.5H20.4991C20.49 6.3857 20.3915 4.73467 19.3284 3.67157C18.1569 2.5 16.2712 2.5 12.5 2.5ZM6 10C6 11.4142 6 12.1213 6.43934 12.5607C6.87868 13 7.58579 13 9 13H12.5H16C17.4142 13 18.1213 13 18.5607 12.5607C19 12.1213 19 11.4142 19 10V7.5C19 6.08579 19 5.37868 18.5607 4.93934C18.1213 4.5 17.4142 4.5 16 4.5H12.5H9C7.58579 4.5 6.87868 4.5 6.43934 4.93934C6 5.37868 6 6.08579 6 7.5V10ZM6.75 16.5C6.75 16.0858 7.08579 15.75 7.5 15.75H9C9.41421 15.75 9.75 16.0858 9.75 16.5C9.75 16.9142 9.41421 17.25 9 17.25H7.5C7.08579 17.25 6.75 16.9142 6.75 16.5ZM18.25 16.5C18.25 16.0858 17.9142 15.75 17.5 15.75H16C15.5858 15.75 15.25 16.0858 15.25 16.5C15.25 16.9142 15.5858 17.25 16 17.25H17.5C17.9142 17.25 18.25 16.9142 18.25 16.5Z" fill="#1E2023" /></svg>
        );
      case 'wheelchair':
        return (
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-wheelchair"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M11 5m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M11 7l0 8l4 0l4 5" /><path d="M11 11l5 0" /><path d="M7 11.5a5 5 0 1 0 6 7.5" /></svg>
        );
      default:
        return null;
    }
  };

  if (!routeData) {
    return (
      <div className="loading">
        <FormattedMessage id="loading" />
      </div>
    );
  }

  return (
    <div className="routing-page" data-start-preview={confirmStart || undefined}
      style={confirmStart && startSheetHeight ? { '--start-sheet': startSheetHeight + 'px' } : undefined}
      data-walk-ui={walkActive || undefined} data-estimated={estimatedPosition || undefined}
      data-walk-sheet={reviewMode || undefined} data-navigation-mode={isPaused ? 'paused' : navigationFrame.mode} data-current-step={currentStep}>
      {confirmStart && !liveRouting && <NavigationDecision kind="start" onHeight={setStartSheetHeight} point={startPoint} language={language}
        onDismiss={() => {
          pendingWalkingStart.current = null;
          acceptedOrigin.current = null;
          setNavigationStarting(false);
          setConfirmStart(false);
        }} onPrimary={() => startRouting(true)}
        onSecondary={() => {
          navigate('/mpr', { state: { chooseOriginFor: destination } });
        }} />}
      {confirmArrival && liveRouting && !isPaused && !hasArrived &&
        <NavigationDecision kind="arrival" point={nearbyDestination ? { ...destination, name: nearbyName || rngText.toEnd } : destination} language={language} onDismiss={dismissArrival}
          onPrimary={() => {
            const floor = getSessionFloor();
            const snapshot = walkableTrip.current?.read(floor,gender,routeGeo);
            const candidate = estimatedDestinationPresence.current;
            const publicEstimate = candidate?.context === progressContext && candidate.session === userSessionGeneration
              && candidate.route === routeGeo && snapshot?.live
              && walkingDestinationPresence(candidate,destination,routeGeo,floor,snapshot.areas,getNavigationPolicy(),Date.now(),'dr');
            const evidence = destinationPresence.current;
            const nearbyFix = evidence?.nearby?.last;
            const publicGps = evidence?.route === routeGeo && evidence.destination === destination
              && evidence.session === userSessionGeneration && evidence.floor === floor
              && evidence.nearby?.confirmed && snapshot?.live
              && walkingDestinationPresence(nearbyFix,destination,routeGeo,floor,snapshot.areas,getNavigationPolicy(),Date.now(),'gps-approach');
            if ((!progressTracker.current.estimatedNear && !publicEstimate && !publicGps)
              || evidence?.dismissed || pauseRef.current || document.hidden || floor !== getPointFloor(destination)) return;
            if (publicGps) {
              // Retain the observed final fix for end-of-trip history.
              gpsFixRef.current = {...nearbyFix,floor};
              evidence.finalGps = gpsFixRef.current;
              setGpsTimestamp(nearbyFix.timestamp);
              setUserLocation([nearbyFix.lat,nearbyFix.lng]);
            }
            setCurrentStep(routeData.steps.length - 1);
            signalNavigation('arrival.confirmed', { floor });
            finishNavigation();
          }}
          onExtra={() => { dismissArrival(); qrButton.current?.click(); }} />}
      {showStepDiagnostics && (
        <NavigationStepDiagnostics
          service={advancedDeadReckoningService}
          tracker={progressTracker.current}
          mode={isPaused ? 'paused' : navigationFrame.mode}
          stage={currentStep + 1}
          routeLength={getLineDistanceMeters(getRouteCoordinates(routeGeo))}
          language={language}
          routeDistance={routeDistance}
        />
      )}
      {/* Separate overlay for info modal */}
      {isInfoModalOpen && isMapModalOpen && !showAllRoutesView && !showAlternativeRoutes && (
        <div
          className="info-modal-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              toggleInfoModal();
            }
          }}
        />
      )}

      {/* Existing overlay for other modals */}
      {(showEmergencyModal || showSoundModal) && (
        <div className="modal-overlay" onClick={() => {
          if (showEmergencyModal) toggleEmergencyModal();
          if (showSoundModal) toggleSoundModal();
        }} />
      )}

      {/* Emergency Modal */}
      {(showEmergencyModal || isClosingEmergency) && (
        <div className={`emergency-modal ${isClosingEmergency ? 'closing' : ''}`}>
          <div className="modal-toggle2 emergency-toggle" onClick={toggleEmergencyModal}>
            <div className="toggle-handle2"></div>
          </div>
          <div className="emergency-modal-content">
            <h3 className="emergency-modal-title">
              <FormattedMessage id="emergencyTitle" />
            </h3>
            <p className="emergency-modal-subtitle">
              <FormattedMessage id="emergencySubtitle" />
            </p>

            <div className="emergency-options">
              <button
                className={`emergency-option ${selectedEmergency === 'fire' ? 'selected' : ''}`}
                onClick={() => handleEmergencySelect('fire')}
              >
                <FormattedMessage id="emergencyFire" />
              </button>
              <button
                className={`emergency-option ${selectedEmergency === 'theft' ? 'selected' : ''}`}
                onClick={() => handleEmergencySelect('theft')}
              >
                <FormattedMessage id="emergencyTheft" />
              </button>
              <button
                className={`emergency-option ${selectedEmergency === 'medical' ? 'selected' : ''}`}
                onClick={() => handleEmergencySelect('medical')}
              >
                <FormattedMessage id="emergencyMedical" />
              </button>
              <button
                className={`emergency-option ${selectedEmergency === 'missing' ? 'selected' : ''}`}
                onClick={() => handleEmergencySelect('missing')}
              >
                <FormattedMessage id="emergencyMissing" />
              </button>
            </div>

            <div className="emergency-description">
              <textarea
                placeholder={intl.formatMessage({ id: 'emergencyPlaceholder' })}
                className="emergency-textarea"
                value={emergencyDescription}
                onChange={(e) => { if (!emergencyInFlight.current) setEmergencyDescription(e.target.value); }}
              />
            </div>

            <button
              className="emergency-submit-button"
              onClick={handleEmergencySubmit}
            >
              <FormattedMessage id="emergencySubmit" />
            </button>
          </div>
        </div>
      )}

      {/* Sound Settings Modal */}
      {(showSoundModal || isClosingSound) && (
        <div className={`sound-modal ${isClosingSound ? 'closing' : ''}`}>
          <div className="modal-toggle2 sound-toggle" onClick={toggleSoundModal}>
            <div className="toggle-handle2"></div>
          </div>
          <div className="sound-modal-content">
            <h3 className="sound-modal-title">
              <FormattedMessage id="soundSettingsTitle" />
            </h3>
            <div className="sound-options">
              <div className="option-box">
                <button
                  className={`sound-option ${selectedSoundOption === 'on' ? 'selected' : ''}`}
                  onClick={() => handleSoundOptionSelect('on')}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="34"
                    height="34"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="icon icon-tabler icons-tabler-outline icon-tabler-volume"
                  >
                    <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                    <path d="M15 8a5 5 0 0 1 0 8" />
                    <path d="M17.7 5a9 9 0 0 1 0 14" />
                    <path d="M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5" />
                  </svg>
                </button>
                <span className={`option-text ${selectedSoundOption === 'on' ? 'selected' : ''}`}>
                  <FormattedMessage id="soundOptionOn" />
                </span>
              </div>
              <div className="option-box">
                <button
                  className={`sound-option ${selectedSoundOption === 'alertOnly' ? 'selected' : ''}`}
                  onClick={() => handleSoundOptionSelect('alertOnly')}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="34"
                    height="34"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="icon icon-tabler icons-tabler-outline icon-tabler-alert-triangle"
                  >
                    <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                    <path d="M12 9v4" />
                    <path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z" />
                    <path d="M12 16h.01" />
                  </svg>
                </button>
                <span className={`option-text ${selectedSoundOption === 'alertOnly' ? 'selected' : ''}`}>
                  <FormattedMessage id="soundOptionAlertOnly" />
                </span>
              </div>
              <div className="option-box">
                <button
                  className={`sound-option ${selectedSoundOption === 'off' ? 'selected' : ''}`}
                  onClick={() => handleSoundOptionSelect('off')}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="34"
                    height="34"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="icon icon-tabler icons-tabler-outline icon-tabler-volume-off"
                  >
                    <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                    <path d="M15 8a5 5 0 0 1 1.912 4.934m-1.377 2.602a5 5 0 0 1 -.535 .464" />
                    <path d="M17.7 5a9 9 0 0 1 2.362 11.086m-1.676 2.299a9 9 0 0 1 -.686 .615" />
                    <path d="M9.069 5.054l.431 -.554a.8 .8 0 0 1 1.5 .5v2m0 4v8a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l1.294 -1.664" />
                    <path d="M3 3l18 18" />
                  </svg>
                </button>
                <span className={`option-text ${selectedSoundOption === 'off' ? 'selected' : ''}`}>
                  <FormattedMessage id="soundOptionOff" />
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Header with Route Information */}
      {/* <div className="routing-header">
        <div className="header-info-rng">
          <div className="header-info-item">
            <div className="header-icon">
              {getTransportIcon(routeData.mode || transportMode)}
            </div>
            <span className="header-value">{formatDigits(routeData.totalTime)}</span>
          </div>
          <div className="header-info-item">
            <span className="place-meta-separator">|</span>
            <span className="header-label"><FormattedMessage id="arrivalTime" /></span>
            <span className="header-value arrival-time">{formatDigits(routeData.arrivalTime)}</span>
            <span className="place-meta-separator">|</span>
          </div>
          <div className="header-info-item">
            <div className="header-icon">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-route"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M3 19a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M19 7a2 2 0 1 0 0 -4a2 2 0 0 0 0 4z" /><path d="M11 19h5.5a3.5 3.5 0 0 0 0 -7h-8a3.5 3.5 0 0 1 0 -7h4.5" /></svg>
            </div>
            <span className="header-value">{formatDigits(routeData.totalDistance)}</span>
          </div>
        </div>
      </div> */}

      {/* Live Image Container */}
      <div className={`live-image-container${largePhoto ? ' large-photo' : ''}`}>
        <RngGuidanceImage
          key={JSON.stringify([guidanceContextKey, guidanceImageUrl])}
          lookup={imageLookup}
          retryOnNewLookup={navigationFrame.mode === 'live'}
          loading={guidanceImage.loading}
          error={guidanceImage.error}
        />
        <div className="fixed-header-icons">
          <BackButton onClick={handleBackNavigation} />
          <button className="profile-icon" onClick={() => {
            if (accessToken && user) {
              navigate('/profile');
            } else {
              localStorage.setItem('profile_origin_page', location.pathname);
              navigate('/login');
            }
          }}>
            <svg width="22" height="22" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">
              <circle cx="9.99984" cy="5" r="3.33333" fill="#1E2023" />
              <ellipse cx="9.99984" cy="14.1667" rx="5.83333" ry="3.33333" fill="#1E2023" />
            </svg>
          </button>
          <div id="rng-distance-message" className="rng-distance-message-region" role="status">
            {distanceWarning && showDistanceMessage && (
              <span className="rng-distance-message" data-testid="navigation-warning">{qrText.distanceWarning}</span>
            )}
          </div>
        </div>
        <button type="button" className="rng-photo-size" aria-label={intl.formatMessage({ id: 'guidanceImageAlt' })}
          aria-expanded={largePhoto} onClick={() => setLargePhoto(!largePhoto)}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d={largePhoto ? 'M10 3v7H3m11 11v-7h7' : 'M3 10V3h7m11 11v7h-7'} />
          </svg>
        </button>
      </div>

      {/* Map Section */}
      <div className="map-section">
        {walkingUi && !showGpsOffline && !selectingPosition && (
          <RngWalkPill source={routeUpdate || (reviewMode ? 'dr' : noticeSource)} labels={labels}
            hidden={reviewMode === 'choices' || isInfoModalOpen} />
        )}
        {(walkingNoticeActive || (blindWalking && liveRouting && !hasArrived)) && (
          <RngTrackingNotice source={gpsWalking && !uncertainMarker && !['direction', 'reverse'].includes(noticeSource)
            && (permissionMissing || (gpsPermission === 'prompt' && noticeSource === 'dr'))
            ? 'permission' : noticeSource} language={language}
            hidden={!walkingUi || showGpsOffline || !!reviewMode || !!routeUpdate
              || ['dr', 'gps'].includes(noticeSource)} />
        )}
        {showGpsOffline && !isGpsNoticeDismissed && (
          <div
            ref={gpsNoticeRef}
            className={`gps-offline-notification ${isInfoModalOpen ? 'hidden' : ''} ${isGpsNoticeClosing ? 'dismissing' : ''}`}
          >
            <div className="gps-offline-content">
              <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className="icon icon-tabler icons-tabler-filled icon-tabler-alert-circle">
                <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                <path d="M12 2c5.523 0 10 4.477 10 10a10 10 0 0 1 -19.995 .324l-.005 -.324l.004 -.28c.148 -5.393 4.566 -9.72 9.996 -9.72zm.01 13l-.127 .007a1 1 0 0 0 0 1.986l.117 .007l.127 -.007a1 1 0 0 0 0 -1.986l-.117 -.007zm-.01 -8a1 1 0 0 0 -.993 .883l-.007 .117v4l.007 .117a1 1 0 0 0 1.986 0l.007 -.117v-4l-.007 -.117a1 1 0 0 0 -.993 -.883z" />
              </svg>
              <div className="gps-offline-text">
                <div className="gps-offline-message">
                  <FormattedMessage id={permissionMissing ? 'rngLocationPermissionMissing' : 'gpsOfflineMessage'} />
                </div>
              </div>
            </div>
          </div>
        )}
        <div ref={rngMapContainer} className={`map-container-rng ${!showAllRoutesView && !showAlternativeRoutes && isInfoModalOpen ? 'dark-overlay' : 'No-dark-overlay'}`}>
          {!confirmStart && !selectingPosition && <FloorControl routeFloor={navigationFrame.floor} syncRouteFloor={!browsingPause} style={{ top: 16, bottom: 'auto' }} />}
          {confirmStart && validPoint(origin) && <div className="rng-start-pin" aria-hidden="true">
            <span>{{ fa: 'مبدأ', ar: 'البداية', ur: 'آغاز', en: 'Start' }[language] || 'مبدأ'}</span>
          </div>}
          {selectingPosition && <div className="rng-map-pin" aria-hidden="true" />}
          <RouteMap
            startPoint={confirmStart && validPoint(startPoint) ? startPoint.coordinates : null}
            selectingPosition={selectingPosition}
            recalculating={rerouting}
            showReturnLine={walkActive && !rerouting && !reviewMode && navigationFrame.markerReason === 'outside'}
            departurePoint={rerouting ? progressTracker.current.drDeparture?.nearest : null}
            ref={routeMapRef}
            userLocation={navigationLocation}
            userHeading={navigationFrame.mapHeading ?? effectiveHeading}
            markerHeading={walkActive ? navigationFrame.markerHeading : null}
            navigationControlled={true}
            autoIndoorMap={navigationFrame.mode === 'live' || navigationFrame.mode === 'arrived'}
            lowerNavigationMarker={isRoutingActive && !isDemoMode && !reviewMode}
            navigationArrived={hasArrived}
            arrivalLabel={hasArrived ? guideInstruction : undefined}
            isOverviewMode={isOverviewMode}
            guideTurn={nextTurn}
            guideTurns={nextTurn ? (walkingTurns ? mapTurns : mapTurns.slice(0, 1)) : null}
            progressRouteM={navigationFrame.markerMatched ? navigationFrame.markerRouteM ?? navigationFrame.routeM : navigationFrame.routeM}
            showSelectedStepPath={browsingPause || (!isPaused && ['preview', 'demo'].includes(navigationFrame.mode))}
            showDrTrace={isRoutingActive && !isDemoMode && !browsingPause}
            routeSteps={routeData.steps}
            currentStep={displayedIndex}
            isInfoModalOpen={isInfoModalOpen}
            isMapModalOpen={isMapModalOpen}
            origin={origin}
            destination={destination}
            liveWalking={walkActive && followDisplay}
            smoothNavigationPosition={walkActive && followDisplay && navigationFrame.markerMatched}
            gpsFix={policy.gps_enabled && navigationFrame.mode === 'live'
              ? gpsWalking ? progressTracker.current.walkEstimated ? null : progressTracker.current.walkFix : gpsFixRef.current
              : null}
            is3DView={is3DView && !isOverviewMode}
            navigationZoom={navigationZoom}
            onNavigationZoom={showMapControls ? setNavigationZoom : undefined}
            onMapBearingChange={showMapNorth}
            routeGeo={routeGeo}
            routeFloor={navigationFrame.floor}
            onSelectLandmark={handleLandmarkSelection}
            alternativeRoutes={routeData.alternativeRoutes}
            onSelectAlternativeRoute={handleSelectAlternativeRoute}
            showAlternativeRoutes={showAlternativeRoutesOnMap}
          />
          {showMapControls && (
            <RngMapControls language={language} is3DView={is3DView} panelRef={infoModalRef}
              onToggleView={() => setIs3DView(value => !value)} onZoom={changeNavigationZoom} />
          )}
        </div>

        {reviewMode && (
          <RngCorrectionSheet phase={reviewMode} labels={labels} busy={correcting} error={correctionError}
            onChange={changeReview} onCorrect={requestCorrection}
            onScan={() => { cancelReroute(); qrButton.current?.click(); }}
            onConfirm={() => { setReviewed(true); changeReview(null); setRouteUpdate('confirmed'); }} />
        )}
        {/* Info Modal Wrapper */}
        <div className={`info-modal-wrapper ${isMapModalOpen ? 'visible' : 'hidden'}`}>
          {showAllRoutesView ? (
            <div className="all-routes-view">
              <div className="all-routes-content">
                <div className="all-routes-header">
                  <div className="all-routes-info">
                    <span><FormattedMessage id="arrivalTime" /></span>
                    <span className="all-routes-arrival-time">{formatDigits(routeData.arrivalTime)}</span>
                  </div>
                  <div className="all-routes-details">
                    <div className="all-routes-item">
                      <div className="all-routes-icon">
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-walk"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M13 4m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M7 21l3 -4" /><path d="M16 21l-2 -4l-3 -3l1 -6" /><path d="M6 12l2 -3l4 -1l3 3l3 1" /></svg>
                      </div>
                      <div className="all-routes-text">
                        <span className="all-routes-value">{formatDigits(routeData.totalTime)}</span>
                      </div>
                    </div>
                    <div className="all-routes-item">
                      <div className="all-routes-icon">
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-route"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M3 19a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M19 7a2 2 0 1 0 0 -4a2 2 0 0 0 0 4z" /><path d="M11 19h5.5a3.5 3.5 0 0 0 0 -7h-8a3.5 3.5 0 0 1 0 -7h4.5" /></svg>
                      </div>
                      <div className="all-routes-text">
                        <span className="all-routes-value">{formatDigits(routeData.totalDistance)}</span>
                      </div>
                    </div>
                  </div>
                </div>
                <button className="return-to-route-button2" onClick={handleReturnToRoute}>
                  <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                    <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                    <path d="M11.092 2.581a1 1 0 0 1 1.754 -.116l.062 .116l8.005 17.365c.198 .566 .05 1.196 -.378 1.615a1.53 1.53 0 0 1 -1.459 .393l-7.077 -2.398l-6.899 2.338a1.535 1.535 0 0 1 -1.52 -.231l-.112 -.1c-.398 -.386 -.556 -.954 -.393 -1.556l.047 -.15l7.97 -17.276z" />
                  </svg>
                  <span className="return-to-route-text">
                    <FormattedMessage id="returnToRoute" />
                  </span>
                </button>
              </div>
            </div>
          ) : showAlternativeRoutes ? (
            <div className="alternative-routes-view">
              <button className="return-to-route-button5" onClick={handleReturnFromAlternativeRoutes}>
                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                  <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                  <path d="M11.092 2.581a1 1 0 0 1 1.754 -.116l.062 .116l8.005 17.365c.198 .566 .05 1.196 -.378 1.615a1.53 1.53 0 0 1 -1.459 .393l-7.077 -2.398l-6.899 2.338a1.535 1.535 0 0 1 -1.52 -.231l-.112 -.1c-.398 -.386 -.556 -.954 -.393 -1.556l.047 -.15l7.97 -17.276z" />
                </svg>
                <span className="return-to-route-text">
                  <FormattedMessage id="returnToRoute" />
                </span>
              </button>

              <div className="alternative-routes-container">
                {routeData.alternativeRoutes.map(route => (
                  <div
                    key={route.id}
                    className="alternative-route-card"
                    onClick={() => handleSelectAlternativeRoute(route)}
                  >
                    <div className="route-title">
                      <span><FormattedMessage id="from" /> {route.from}</span>
                      <span ><FormattedMessage id="to" /> {route.to}</span>
                    </div>

                    <div className="route-via">
                      {formatNamedViaItems(route.via)}
                    </div>

                    <div className="route-stats">
                      <div className="route-stat">
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-walk">
                          <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                          <path d="M13 4m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />
                          <path d="M7 21l3 -4" />
                          <path d="M16 21l-2 -4l-3 -3l1 -6" />
                          <path d="M6 12l2 -3l4 -1l3 3l3 1" />
                        </svg>
                        <span>{formatDigits(route.totalTime)}</span>
                      </div>

                      <div className="route-stat">
                        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-route">
                          <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                          <path d="M3 19a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" />
                          <path d="M19 7a2 2 0 1 0 0 -4a2 2 0 0 0 0 4z" />
                          <path d="M11 19h5.5a3.5 3.5 0 0 0 0 -7h-8a3.5 3.5 0 0 1 0 -7h4.5" />
                        </svg>
                        <span>{formatDigits(route.totalDistance)}</span>
                      </div>
                    </div>

                    <button className="start-route-button7">
                      <svg className="rbt" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                        <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                        <path d="M11.092 2.581a1 1 0 0 1 1.754 -.116l.062 .116l8.005 17.365c.198 .566 .05 1.196 -.378 1.615a1.53 1.53 0 0 1 -1.459 .393l-7.077 -2.398l-6.899 2.338a1.535 1.535 0 0 1 -1.52 -.231l-.112 -.1c-.398 -.386 -.556 -.954 -.393 -1.556l.047 -.15l7.97 -17.276z" />
                      </svg>
                      <FormattedMessage id="startRouting" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div
              ref={infoModalRef}
              className={`info-modal ${isInfoModalOpen ? 'open' : 'closed'} ${isInfoModalDragging ? 'dragging' : ''}`}
            >
              {isRoutingActive && !isDemoMode && destination?.coordinates && (
                <RngQrCorrection triggerRef={qrButton} text={qrText} onScan={correctRouteFromQr}
                  distanceWarning={distanceWarning} distanceMessageOpen={showDistanceMessage}
                  onDistanceWarningClick={openDistanceMessage} />
              )}
              {isRoutingActive && !isDemoMode && (
                <RngPauseControl paused={isPaused} busy={isResuming} text={pauseText}
                  interrupted={pausedNavigation?.reason === 'background'} error={resumeError} retryLabel={qrText.retry}
                  onClick={isPaused ? resumeNavigation : pauseNavigation} />
              )}
              <div
                className="info-content"
                onPointerDown={handleInfoDragStart}
                onPointerMove={handleInfoDragMove}
                onPointerUp={handleInfoDragEnd}
                onPointerCancel={handleInfoDragEnd}
              >
                <div className="modal-toggle3 info-toggle" onClick={handleInfoToggleClick}>
                  <div className="toggle-handle3"></div>
                </div>

                {/* Current Guide Display */}
                <div className="current-guide">
                  {rerouting ? <RngProgressBar label={destinationName || labels.rerouting} /> : displayedStep && (
                    <div className="guide-step active">
                      <p className="step-instruction">
                        <span
                          className="direction-icon-rng"
                          role="button"
                          tabIndex={directionDisabled ? -1 : 0}
                          aria-disabled={directionDisabled}
                          aria-label={confirmsFloor ? ({ fa: 'تأیید رسیدن به طبقه مقصد', en: 'Confirm arrival on destination floor', ar: 'تأكيد الوصول إلى طابق الوجهة', ur: 'منزل پر پہنچنے کی تصدیق' })[language] : isPaused ? rngText.previewNext : liveRouting ? rngText.nextLive : rngText.next}
                          onClick={handleDirectionIconClick}
                          onPointerDown={(event) => event.stopPropagation()}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              handleDirectionIconClick(event);
                            }
                          }}
                        >
                          <StepArrow direction={displayedDirection} />
                        </span>
                        <strong className="rng-action">{actionLabel || stepNumberLabel}</strong>
                        <span className="instruction-text">
                          {guideInstruction}
                          {escalator && !browsingPause ? ` ${rngText.floorTransfer}` : ''}
                          {confirmsFloor
                            ? ({ fa: ' پس از رسیدن، فلش را لمس کنید.', en: ' Tap the arrow after arriving.', ar: ' اضغط السهم بعد الوصول.', ur: ' پہنچنے کے بعد تیر دبائیں۔' })[language] : ''}
                        </span>
                        <span className="step-time">
                          {[
                            actionLabel && stepNumberLabel,
                            !finalApproach && displayedStep.distance && !formatDigits(guideInstruction).includes(formatDigits(displayedStep.distance))
                            && formatDigits(displayedStep.distance),
                            displayedStep.time && intl.formatMessage({ id: 'rngStepTime' }, { time: formatDigits(displayedStep.time) }),
                          ].filter(Boolean).join(' · ')}
                        </span>
                      </p>
                      <StepList steps={routeData.steps} guide={turnGuide} index={displayedIndex}
                        dialog={stepListDialog} showTrigger={!isInfoModalOpen} onOpen={openStepList}
                        onPreview={routeData.sourceGeo && (() => handleRouteOverviewClick({
                          index: displayedIndex,
                          geo: routeData.sourceGeo,
                          originFloor: routeOriginFloor,
                          steps: routeData.steps.map(({ instruction, distance, time, type, floor, coordinates }, index) => ({
                            instruction, distance, time, type, floor, coordinates, direction: turnGuide[index]?.direction
                          })),
                        }))} />
                    </div>
                  )}
                </div>
              </div>

              {isInfoModalOpen && (
                <div className="route-buttons">
                  <button type="button" className="route-button" aria-haspopup="dialog"
                    onClick={openStepList}>
                    <div className="button-icon">
                      <svg width="22" height="22" viewBox="0 0 21 20" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path fillRule="evenodd" clipRule="evenodd" d="M15.916 11.6666C14.3052 11.6666 12.9993 12.8819 12.9993 14.3811C12.9993 15.8684 13.9302 17.6041 15.3827 18.2248C15.7212 18.3695 16.1108 18.3695 16.4494 18.2248C17.9018 17.6041 18.8327 15.8684 18.8327 14.3811C18.8327 12.8819 17.5268 11.6666 15.916 11.6666ZM15.916 15.4166C16.3763 15.4166 16.7493 15.0435 16.7493 14.5833C16.7493 14.1231 16.3763 13.75 15.916 13.75C15.4558 13.75 15.0827 14.1231 15.0827 14.5833C15.0827 15.0435 15.4558 15.4166 15.916 15.4166Z" fill="#1E2023" />
                        <path fillRule="evenodd" clipRule="evenodd" d="M5.08268 1.66663C3.47185 1.66663 2.16602 2.88192 2.16602 4.38106C2.16602 5.86845 3.09692 7.6041 4.54932 8.22478C4.8879 8.36947 5.27746 8.36947 5.61604 8.22478C7.06845 7.6041 7.99935 5.86845 7.99935 4.38106C7.99935 2.88192 6.69351 1.66663 5.08268 1.66663ZM5.08268 5.41663C5.54292 5.41663 5.91602 5.04353 5.91602 4.58329C5.91602 4.12306 5.54292 3.74996 5.08268 3.74996C4.62245 3.74996 4.24935 4.12306 4.24935 4.58329C4.24935 5.04353 4.62245 5.41663 5.08268 5.41663Z" fill="#1E2023" />
                        <path fillRule="evenodd" clipRule="evenodd" d="M9.87573 4.16663C9.87573 3.82145 10.1556 3.54163 10.5007 3.54163H13.944C16.2367 3.54163 17.1086 6.53579 15.1743 7.76668L6.49826 13.2878C5.61904 13.8473 6.01537 15.2083 7.0575 15.2083H8.99185L8.80879 15.0252C8.56471 14.7812 8.56471 14.3854 8.80879 14.1414C9.05287 13.8973 9.4486 13.8973 9.69267 14.1414L10.9427 15.3914C11.1868 15.6354 11.1868 16.0312 10.9427 16.2752L9.69267 17.5252C9.4486 17.7693 9.05287 17.7693 8.80879 17.5252C8.56471 17.2812 8.56471 16.8854 8.80879 16.6414L8.99185 16.4583H7.0575C4.7648 16.4583 3.89291 13.4641 5.82716 12.2332L14.5032 6.71211C15.3824 6.15261 14.9861 4.79163 13.944 4.79163H10.5007C10.1556 4.79163 9.87573 4.5118 9.87573 4.16663Z" fill="#1E2023" />
                      </svg>
                    </div>
                    <span><FormattedMessage id="rngStepList" /></span>
                  </button>
                  <span className="sdivider"></span>
                  <button className="route-button" onClick={handleAllRoutesClick}>
                    <div className="button-icon">
                      <svg width="22" height="22" viewBox="0 0 21 20" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M2.52957 4.28868C2.16602 4.70251 2.16602 5.41203 2.16602 6.83108V14.6588C2.16602 15.6638 2.16602 16.1663 2.42818 16.5446C2.69034 16.9229 3.14869 17.0818 4.06538 17.3996L5.14387 17.7735C5.72799 17.976 6.17744 18.1318 6.55462 18.2322C6.80069 18.2976 7.02713 18.1045 7.02713 17.8499V5.22472C7.02713 5.01728 6.87405 4.84223 6.67299 4.79122C6.34863 4.70895 5.95874 4.57378 5.42436 4.38852C4.12999 3.93978 3.4828 3.71541 2.99036 3.94326C2.81553 4.02415 2.65865 4.14175 2.52957 4.28868Z" fill="#1E2023" />
                        <path d="M11.0163 2.90043L9.73636 3.78793C9.2733 4.109 8.93395 4.3443 8.64414 4.51206C8.5068 4.59156 8.41602 4.73539 8.41602 4.89408V17.4332C8.41602 17.742 8.736 17.9348 8.99615 17.7684C9.27537 17.5898 9.5951 17.3681 9.98236 17.0996L11.2623 16.2121C11.7254 15.891 12.0648 15.6557 12.3546 15.488C12.4919 15.4085 12.5827 15.2646 12.5827 15.1059V2.56683C12.5827 2.258 12.2627 2.06518 12.0025 2.2316C11.7233 2.41022 11.4036 2.63191 11.0163 2.90043Z" fill="#1E2023" />
                        <path d="M16.9333 2.60041L15.8548 2.22651C15.2707 2.02399 14.8213 1.8682 14.4441 1.76786C14.198 1.70241 13.9716 1.89555 13.9716 2.15017V14.7753C13.9716 14.9827 14.1246 15.1578 14.3257 15.2088C14.6501 15.2911 15.04 15.4263 15.5743 15.6115C16.8687 16.0602 17.5159 16.2846 18.0083 16.0568C18.1832 15.9759 18.3401 15.8583 18.4691 15.7113C18.8327 15.2975 18.8327 14.588 18.8327 13.1689V5.3412C18.8327 4.33622 18.8327 3.83372 18.5705 3.45542C18.3084 3.07712 17.85 2.91822 16.9333 2.60041Z" fill="#1E2023" />
                      </svg>
                    </div>
                    <span><FormattedMessage id="rngWholeRoute" /></span>
                  </button>
                  {!isRoutingActive && routeData.alternativeRoutes.length > 0 && (
                    <>
                      <span className="sdivider"></span>
                      <button className="route-button" onClick={handleShowAlternativeRoutes}>
                        <div className="button-icon">
                          <svg width="25" height="24" viewBox="0 0 25 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                            <path fillRule="evenodd" clipRule="evenodd" d="M3.96447 3.46447C2.5 4.92893 2.5 7.28595 2.5 12C2.5 16.714 2.5 19.0711 3.96447 20.5355C5.42893 22 7.78595 22 12.5 22C17.214 22 19.5711 22 21.0355 20.5355C22.5 19.0711 22.5 16.714 22.5 12C22.5 7.28595 22.5 4.92893 21.0355 3.46447C19.5711 2 17.214 2 12.5 2C7.78595 2 5.42893 2 3.96447 3.46447ZM8.53033 5.96967C8.82322 6.26256 8.82322 6.73744 8.53033 7.03033L8.31066 7.25H8.5C10.1795 7.25 11.6554 8.12162 12.5 9.43718C13.3446 8.12162 14.8205 7.25 16.5 7.25H16.6893L16.4697 7.03033C16.1768 6.73744 16.1768 6.26256 16.4697 5.96967C16.7626 5.67678 17.2374 5.67678 17.5303 5.96967L19.0303 7.46967C19.3232 7.76256 19.3232 8.23744 19.0303 8.53033L17.5303 10.0303C17.2374 10.3232 16.7626 10.3232 16.4697 10.0303C16.1768 9.73744 16.1768 9.26256 16.4697 8.96967L16.6893 8.75H16.5C14.7051 8.75 13.25 10.2051 13.25 12V18C13.25 18.4142 12.9142 18.75 12.5 18.75C12.0858 18.75 11.75 18.4142 11.75 18V12C11.75 10.2051 10.2949 8.75 8.5 8.75H8.31066L8.53033 8.96967C8.82322 9.26256 8.82322 9.73744 8.53033 10.0303C8.23744 10.3232 7.76256 10.3232 7.46967 10.0303L5.96967 8.53033C5.67678 8.23744 5.67678 7.76256 5.96967 7.46967L7.46967 5.96967C7.76256 5.67678 8.23744 5.67678 8.53033 5.96967Z" fill="#1E2023" />
                          </svg>
                        </div>
                        <span><FormattedMessage id="otherRoutes" /></span>
                      </button>
                    </>
                  )}
                </div>
              )}

              <div className="bottom-controls">
                <button
                  className={`start-routing-button ${isRoutingActive || hasArrived ? 'stop-routing' : ''}`}
                  type="button"
                  disabled={navigationStarting}
                  aria-busy={navigationStarting || undefined}
                  onKeyDown={event => {
                    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
                  }}
                  onClick={event => {
                    if (isRoutingActive || hasArrived) {
                      if (event.detail <= 1 && performance.now() >= stopAvailableAt.current) endTrip();
                      return;
                    }
                    startRouting();
                  }}
                >
                  {!navigationStarting && (isRoutingActive || hasArrived) ? (
                    <FormattedMessage id="stopRouting" />
                  ) : (
                    <span className="start-routing-label">
                      {navigationStarting && <span className="start-routing-spinner" aria-hidden="true" />}
                      <FormattedMessage id={navigationStarting ? 'startingNavigationShort' : 'startRouting'} />
                    </span>
                  )}
                </button>

                <span className="start-routing-announcement" role="status">
                  {navigationStarting && <FormattedMessage id="startingNavigation" />}
                </span>
                <div className="pc-container">
                  <button className="emergency-button" onClick={toggleEmergencyModal}>
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" className="icon icon-tabler icons-tabler-filled icon-tabler-alert-triangle"><path stroke="none" d="M0 0h24v24H0z" fill="none" /><path d="M12 1.67c.955 0 1.845 .467 2.39 1.247l.105 .16l8.114 13.548a2.914 2.914 0 0 1 -2.307 4.363l-.195 .008h-16.225a2.914 2.914 0 0 1 -2.582 -4.2l.099 -.185l8.11 -13.538a2.914 2.914 0 0 1 2.491 -1.403zm.01 13.33l-.127 .007a1 1 0 0 0 0 1.986l.117 .007l.127 -.007a1 1 0 0 0 0 -1.986l-.117 -.007zm-.01 -7a1 1 0 0 0 -.993 .883l-.007 .117v4l.007 .117a1 1 0 0 0 1.986 0l.007 -.117v-4l-.007 -.117a1 1 0 0 0 -.993 -.883z" /></svg>
                    {/* <span><FormattedMessage id="emergencyButtonLabel" /></span> */}
                  </button>
                  <button
                    className="sound-button"
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      toggleSoundModal();
                    }}
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="icon icon-tabler icons-tabler-outline icon-tabler-volume">
                      <path stroke="none" d="M0 0h24v24H0z" fill="none" />
                      <path d="M15 8a5 5 0 0 1 0 8" />
                      <path d="M17.7 5a9 9 0 0 1 0 14" />
                      <path d="M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default RoutingPage;
