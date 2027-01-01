import { userRequest } from '../api/userRequest.js';
import { getNavigationOptions } from './navigationPolicy.js';
import { validGeo } from '../utils/locationQuality.js';
import { getPointFloor, normalizeFloor } from '../utils/floors.js';
import { doorEndpoint, routeMode } from '../utils/doorRouteEndpoint.js';
import appConfig from '../config/appConfig.js';
import {
  beginRoutingRequest,
  endRoutingRequest
} from '../utils/routingRequestActivity.js';

const asCoordinate = value => typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
const buildCoordinatePayload = (point, fallbackFloor = null) => {
  if (!Array.isArray(point?.coordinates) || point.coordinates.length < 2) return null;
  const [lat, lon] = point.coordinates.map(asCoordinate);
  if (!validGeo({lat, lng: lon})) return null;
  const floor = getPointFloor(point, fallbackFloor);

  const door = doorEndpoint(point);
  return {
    ...(door ? { type: 'door', ...door } : { type: 'coordinate' }),
    lat,
    lon,
    ...(floor !== null ? { floor } : {}),
    ...(point?.name ? { name: String(point.name) } : {})
  };
};

const buildRequestBody = ({ origin, destination, mode, gender, lang, maxAlternatives, floor, allowNearbyDestination }) => {
  const normalizedFloor = normalizeFloor(floor);
  const originPayload = buildCoordinatePayload(origin, normalizedFloor);
  const destinationPayload = destination?.privateArea && !doorEndpoint(destination)
    ? { type: 'privateArea', id: destination.areaId,
      floor: getPointFloor(destination, normalizedFloor) ?? undefined, name: destination.name }
    : buildCoordinatePayload(destination, normalizedFloor);

  if (!originPayload || !destinationPayload) {
    throw new Error('Missing origin or destination coordinates');
  }
  if (originPayload.floor === undefined || destinationPayload.floor === undefined) {
    throw new Error('Choose the floor of each route endpoint');
  }
  const normalizedMode = routeMode(mode);

  return {
    mode: normalizedMode,
    gender: gender || 'both',
    lang: lang || 'fa',
    maxAlternatives: maxAlternatives ?? getNavigationOptions().max_alternatives,
    ...(allowNearbyDestination ? { allowNearbyDestination: true } : {}),
    ...(normalizedFloor !== null ? { floor: normalizedFloor } : {}),
    origin: originPayload,
    destination: destinationPayload
  };
};

const normalizeStepsPayload = (steps = []) => {
  if (Array.isArray(steps)) return steps;
  if (!steps || typeof steps !== 'object') return [];

  return Object.entries(steps)
    .map(([key, value]) => ({
      ...value,
      __payloadOrder: Number.isFinite(Number(key)) ? Number(key) : Number.MAX_SAFE_INTEGER
    }))
    .sort((a, b) => {
      const aOrder = Number.isFinite(Number(a?.stepOrder)) ? Number(a.stepOrder) : a.__payloadOrder;
      const bOrder = Number.isFinite(Number(b?.stepOrder)) ? Number(b.stepOrder) : b.__payloadOrder;
      return aOrder - bOrder;
    });
};

