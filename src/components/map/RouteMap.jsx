import GpsAccuracyCircle from './GpsAccuracyCircle';
import { routeCoordinates as getRouteCoordinates, routeCoordinatesOnFloor, routeOnFloor, routeOnMapFloor, isMultifloor } from '../../utils/multifloorRoute';
import { normalizeFloor } from '../../utils/floors';
// src/components/map/RouteMap.jsx
import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import Map, { Marker, Source, Layer } from 'react-map-gl';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import useOfflineMapStyle from '../../hooks/useOfflineMapStyle';
import usePublicFloorMap from '../../hooks/usePublicFloorMap';
import useNavigationCoverage from '../../hooks/useNavigationCoverage';
import advancedDeadReckoningService from '../../services/AdvancedDeadReckoningService';
import RngRouteTurnLayer from './RngRouteTurnLayer';
import ArrowMarker from './ArrowMarker';
import LandmarkPhotoMarkers, { getLandmarkId } from './LandmarkPhotoMarkers';
import { fetchLandmarkPlaces } from '../../services/landmarkService';
import { initHaramVectorLayers } from '../../utils/initVectorLayers';
import appConfig from '../../config/appConfig';
import { useLangStore } from '../../store/langStore';
import { createHaramVectorTileConfig } from '../../config/vectorTiles';
import voyagerBaseMapStyle from '../../services/osmMapStyle';
import { MBTILES_SATELLITE_STYLE } from '../../services/mbtilesMapStyle';
import { getLineDistanceMeters, haversineMeters, sliceLineByDistance, sliceLineByFraction } from '../../utils/routeSegments';
import { projectPointOnRoute } from '../../utils/rngNavigation';
import { walkingReturnLine } from '../../utils/walkingDisplay';

import { forwardRef, useImperativeHandle } from 'react';

const RNG_GUIDANCE_ZOOM = 20;
const RNG_MARKER_TOP_PADDING_RATIO = 0.44;
const RNG_MARKER_BOTTOM_CLEARANCE = 54;
const TERRAIN_PROBE_URL = appConfig.terrainProbeUrl;
const LANDMARK_CALLOUT_RADIUS_M = 45;
const LANDMARK_LOOKAHEAD_M = 36;
const LANDMARK_ROUTE_MARGIN_M = 16;
const LANDMARK_TURN_MARGIN_M = 15;
const HIDDEN_VECTOR_LAYER_IDS = new Set([
  'areas-outline',
  'areas-fill',
  'areas-label',
  'doorsAccessPoint',
  'doors'
]);

const GUIDANCE_ROUTE_COLOR = '#7436CC';

function guidancePadding(height, lowerMarker) {
  const top = lowerMarker
    ? Math.round(Math.max(0, Math.min(height * RNG_MARKER_TOP_PADDING_RATIO, height - 2 * RNG_MARKER_BOTTOM_CLEARANCE)))
    : 0;
  return { top, bottom: 0, left: 0, right: 0 };
}

// Map rendering can starve animation frames while GPS updates still arrive.
// Complete by wall time and sample an interrupted move at its actual elapsed time.
function animateWalking(duration, update) {
  const start = performance.now();
  let frame, timer, finished = false;
  let lastPaint = -Infinity;
  const tick = () => {
    if (finished) return;
    const now = performance.now();
    const t = Math.min(1, (now - start) / duration);
    // Bound React/map work on high-refresh screens. Never skip the endpoint.
    if (t < 1 && now - lastPaint < 30) {
      frame = requestAnimationFrame(tick);
      return;
    }
    lastPaint = now;
    finished = t === 1;
    update(t);
    if (finished) clearTimeout(timer);
    else frame = requestAnimationFrame(tick);
  };
  timer = setTimeout(() => {
    cancelAnimationFrame(frame);
    finished = true;
    update(1);
  }, duration);
  tick();
  return () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    if (!finished) update(Math.min(1, (performance.now() - start) / duration), true);
  };
}

