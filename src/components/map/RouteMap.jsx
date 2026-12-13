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

const RouteMap = forwardRef(({ 
  userLocation,
  userHeading,
  origin,
  destination,
  gpsFix,
  routeSteps,
  currentStep,
  isInfoModalOpen,
  isMapModalOpen,
  is3DView,
  routeGeo,
  alternativeRoutes = [],
  onSelectAlternativeRoute,
  showAlternativeRoutes = false,
  navigationControlled = false,
  lowerNavigationMarker = false,
  selectingPosition = false,
  startPoint = null,
  recalculating = false,
  departurePoint = null,
  navigationArrived = false,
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
  const liveMarker = useRef(null);
  const displayedMarker = useRef(null);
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
  // Keep regular navigation floors satellite; the hook still handles basement maps.
  const { mapStyle, mapRenderKey, isEngineeringMap, onMapError } = usePublicFloorMap(
    routeFloor, language, MBTILES_SATELLITE_STYLE, regularMapKey, handleMapError, 'satellite'
  );

  useLayoutEffect(() => {
    const marker = liveMarker.current;
    const previous = displayedMarker.current;
    displayedMarker.current = { marker, lat: markerLat, lng: markerLng, floor: routeFloor };
    if (!marker || !smoothNavigationPosition || !previous || previous.marker !== marker
      || previous.floor !== routeFloor || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (previous.lat === markerLat && previous.lng === markerLng) return;
    const start = performance.now();
    let frame;
    const advance = (now) => {
      const progress = Math.min(1, (now - start) / 300);
      const lat = previous.lat + (markerLat - previous.lat) * progress;
      const lng = previous.lng + (markerLng - previous.lng) * progress;
      marker.setLngLat([lng, lat]);
      displayedMarker.current = { marker, lat, lng, floor: routeFloor };
      if (progress < 1) frame = requestAnimationFrame(advance);
    };
    advance(start);
    return () => cancelAnimationFrame(frame);
  }, [markerLat, markerLng, routeFloor, mapRenderKey, smoothNavigationPosition]);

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
  const [terrainAvailable, setTerrainAvailable] = useState(false);
  const [landmarkData, setLandmarkData] = useState(null);
  const [bearing, setBearing] = useState(0);
  const [, setTraveledRouteGeo] = useState(null);
  const [remainingRouteGeo, setRemainingRouteGeo] = useState(null);

  const showPhotoLandmarks = is3DView && !isOverviewMode && Boolean(onSelectLandmark);
  const photoLandmarks = showPhotoLandmarks && landmarkData?.language === language
    ? landmarkData.places : [];
  const activeStep = routeSteps?.[currentStep];
  const activeLandmark = getStepLandmark(activeStep);
  const activeRemainingLine = isMultifloor(routeGeo)
    ? remainingRouteGeo?.features?.find(feature => feature.properties.segmentId === activeStep?.segmentId)?.geometry?.coordinates
    : remainingRouteGeo?.geometry?.coordinates;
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

  const handleMapLoad = useCallback((event) => {
    if (!isEngineeringMap) initHaramVectorLayers(event?.target || event, vectorTileConfig);
    setMapReady(value => value + 1);
  }, [isEngineeringMap, vectorTileConfig]);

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
      setIsDrActive(data.isActive);
      if (data.geoPosition) setDrPosition(data.geoPosition);
      if (!navigationControlled && data.heading !== undefined && data.heading !== null) {
        setHeading(data.heading);
      }
    });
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

  // Split route into traveled and remaining parts based on currentStep
  useEffect(() => {
    if (!routeGeo || !routeSteps || routeSteps.length === 0) {
      setTraveledRouteGeo(null);
      setRemainingRouteGeo(routeGeo);
      return;
    }

    if (isMultifloor(routeGeo)) {
      const active = routeSteps[currentStep];
      const floor = routeFloor;
      const previous = routeOnFloor(routeGeo, floor, s => s.id < active?.segmentId);
      const remaining = routeOnFloor(routeGeo, floor, s => s.id >= (active?.segmentId ?? 0));
      if (active?.type !== 'stepChangeFloor') {
        const current = remaining.features.find(f => f.properties.segmentId === active?.segmentId);
        if (current) {
          const fraction = Number.isFinite(progressRouteM) ? progressRouteM : active?.fromM || 0;
          const before = sliceLineByFraction(current.geometry.coordinates, 0, fraction);
          const after = sliceLineByFraction(current.geometry.coordinates, fraction, 1);
          if (before.length >= 2) previous.features.push({ ...current, geometry: { type: 'LineString', coordinates: before } });
          if (after.length >= 2) current.geometry = { type: 'LineString', coordinates: after };
        }
      }
      setTraveledRouteGeo(previous); setRemainingRouteGeo(remaining);
      return;
    }
    const coords = getRouteCoordinates(routeGeo) || [];
    if (coords.length === 0) {
      setTraveledRouteGeo(null);
      setRemainingRouteGeo(routeGeo);
      return;
    }

    const activeSegment = routeSteps[currentStep];
    const hasRouteM = Number.isFinite(activeSegment?.fromM) && Number.isFinite(activeSegment?.toM);
    let traveledCoords;
    let remainingCoords;

    if (Number.isFinite(progressRouteM) || hasRouteM) {
      // Preview may place the marker at the instruction's end. Keep its approach
      // visible so a bend just before the instruction can still be drawn.
      const split = showSelectedStepPath && hasRouteM ? activeSegment.fromM
        : Number.isFinite(progressRouteM) ? progressRouteM : activeSegment.fromM;
      traveledCoords = sliceLineByFraction(coords, 0, split);
      remainingCoords = sliceLineByFraction(coords, split, 1);
    } else {
      // Fallback for legacy routes without routeM: keep the previous index-based split.
      let traveledIndex = currentStep + 1;

      traveledIndex = Math.max(1, Math.min(traveledIndex, coords.length));

      traveledCoords = coords.slice(0, traveledIndex);
      remainingCoords = coords.slice(traveledIndex - 1);
    }

    if (traveledCoords.length >= 2) {
      setTraveledRouteGeo({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: traveledCoords
        }
      });
    } else {
      setTraveledRouteGeo(null);
    }

    if (remainingCoords.length >= 2) {
      setRemainingRouteGeo({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: remainingCoords
        }
      });
    } else {
      setRemainingRouteGeo(null);
    }
  }, [routeGeo, routeSteps, currentStep, progressRouteM, routeFloor, showSelectedStepPath]);

  // Handle map resize when modal opens/closes
  useEffect(() => {
    if (mapRef.current) {
      const timeout = setTimeout(() => {
        mapRef.current.resize();
        if (!navigationControlled && isValidUserLocation) {
          mapRef.current.flyTo({
            center: [userLocation[1], userLocation[0]],
            zoom: is3DView ? 17 : 18,
            pitch: is3DView ? 60 : 0
          });
        }
      }, 400);

      return () => clearTimeout(timeout);
    }
  }, [isMapModalOpen, userLocation, is3DView, navigationControlled]);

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
  }, []);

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
      map.resize();
      setMapHeight(container.clientHeight);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [navigationControlled, mapReady, mapRenderKey]);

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
    if (!navigationControlled || selectingPosition || isOverviewMode || !map || !isValidUserLocation) return;
    const height = mapHeight || map.getContainer().clientHeight;
    // Keep the user's geographic position as the camera center and move its
    // screen position down through padding, with clearance on short maps.
    const top = lowerNavigationMarker && !isInfoModalOpen
      ? Math.round(Math.max(0, Math.min(height * RNG_MARKER_TOP_PADDING_RATIO, height - 2 * RNG_MARKER_BOTTOM_CLEARANCE)))
      : 0;
    map.stop();
    map.easeTo({
      center: [markerLng, markerLat],
      padding: { top, bottom: 0, left: 0, right: 0 },
      ...(Number.isFinite(userHeading) ? { bearing: userHeading } : {}),
      zoom: RNG_GUIDANCE_ZOOM,
      pitch: is3DView ? 60 : 0,
      duration: 300
    });
  }, [startPoint, navigationControlled, selectingPosition, lowerNavigationMarker, isOverviewMode, isInfoModalOpen, mapReady, mapRenderKey,
    mapHeight, currentStep, markerLat, markerLng, userHeading, is3DView, isValidUserLocation]);

  // Ensure the main route layers stay above alternative routes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    for (const id of ['traveled-route-line', 'remaining-route-line', 'remaining-route-border',
      'remaining-route-turn-outline', 'remaining-route-turn-head-outline', 'remaining-route-turn-arrow',
      'remaining-route-turn-head']) {
      if (map.getLayer(id)) map.moveLayer(id);
    }
  }, [routeGeo, alternativeRoutes, showAlternativeRoutes]);
  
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
      onMove={(event) => setBearing(event.viewState.bearing)}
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
        zoom: navigationControlled ? RNG_GUIDANCE_ZOOM : is3DView ? 17 : 18,
        pitch: 0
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
          isPitched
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
      {departurePoint && recalculating && isValidUserLocation && (
        <Source id="rng-departure-gap" type="geojson" data={{ type: 'Feature', properties: {},
          geometry: { type: 'LineString', coordinates: [[departurePoint.lng, departurePoint.lat], [markerLng, markerLat]] } }}>
          <Layer type="line" id="rng-departure-dots" layout={{ 'line-cap': 'round' }}
            paint={{ 'line-color': '#8073e3', 'line-width': 5, 'line-dasharray': [0.1, 2] }} />
        </Source>
      )}
      {!startPoint && !selectingPosition && !useDrPosition && isValidUserLocation && (
        <Marker ref={liveMarker} longitude={userLocation[1]} latitude={userLocation[0]} anchor="center" style={routeMarkerStyle}>
          <ArrowMarker arrived={navigationArrived} label={arrivalLabel} />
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
              'line-width': navigationControlled ? 10 : 8,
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