const normalizePersianDoorName = (title = '', toAreaName = '') => {
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';
  const trimmedArea = typeof toAreaName === 'string' ? toAreaName.trim() : '';

  if (!trimmedTitle) return '';
  if (!trimmedArea) return trimmedTitle;

  const splitPattern = new RegExp(`\\s+به\\s+${trimmedArea.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const exactAreaPrefix = trimmedArea.startsWith('صحن ') ? trimmedArea.replace(/^صحن\s+/, '') : trimmedArea;
  const genericSplit = trimmedTitle.split(/\s+به\s+/);

  if (splitPattern.test(trimmedTitle)) {
    return trimmedTitle.replace(splitPattern, '').trim();
  }

  if (genericSplit.length > 1) {
    return genericSplit.slice(0, -1).join(' به ').trim();
  }

  if (exactAreaPrefix && trimmedTitle.endsWith(exactAreaPrefix)) {
    return trimmedTitle.slice(0, -exactAreaPrefix.length).trim();
  }

  return trimmedTitle;
};

const mapSteps = (steps = []) => {
  const normalizedSteps = normalizeStepsPayload(steps);

  return normalizedSteps
    .filter(step => step?.coord?.lat != null && step?.coord?.lon != null)
    .map((step, idx, validSteps) => {
      const nextStep = validSteps[idx + 1];
      const start = [Number(step.coord.lat), Number(step.coord.lon)];
      const end = step.endCoord ? [Number(step.endCoord.lat), Number(step.endCoord.lon)] :
        nextStep?.coord?.lat != null && nextStep?.coord?.lon != null
          ? [Number(nextStep.coord.lat), Number(nextStep.coord.lon)]
          : start;

      let type = step.type;
      const isDoorStep = step.type === 'stepPassDoor';
      const doorName = isDoorStep ? normalizePersianDoorName(step.title, step.toAreaName) : '';
      const title = isDoorStep && step.toAreaName ? step.toAreaName : step.title;
      const name = isDoorStep ? (doorName || step.title || '') : (step.title || '');

      const isLegacyStartStep =
        idx === 0 &&
        step.type === 'stepPassConnection' &&
        typeof step.title === 'string' &&
        step.title.trim() === 'شروع حرکت';

      if (isLegacyStartStep) {
        type = 'stepStart';
      }

      const landmarkCandidate =
        step.landmark
        || step.landmarkName
        || step.landmark_name
        || step.referenceLandmark
        || step.reference_landmark
        || step.poi
        || step.poiName
        || step.poi_name
        || step.nearbyLandmark
        || step.nearby_landmark
        || null;

      return {
        ...step,
        id: idx + 1,
        type,
        title,
        name,
        originalTitle: step.title,
        coordinates: [start, end],
        landmark: landmarkCandidate,
        services: step.services || {},
        doorId: step.doorId ?? null,
        edgeId: step.edgeId ?? null,
        routeM: step.routeM,
        stepOrder: step.stepOrder ?? idx + 1,
        fromAreaId: step.fromAreaId ?? null,
        toAreaId: step.toAreaId ?? null,
        fromAreaName: step.fromAreaName || '',
        toAreaName: step.toAreaName || '',
        instruction: typeof step.instruction === 'string' ? step.instruction.trim() : ''
      };
    });
};

const toGeoLine = (steps = []) => {
  const getPoint = (coord) => {
    if (Array.isArray(coord?.[0])) {
      const [lat, lon] = coord[0];
      return lat != null && lon != null ? [lon, lat] : null;
    }
    if (Array.isArray(coord) && coord.length === 2) {
      const [lat, lon] = coord;
      return lat != null && lon != null ? [lon, lat] : null;
    }
    return null;
  };

  const coords = steps
    .map(step => getPoint(step.coordinates))
    .filter(Boolean);

  return coords.length
    ? { type: 'Feature', properties: { instructionOnly: true }, geometry: { type: 'LineString', coordinates: coords } }
    : null;
};

const normalizeGeoFeature = (route = {}) => {
  const rawGeo =
    route.geo ||
    route.routeGeo ||
    route.route_geo ||
    null;

  if (rawGeo?.type === 'Feature' && rawGeo?.geometry?.coordinates?.length) {
    return rawGeo;
  }

  const rawGeometry =
    route.geometry ||
    route.geom ||
    route.routeGeometry ||
    route.route_geometry ||
    null;

  if (rawGeometry?.type && rawGeometry?.coordinates?.length) {
    return {
      type: 'Feature',
      geometry: rawGeometry,
      properties: {}
    };
  }

  if (typeof rawGeometry === 'string') {
    try {
      const parsed = JSON.parse(rawGeometry);
      if (parsed?.type && parsed?.coordinates?.length) {
        return {
          type: 'Feature',
          geometry: parsed,
          properties: {}
        };
      }
    } catch {
      return null;
    }
  }

  return null;
};

const mapRoute = (route = {}, originName = '', destinationName = '') => {
  const sahns = route.sahns || route.viaPoints || [];
  const courtyardIds = new Set((Array.isArray(sahns) ? sahns : [])
    .map(s => Number(s?.areaId ?? (s?.type === 'sahn' ? s.refId : null)))
    .filter(id => Number.isSafeInteger(id) && id > 0));
  const steps = mapSteps(route.steps || []);
  // Only an interval bounded by two access points for the same courtyard is identified.
  for (const [i, step] of steps.entries()) {
    const next = steps[i + 1];
    delete step.courtyardUntilM;
    if (step.type === 'stepPassDoor' && next?.type === 'stepPassDoor'
      && step.segmentId === next.segmentId && step.floor === next.floor
      && courtyardIds.has(Number(step.toAreaId)) && Number(step.toAreaId) === Number(next.fromAreaId)) {
      step.courtyardUntilM = next.routeM;
    }
  }
  const feature = normalizeGeoFeature(route) || (route.multifloor ? null : toGeoLine(steps));
  const distanceMeters = [route.distanceMeters, route.distance_m, feature?.properties?.distanceMeters]
    .find(distance => Number.isFinite(distance) && distance >= 0) ?? null;
  const durationSeconds = [route.duration_s, route.durationSeconds, feature?.properties?.durationSeconds, feature?.properties?.duration_s,
    Number.isFinite(route.estimatedMinutes) ? route.estimatedMinutes * 60 : null]
    .find(seconds => Number.isFinite(seconds) && seconds >= 0) ?? null;
  const hasNewDuration = Number.isFinite(durationSeconds) && feature?.properties?.durationSeconds !== durationSeconds;
  const hasNewDistance = Number.isFinite(distanceMeters) && feature?.properties?.distanceMeters !== distanceMeters;
  const geo = feature && (hasNewDuration || hasNewDistance)
    ? { ...feature, properties: { ...feature.properties,
      ...(hasNewDuration && { durationSeconds }),
      ...(hasNewDistance && { distanceMeters })
    } }
    : feature;

  return {
    geo,
    steps,
    distanceMeters,
    durationSeconds,
    sahns,
    via: sahns,
    from: originName,
    to: destinationName
  };
};

const routeBuilds = new WeakMap();
export const getRouteBuild = geo => routeBuilds.get(geo) ?? 'unknown';

export const normalizeRouteSnapshot = (data = {}, origin = null, destination = null, fallbackMode = 'walk', fallbackGender = 'both') => {
  const mainRoute = mapRoute(data, origin?.name || '', destination?.name || '');
  const alternatives = Array.isArray(data.alternatives)
    ? data.alternatives.map(alt => mapRoute(alt, origin?.name || '', destination?.name || ''))
    : [];

  if (import.meta.env?.VITE_TRIP_DIAGNOSTICS === 'true' && typeof data.routeBuild === 'string'
    && /^[a-f0-9]{7,40}$/.test(data.routeBuild)) {
    for (const route of [mainRoute, ...alternatives]) {
      if (route.geo && typeof route.geo === 'object') routeBuilds.set(route.geo, data.routeBuild);
    }
  }

  return {
    ...mainRoute,
    mode: data.mode || fallbackMode,
    gender: data.gender || fallbackGender,
    alternatives
  };
};

export const requestRouting = async ({ origin, destination, mode, gender, lang, maxAlternatives, floor, signal, allowNearbyDestination = false }) => {
  beginRoutingRequest();

  try {
    const body = { ...buildRequestBody({ origin, destination, mode, gender, lang, maxAlternatives, floor, allowNearbyDestination }), authStrict: true };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const response = await userRequest(appConfig.routingRouteUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal, timeout: 30000
    });

    if (!response.ok) {
      const errorText = await response.text();
      const error = new Error(`Routing request failed: ${response.status} ${errorText}`);
      error.status = response.status;
      if (response.status === 409) {
        try {
          const detail = JSON.parse(errorText);
          if (detail.status === 'DOOR_UNAVAILABLE') error.doorUnavailable = detail;
        } catch {
          // Keep the generic routing error if the server returned a non-JSON body.
        }
      }
      throw error;
    }

    const data = await response.json();
    return normalizeRouteSnapshot(data, origin, destination, body.mode, body.gender);
  } finally {
    endRoutingRequest();
  }
};

export default requestRouting;