// Only the map consumes these frames. On-line movement still follows the
// actual polyline, including bends, through useWalkingFraction below.
function useLateralMotion(enabled, route, floor, segment, matched, [lng, lat]) {
  const previous = useRef(null);
  const [frame, setFrame] = useState(null);
  useLayoutEffect(() => {
    const last = previous.current;
    if (!enabled && !last) return;
    const point = [lng, lat];
    const current = { route, floor, segment, matched, point, moving: false };
    previous.current = enabled ? current : null;
    if (!enabled || !last || last.route !== route || last.floor !== floor || last.segment !== segment
      || (last.matched && matched && !last.moving)
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setFrame(null);
      return;
    }
    const from = last.point;
    const meters = haversineMeters(from, point);
    if (meters < .02) {
      setFrame(null);
      return;
    }
    const duration = Math.min(last.moving ? 500 : 1200, 300 + 120 * meters);
    return animateWalking(duration, (t, interrupted) => {
      const k = t * (2 - t);
      current.point = [from[0] + (lng - from[0]) * k, from[1] + (lat - from[1]) * k];
      current.moving = t < 1;
      if (!interrupted) setFrame(current.moving ? current.point : null);
    });
  }, [enabled, route, floor, segment, matched, lng, lat]);
  return enabled ? frame : null;
}

// The marker and purple line use the same fractional distance, including
// intermediate frames on bends. A new route, transfer, pause or raw fix cancels it.
function useWalkingFraction(enabled, route, floor, segment, target) {
  const previous = useRef(null);
  const [motion, setMotion] = useState(null);
  useLayoutEffect(() => {
    const last = previous.current;
    // While detached, raw steps continue changing the route fraction. Clear
    // the on-line animation once, without scheduling updates on every step.
    if (!enabled && !last) return;
    const current = { route, floor, segment, fraction: target };
    previous.current = enabled ? current : null;
    if (!enabled || !last || last.route !== route || last.floor !== floor || last.segment !== segment
      || last.fraction === target || !Number.isFinite(target) || !Number.isFinite(last.fraction)
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setMotion(null);
      return;
    }
    return animateWalking(300, (t, interrupted) => {
      current.fraction = last.fraction + (target - last.fraction) * t;
      if (!interrupted) setMotion(t < 1 ? { route, floor, segment, fraction: current.fraction } : null);
    });
  }, [enabled, route, floor, segment, target]);
  return enabled && motion?.route === route && motion?.floor === floor && motion?.segment === segment
    ? motion.fraction : target;
}

const RouteMap = forwardRef(({
  userLocation,
  userHeading,
  markerHeading,
  origin,
  destination,
  gpsFix,
  routeSteps,
  currentStep,
  isInfoModalOpen,
  isMapModalOpen,
  is3DView,
  navigationZoom = RNG_GUIDANCE_ZOOM,
  onNavigationZoom,
  onMapBearingChange,
  routeGeo,
  alternativeRoutes = [],
  onSelectAlternativeRoute,
  showAlternativeRoutes = false,
  navigationControlled = false,
  autoIndoorMap = false,
  lowerNavigationMarker = false,
  selectingPosition = false,
  startPoint = null,
  recalculating = false,
  departurePoint = null,
  showReturnLine = false,
  navigationArrived = false,
  liveWalking = false,
  smoothNavigationPosition = false,
  arrivalLabel,
  isOverviewMode = false,
  onSelectLandmark,
  guideTurn,
  guideTurns,
  progressRouteM = null,
  showSelectedStepPath = false,
  routeFloor = 0
}, ref) => {
  const mapRef = useRef(null);
  const lastHeading = useRef(null);
  const language = useLangStore((state) => state.language);
  const isValidUserLocation = Array.isArray(userLocation)
    && userLocation.length === 2
    && Number.isFinite(userLocation[0])
    && Number.isFinite(userLocation[1]);
  const markerLat = isValidUserLocation ? userLocation[0] : null;
  const markerLng = isValidUserLocation ? userLocation[1] : null;
  const isRtl = ["fa", "ar", "ur"].includes(language);
  const baseMapStyle = voyagerBaseMapStyle;
  const { handleMapError, styleKey } = useOfflineMapStyle(baseMapStyle);
  const regularMapKey = `mbtiles-satellite-${styleKey}-${isRtl ? 'rtl' : 'en'}`;
  const indoors = useNavigationCoverage(autoIndoorMap, routeFloor, language, markerLng, markerLat);
  const { mapStyle, mapRenderKey, isEngineeringMap, onMapError } = usePublicFloorMap(
    routeFloor, language, MBTILES_SATELLITE_STYLE, regularMapKey, handleMapError, indoors ? 'base' : 'satellite'
  );

  const center = isValidUserLocation
    ? userLocation
    : [36.297, 59.606];

  const getStepCoordinate = (step) => {
    if (!step?.coordinates) return null;

    if (Array.isArray(step.coordinates[0])) {
      const point = step.coordinates[Math.max(step.coordinates.length - 1, 0)];
      if (Array.isArray(point) && point.length >= 2) {
        return point;
      }
      return null;
    }

    if (Array.isArray(step.coordinates) && step.coordinates.length >= 2) {
      return [step.coordinates[1], step.coordinates[0]];
    }

    return null;
  };

  const getStepLandmark = (step) => {
    const landmarkCandidate =
      step?.landmark
      || step?.landmarkName
      || step?.landmark_name
      || step?.poi
      || step?.poiName
      || step?.poi_name
      || step?.referenceLandmark
      || step?.reference_landmark
      || null;

    if (!landmarkCandidate) return null;
    if (typeof landmarkCandidate === 'string') {
      const trimmed = landmarkCandidate.trim();
      return trimmed || null;
    }

    if (typeof landmarkCandidate === 'object') {
      const name =
        landmarkCandidate.name
        || landmarkCandidate.title
        || landmarkCandidate.label
        || null;
      if (typeof name === 'string') {
        const trimmed = name.trim();
        return trimmed || null;
      }
    }

    return null;
  };

  const [drPosition, setDrPosition] = useState(null);
  const [isDrActive, setIsDrActive] = useState(advancedDeadReckoningService.isActive);
  const useDrPosition = isDrActive && !navigationControlled;
  const [heading, setHeading] = useState(userHeading ?? 0);
  const [mapReady, setMapReady] = useState(0);
  const [mapHeight, setMapHeight] = useState(0);
  const [pinching, setPinching] = useState(false);
  const followZoom = Boolean(onNavigationZoom);
  const [terrainAvailable, setTerrainAvailable] = useState(false);
  const [landmarkData, setLandmarkData] = useState(null);
  const [bearing, setBearing] = useState(0);
  const arrowAngle = Number.isFinite(markerHeading) ? (markerHeading - bearing + 360) % 360 : null;
  const fraction = useWalkingFraction(smoothNavigationPosition, routeGeo, routeFloor,
    routeSteps?.[currentStep]?.segmentId, progressRouteM);
  const remainingRouteGeo = React.useMemo(() => {
    if (!routeGeo || !routeSteps?.length) return routeGeo;
    const active = routeSteps[currentStep];
    if (isMultifloor(routeGeo)) {
      const remaining = routeOnFloor(routeGeo, routeFloor, s => s.id >= (active?.segmentId ?? 0));
      const current = remaining.features.find(f => f.properties.segmentId === active?.segmentId);
      if (current && active.type !== 'stepChangeFloor') {
        const split = Number.isFinite(fraction) ? fraction : active.fromM || 0;
        const after = sliceLineByFraction(current.geometry.coordinates, split, 1);
        if (after.length >= 2) current.geometry = { type: 'LineString', coordinates: after };
        else remaining.features = remaining.features.filter(f => f !== current);
      }
      return remaining;
    }
    const coords = getRouteCoordinates(routeGeo);
    if (!coords.length) return routeGeo;
    const measured = Number.isFinite(active?.fromM) && Number.isFinite(active?.toM);
    const split = showSelectedStepPath && measured ? active.fromM
      : Number.isFinite(fraction) ? fraction : measured ? active.fromM : null;
    const coordinates = split === null ? coords.slice(Math.max(0, Math.min(currentStep, coords.length - 1)))
      : sliceLineByFraction(coords, split, 1);
    return coordinates.length >= 2 ? { type: 'Feature', geometry: { type: 'LineString', coordinates } } : null;
  }, [routeGeo, routeSteps, currentStep, fraction, routeFloor, showSelectedStepPath]);

  const showPhotoLandmarks = (is3DView || followZoom) && !isOverviewMode && Boolean(onSelectLandmark);
  const photoLandmarks = showPhotoLandmarks && landmarkData?.language === language
    ? landmarkData.places : [];
  const activeStep = routeSteps?.[currentStep];
  const activeLandmark = getStepLandmark(activeStep);
  const activeRemainingLine = isMultifloor(routeGeo)
    ? remainingRouteGeo?.features?.find(feature => feature.properties.segmentId === activeStep?.segmentId)?.geometry?.coordinates
    : remainingRouteGeo?.geometry?.coordinates;
  const targetPoint = smoothNavigationPosition && activeRemainingLine?.length ? activeRemainingLine[0] : [markerLng, markerLat];
  const lateralFrame = useLateralMotion(liveWalking && isValidUserLocation && !selectingPosition
    && !isOverviewMode && activeStep?.type !== 'stepChangeFloor', routeGeo, routeFloor,
    activeStep?.segmentId, Boolean(smoothNavigationPosition), targetPoint);
  const markerPoint = lateralFrame ?? targetPoint;
  const [cameraLng, cameraLat] = lateralFrame ?? [markerLng, markerLat];
  const returnLine = React.useMemo(() => showReturnLine && !isOverviewMode && !selectingPosition
    ? walkingReturnLine([markerLng, markerLat], activeRemainingLine, alternativeRoutes, routeFloor) : null,
    [showReturnLine, isOverviewMode, selectingPosition, markerLng, markerLat, activeRemainingLine, alternativeRoutes, routeFloor]);
  const nearbyLine = React.useMemo(() => sliceLineByDistance(activeRemainingLine, 0, LANDMARK_LOOKAHEAD_M),
    [activeRemainingLine]);
  const scoreLandmark = useCallback(({ coords, title }) => {
    if (markerLat === null) return Infinity;
    const point = [coords.lng, coords.lat];
    const distance = haversineMeters([markerLng, markerLat], point);
    if (distance > LANDMARK_CALLOUT_RADIUS_M) return Infinity;
    const projection = projectPointOnRoute(point, nearbyLine);
    if (!projection || projection.lateralDistanceM > LANDMARK_ROUTE_MARGIN_M) return Infinity;
    if (title === activeLandmark) return distance - LANDMARK_CALLOUT_RADIUS_M;
    const distanceToTurn = guideTurn ? haversineMeters(guideTurn.at, point) : Infinity;
    if (distanceToTurn <= LANDMARK_TURN_MARGIN_M) return distanceToTurn;
    return LANDMARK_CALLOUT_RADIUS_M + distance + 2 * projection.lateralDistanceM;
  }, [markerLng, markerLat, nearbyLine, activeLandmark, guideTurn]);
  const routeMarkerStyle = photoLandmarks.length ? { zIndex: photoLandmarks.length + 1 } : { zIndex: '' };

  useEffect(() => {
    if (!showPhotoLandmarks) return;
    const controller = new AbortController();
    fetchLandmarkPlaces({ language, signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      const places = Array.isArray(data.places.landmarkPlaces) ? data.places.landmarkPlaces : [];
      setLandmarkData({ language, places: places.filter(place => getLandmarkId(place)) });
    }).catch(() => {
      if (!controller.signal.aborted) setLandmarkData(null);
    });
    return () => controller.abort();
  }, [showPhotoLandmarks, language]);

  const handleMapRef = useCallback((map) => {
    mapRef.current = map;
    if (map) setMapReady(value => value + 1);
  }, []);

  const vectorTileConfig = React.useMemo(() => {
    return createHaramVectorTileConfig(language).filter(
      (layerCfg) => !HIDDEN_VECTOR_LAYER_IDS.has(layerCfg.id)
    );
  }, [language]);

  const updateMapBearing = useCallback(value => {
    setBearing(value);
    onMapBearingChange?.(value);
  }, [onMapBearingChange]);

  const handleMapLoad = useCallback((event) => {
    const map = event.target;
    if (map !== mapRef.current?.getMap()) return;
    updateMapBearing(map.getBearing());
    if (!isEngineeringMap) initHaramVectorLayers(map, vectorTileConfig);
    setMapReady(value => value + 1);
  }, [isEngineeringMap, vectorTileConfig, updateMapBearing]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    const verifyTerrainAvailability = async () => {
      try {
        const response = await fetch(TERRAIN_PROBE_URL, { signal: controller.signal });
        if (cancelled) return;

        if (response.ok) {
          const contentType = response.headers.get('content-type') || '';
          if (contentType.includes('image/png') || contentType.includes('image/jpeg')) {
            setTerrainAvailable(true);
          } else {
            console.warn('Unexpected terrain tile content type. Disabling terrain.', contentType);
            setTerrainAvailable(false);
          }
        } else {
          console.warn('Terrain tile request failed with status', response.status);
          setTerrainAvailable(false);
        }
      } catch (error) {
        if (!cancelled) {
          console.warn('Failed to verify terrain tiles. Disabling terrain.', error);
          setTerrainAvailable(false);
        }
      }
    };

    verifyTerrainAvailability();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const altLayerIds = !isDrActive
    ? alternativeRoutes.flatMap((_, idx) => [
      `alt-route-line-${idx}`,
      `alt-route-border-${idx}`
    ])
    : [];

  useEffect(() => {
    const remove = advancedDeadReckoningService.addListener(data => {
      if (navigationControlled && data.type === 'orientationChanged') return;
      setIsDrActive(data.isActive);
      if (!navigationControlled && data.geoPosition) setDrPosition(data.geoPosition);
      if (!navigationControlled && data.heading !== undefined && data.heading !== null) {
        setHeading(data.heading);
      }
    }, { includePath: false });
    return remove;
  }, [navigationControlled, routeFloor]);

  useEffect(() => {
    if (!navigationControlled && !useDrPosition && Number.isFinite(userHeading)) {
      setHeading(userHeading);
      lastHeading.current = userHeading;
      if (mapRef.current) {
        mapRef.current.setBearing(userHeading);
      }
    }
  }, [navigationControlled, useDrPosition, userHeading]);

  // Handle map resize when modal opens/closes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const timeout = setTimeout(() => {
      // The basemap key can replace the map while this callback is pending.
      if (mapRef.current !== map) return;
      map.resize();
      if (!navigationControlled && isValidUserLocation) {
        map.flyTo({
          center: [userLocation[1], userLocation[0]],
          zoom: is3DView ? 17 : 18,
          pitch: is3DView ? 60 : 0
        });
      }
    }, 400);
    return () => clearTimeout(timeout);
  }, [isMapModalOpen, userLocation, is3DView, navigationControlled, mapRenderKey, mapReady]);

  // Toggle 3D view effect
  useEffect(() => {
    if (!navigationControlled && mapRef.current) {
      mapRef.current.setPitch(is3DView ? 60 : 0);
      mapRef.current.easeTo({ zoom: is3DView ? 17 : 18 });
    }
  }, [is3DView, navigationControlled]);

  // Restore pitch when the WebGL context resets
  const savedPitchRef = useRef(0);
  useEffect(() => {
    if (mapRef.current) {
      savedPitchRef.current = mapRef.current.getPitch();
    }
  }, [is3DView]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const canvas = map.getCanvas();

    const handleContextLost = e => {
      e.preventDefault();
      savedPitchRef.current = map.getPitch();
    };
    const handleContextRestored = () => {
      map.setPitch(savedPitchRef.current);
    };

    canvas.addEventListener('webglcontextlost', handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', handleContextRestored, false);
    return () => {
      canvas.removeEventListener('webglcontextlost', handleContextLost, false);
      canvas.removeEventListener('webglcontextrestored', handleContextRestored, false);
    };
  }, [mapRenderKey]);

  // Rotate map based on user heading with smoothing to avoid sudden jumps
  useEffect(() => {
    if (navigationControlled || !mapRef.current) return;

    if (lastHeading.current === null) {
      lastHeading.current = heading;
      mapRef.current.setBearing(heading);
      return;
    }

    let diff = heading - lastHeading.current;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;

    lastHeading.current = (lastHeading.current + diff * 0.2 + 360) % 360;
    mapRef.current.easeTo({ bearing: lastHeading.current, duration: 200 });
  }, [heading, navigationControlled]);

  // Keep map centered on the user's location
  useEffect(() => {
    if (navigationControlled || !mapRef.current) return;
    if (useDrPosition && drPosition) {
      mapRef.current.setCenter([drPosition.lng, drPosition.lat]);
    } else if (!useDrPosition && isValidUserLocation) {
      mapRef.current.setCenter([userLocation[1], userLocation[0]]);
    }
  }, [drPosition, userLocation, useDrPosition, isValidUserLocation, navigationControlled]);

  // Zoom to current segment when step changes
  useEffect(() => {
    if (navigationControlled || !mapRef.current || !routeGeo) return;

    const activeSegment = routeSteps?.[currentStep];
    const segmentCoords = activeSegment?.coordinates?.length >= 2
      ? activeSegment.coordinates
      : getRouteCoordinates(routeGeo).slice(currentStep, currentStep + 2);

    if (!segmentCoords || segmentCoords.length < 2) return;

    const bounds = new maplibregl.LngLatBounds(
      [segmentCoords[0][0], segmentCoords[0][1]],
      [segmentCoords[0][0], segmentCoords[0][1]]
    );
    segmentCoords.forEach(([lng, lat]) => bounds.extend([lng, lat]));
    const dist = getLineDistanceMeters(segmentCoords);
    const options = { padding: 80, duration: 700 };
    if (dist < 50) options.maxZoom = 17;
    mapRef.current.fitBounds(bounds, options);
  }, [currentStep, routeGeo, routeSteps, navigationControlled]);

  // Fit map to the full route when a new route is loaded
  useEffect(() => {
    if (!navigationControlled && mapRef.current && routeGeo) {
      const coords = routeCoordinatesOnFloor(routeGeo, routeFloor, routeFloor);
      if (coords.length > 0) {
        const bounds = new maplibregl.LngLatBounds(
          [coords[0][0], coords[0][1]],
          [coords[0][0], coords[0][1]]
        );
        coords.forEach(([lng, lat]) => bounds.extend([lng, lat]));
        mapRef.current.fitBounds(bounds, { padding: 80, duration: 700 });
      }
    }
  }, [routeGeo, routeFloor, navigationControlled]);

  useEffect(() => {
    const map = mapRef.current;
    if (!navigationControlled || !map) return;
    const container = map.getContainer();
    // The guide photo and panels resize the map without resizing the window.
    const observer = new ResizeObserver(() => {
      if (mapRef.current !== map) return;
      map.resize();
      setMapHeight(container.clientHeight);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [navigationControlled, mapReady, mapRenderKey]);

  // A pinch changes scale only. Restore normal gestures outside guidance.
  useEffect(() => {
    const gestures = mapRef.current?.getMap().touchZoomRotate;
    if (!followZoom || !gestures) return;
    gestures.disableRotation();
    return () => {
      gestures.enableRotation();
      setPinching(false);
    };
  }, [followZoom, mapReady, mapRenderKey]);

  const handleTouchChange = event => {
    const active = event.originalEvent.touches.length >= 2;
    if (pinching && !active) onNavigationZoom(event.target.getZoom());
    setPinching(active);
  };

  // Only an explicit manual correction releases the live camera. The fixed
  // pin and getCenter() use the same zero-padding, unpitched view.
  useEffect(() => {
    const map = mapRef.current;
    if (!selectingPosition || !map) return;
    map.stop();
    map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, pitch: 0, bearing: 0, zoom: 19 });
  }, [selectingPosition, mapReady, mapRenderKey]);

  // The selected navigation frame is the sole camera authority in RNG.
  // Stop any older transition before applying its position and bearing together.
  useEffect(() => {
    const map = mapRef.current;
    if (startPoint && map) {
      map.stop();
      map.resize();
      map.jumpTo({ center: [startPoint[1], startPoint[0]], bearing: 0, pitch: 0, zoom: 18.5,
        padding: { top: 0, bottom: 0, left: 0, right: 0 } });
      return;
    }
    if (!navigationControlled || selectingPosition || isOverviewMode || pinching || !map || !isValidUserLocation) return;
    const height = mapHeight || map.getContainer().clientHeight;
    // Keep the user's geographic position as the camera center and move its
    // screen position down through padding, with clearance on short maps.
    map.stop();
    map.easeTo({
      center: [cameraLng, cameraLat],
      padding: guidancePadding(height, lowerNavigationMarker && !isInfoModalOpen),
      ...(Number.isFinite(userHeading) ? { bearing: userHeading } : {}),
      zoom: navigationZoom,
      pitch: is3DView ? 60 : 0,
      duration: lateralFrame ? 0 : 300
    });
  }, [startPoint, navigationControlled, selectingPosition, lowerNavigationMarker, isOverviewMode, isInfoModalOpen, mapReady, mapRenderKey,
    mapHeight, currentStep, cameraLat, cameraLng, lateralFrame, userHeading, is3DView, isValidUserLocation, navigationZoom, pinching]);

  // MapLibre can finish the two sources in either order after a basemap switch.
  // Restore the stack only when needed: moving layers also emits styledata.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const order = ['traveled-route-line', 'remaining-route-line', 'remaining-route-border',
      'remaining-route-turn-outline', 'remaining-route-turn-head-outline', 'remaining-route-turn-arrow',
      'remaining-route-turn-head'];
    const restoreOrder = () => {
      if (!map.getLayer('remaining-route-border')) return;
      const layers = map.getStyle().layers;
      const active = order.filter(id => map.getLayer(id));
      const start = layers.length - active.length;
      if (active.every((id, i) => layers[start + i]?.id === id)) return;
      for (const id of active) map.moveLayer(id);
    };
    restoreOrder();
    map.on('styledata', restoreOrder);
    return () => { map.off('styledata', restoreOrder); };
  }, [mapReady, mapRenderKey, routeGeo, alternativeRoutes, showAlternativeRoutes]);

  // Expose a method to parent components for fitting bounds
  const fitRouteBounds = () => {
    if (mapRef.current && routeGeo) {
      const coords = routeCoordinatesOnFloor(routeGeo, routeFloor, routeFloor);
      if (coords.length > 0) {
        const bounds = new maplibregl.LngLatBounds(
          [coords[0][0], coords[0][1]],
          [coords[0][0], coords[0][1]]
        );
        coords.forEach(([lng, lat]) => bounds.extend([lng, lat]));
        const map = mapRef.current;
        if (navigationControlled && map.getPadding().top > 0) {
          map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 } });
        }
        map.fitBounds(bounds, { padding: 80, duration: 700, maxZoom: 16 });
      }
    }
  };

  useImperativeHandle(ref, () => ({
    fitRouteBounds,
    getMap: () => mapRef.current
  }));

  const DestinationPin = () => (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="34"
      height="34"
      viewBox="0 0 24 24"
      fill="#ff0000"
      stroke="white"
      strokeWidth="1"
    >
      <path stroke="none" d="M0 0h24v24H0z" fill="none" />
      <path d="M18.364 4.636a9 9 0 0 1 .203 12.519l-.203 .21l-4.243 4.242a3 3 0 0 1 -4.097 .135l-.144 -.135l-4.244 -4.243a9 9 0 0 1 12.728 -12.728zm-6.364 3.364a3 3 0 1 0 0 6a3 3 0 0 0 0 -6z" />
    </svg>
  );

  return (
    <Map
      key={mapRenderKey}
      ref={handleMapRef}
      mapLib={maplibregl}
      mapStyle={mapStyle}
      style={{ isolation: 'isolate' }}
      styleDiffing={false}
      interactiveLayerIds={altLayerIds}
      onLoad={handleMapLoad}
      onMove={event => {
        if (event.target === mapRef.current?.getMap()) updateMapBearing(event.target.getBearing());
      }}
      touchZoomRotate={followZoom ? { around: 'center' } : true}
      touchPitch={!followZoom}
      dragPan={!pinching}
      onTouchStart={followZoom ? handleTouchChange : undefined}
      onTouchEnd={followZoom ? handleTouchChange : undefined}
      onTouchCancel={followZoom ? handleTouchChange : undefined}
      onZoomEnd={event => {
        if (event.originalEvent) onNavigationZoom?.(event.target.getZoom());
      }}
      onClick={(e) => {
        if (selectingPosition) {
          mapRef.current?.jumpTo({ center: e.lngLat });
          return;
        }
        const feature = e.features && e.features[0];
        if (
          feature &&
          feature.layer &&
          (feature.layer.id.startsWith('alt-route-line-') ||
            feature.layer.id.startsWith('alt-route-border-'))
        ) {
          const idx = parseInt(
            feature.layer.id.replace(/alt-route-(?:line|border)-/, '')
          );
          if (!Number.isNaN(idx) && alternativeRoutes[idx] && onSelectAlternativeRoute) {
            onSelectAlternativeRoute(alternativeRoutes[idx]);
          }
        }
      }}
      initialViewState={{
        longitude: center[1],
        latitude: center[0],
        zoom: navigationControlled ? navigationZoom : is3DView ? 17 : 18,
        pitch: 0,
        // A basemap change remounts MapLibre. Start in the live camera pose.
        ...(autoIndoorMap && !isOverviewMode && !selectingPosition && isValidUserLocation && {
          longitude: cameraLng, latitude: cameraLat,
          pitch: is3DView ? 60 : 0,
          bearing: Number.isFinite(userHeading) ? userHeading : bearing,
          padding: guidancePadding(mapHeight, lowerNavigationMarker && !isInfoModalOpen)
        })
      }}
      attributionControl={false}
      terrain={!isEngineeringMap && is3DView && terrainAvailable ? { source: 'terrain', exaggeration: 1.5 } : undefined}
      onError={onMapError}
    >
      {!startPoint && !selectingPosition && photoLandmarks.length > 0 && (
        <LandmarkPhotoMarkers
          places={photoLandmarks}
          floor={routeFloor}
          isRtl={isRtl}
          isPitched={is3DView}
          bearing={bearing}
          scoreCallout={navigationArrived ? undefined : scoreLandmark}
          navigationStyle={navigationControlled}
          turnCoordinate={guideTurn?.at}
          onSelect={onSelectLandmark}
        />
      )}

      <GpsAccuracyCircle id="gps-origin-accuracy" point={origin} floor={routeFloor} />
      <GpsAccuracyCircle id="gps-destination-accuracy" point={destination} floor={routeFloor} />
      <GpsAccuracyCircle id="gps-live-accuracy" point={gpsFix} floor={routeFloor} />
      {/* User location marker */}
      {(returnLine || (departurePoint && recalculating && isValidUserLocation)) && (
        <Source id="rng-departure-gap" type="geojson" data={{
          type: 'Feature', properties: {},
          geometry: { type: 'LineString', coordinates: returnLine || [[departurePoint.lng, departurePoint.lat], [markerLng, markerLat]] }
        }}>
          <Layer type="line" id="rng-departure-dots" layout={{ 'line-cap': 'round' }}
            paint={{ 'line-color': '#8073e3', 'line-width': 5, 'line-dasharray': [0.1, 2] }} />
        </Source>
      )}
      {!startPoint && !selectingPosition && !useDrPosition && isValidUserLocation && (
        <Marker longitude={markerPoint[0]} latitude={markerPoint[1]} anchor="center" style={routeMarkerStyle}>
          <ArrowMarker arrived={navigationArrived} label={arrivalLabel} angle={arrowAngle} />
        </Marker>
      )}

      {useDrPosition && drPosition && Number.isFinite(drPosition.lng) && Number.isFinite(drPosition.lat) && (
        <Marker longitude={drPosition.lng} latitude={drPosition.lat} anchor="center" style={routeMarkerStyle}>
          <ArrowMarker arrived={navigationArrived} label={arrivalLabel} />
        </Marker>
      )}

      {/* Destination marker */}
      {routeSteps && routeSteps.length > 0 && (() => {
        const destinationStep = routeSteps.at(-1);
        const destinationFloor = normalizeFloor(destinationStep.floor);
        if (destinationFloor !== null && destinationFloor !== normalizeFloor(routeFloor)) return null;
        const destinationCoordinate = getStepCoordinate(destinationStep);
        if (!destinationCoordinate) return null;

        return (
          <Marker
            longitude={destinationCoordinate[0]}
            latitude={destinationCoordinate[1]}
            anchor="bottom"
            style={routeMarkerStyle}
          >
            <DestinationPin />
          </Marker>
        );
      })()}

      {is3DView && routeSteps && routeSteps.filter(s => !isMultifloor(routeGeo) || normalizeFloor(s.floor) === normalizeFloor(routeFloor)).map((step) => {
        const landmarkLabel = getStepLandmark(step);
        if (!landmarkLabel) return null;
        const coord = getStepCoordinate(step);
        if (!coord) return null;

        return (
          <Marker
            key={`landmark-bubble-${step.id}-${landmarkLabel}`}
            longitude={coord[0]}
            latitude={coord[1]}
            anchor="bottom"
          >
            <div className="rng-landmark-bubble-3d" title={landmarkLabel}>
              <div className="rng-landmark-bubble-core" />
              <div className="rng-landmark-bubble-label">{landmarkLabel}</div>
            </div>
          </Marker>
        );
      })}

      {!isDrActive && showAlternativeRoutes &&
        alternativeRoutes.map((alt, idx) => (
          <Source key={idx} id={`alt-route-${idx}`} type="geojson" data={routeOnMapFloor(alt.geo, routeFloor, routeFloor)}>
            <Layer
              id={`alt-route-border-${idx}`}
              type="line"
              paint={{
                'line-color': '#d5dada',
                'line-width': 8
              }}
              layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            />
            <Layer
              id={`alt-route-line-${idx}`}
              type="line"
              paint={{
                'line-color': 'grey',
                'line-width': 8,
                'line-dasharray': [0, 2]
              }}
              layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            />
          </Source>
        ))}

      {/* Remaining route with a white casing for contrast on the basemap. */}
      {remainingRouteGeo && (remainingRouteGeo.features?.length > 0 || remainingRouteGeo.geometry?.coordinates?.length >= 2) && (
        <Source id="remaining-route" type="geojson" data={remainingRouteGeo}>
          <Layer
            id="remaining-route-line"
            type="line"
            paint={{
              'line-color': 'white',
              'line-width': navigationControlled ? 14 : 8
            }}
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          />
          <Layer
            id="remaining-route-border"
            type="line"
            paint={{
              'line-color': recalculating ? '#bcb1e9' : navigationControlled ? GUIDANCE_ROUTE_COLOR : '#0F71EF',
              ...(recalculating && { 'line-dasharray': [1.1, 1.4] }),
              'line-width': navigationControlled ? 12 : 8,
              ...(!navigationControlled && { 'line-dasharray': [0, 2] })
            }}
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
          />
        </Source>
      )}

      {remainingRouteGeo && navigationControlled && !isOverviewMode && !navigationArrived && !recalculating && !selectingPosition && (
        <RngRouteTurnLayer turns={guideTurns} />
      )}
    </Map>
  );
});
export default RouteMap;
