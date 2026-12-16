import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Marker, useMap } from 'react-map-gl';
import maplibregl from 'maplibre-gl';
import { pointIsOnFloor } from '../../utils/floors';
import './LandmarkPhotoMarkers.css';

// Offset from the bottom-center of the 50×67 marker to align the SVG pin tip.
const LANDMARK_TIP_OFFSET_RTL = [-5.175, 20.706];
const LANDMARK_TIP_OFFSET_LTR = [4.825, 20.706];
const NAME_GAP = 4;
const NAVIGATION_PIN_MIN_SCALE = 0.6;
const TURN_CLEARANCE = 26;
// Only a confirmed service group may replace a location photo with an icon.
const serviceIcons = new Map([
  ['elevator', `${import.meta.env.BASE_URL}assets/icons/Pictogram52.png`]
]);

function positionLandmarkCallout(map, callout, turnCoordinate) {
  const marker = callout.parentElement;
  const pin = marker.querySelector('.landmark-photo-marker-visual > svg').getBoundingClientRect();
  const leader = marker.querySelector('.rng-landmark-callout-leader');
  const mapContainer = map.getContainer();
  const bounds = mapContainer.getBoundingClientRect();
  const markerBounds = marker.getBoundingClientRect();
  const centerX = (pin.left + pin.right) / 2;
  const centerY = (pin.top + pin.bottom) / 2;
  const gap = NAME_GAP * 2;
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  const inside = (x, y) => x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
  const occupied = [...mapContainer.querySelectorAll('.maplibregl-marker')]
    .filter(element => !element.querySelector('.landmark-photo-marker-visual'))
    .map(element => element.getBoundingClientRect());

  if (turnCoordinate) {
    const turn = map.project(turnCoordinate);
    occupied.push({
      left: bounds.left + turn.x - TURN_CLEARANCE, right: bounds.left + turn.x + TURN_CLEARANCE,
      top: bounds.top + turn.y - TURN_CLEARANCE, bottom: bounds.top + turn.y + TURN_CLEARANCE,
    });
  }

  if (!inside(centerX, centerY)) {
    callout.dataset.placement = 'hidden';
    return;
  }

  const fits = ([left, top], width, height) => (
    inside(left - gap, top - gap) && inside(left + width + gap, top + height + gap)
    && !occupied.some(box => left < box.right + NAME_GAP && left + width + NAME_GAP > box.left
      && top < box.bottom + NAME_GAP && top + height + NAME_GAP > box.top)
  );
  const setPosition = ([left, top]) => {
    callout.style.left = `${left - markerBounds.left}px`;
    callout.style.top = `${top - markerBounds.top}px`;
  };
  const centeredLeft = width => clamp(centerX - width / 2, bounds.left + gap, bounds.right - width - gap);

  // The attached card is the marker. Only keep a separate pin when the card has to move.
  callout.dataset.placement = 'attached';
  const attached = callout.getBoundingClientRect();
  const attachedPosition = [centeredLeft(attached.width), pin.bottom - gap - attached.height];
  if (fits(attachedPosition, attached.width, attached.height + gap)) {
    setPosition(attachedPosition);
    callout.style.setProperty('--callout-tip-x', `${centerX - attachedPosition[0]}px`);
    return;
  }

  callout.dataset.placement = 'detached';
  const { width, height } = callout.getBoundingClientRect();
  const top = clamp(centerY - height / 2, bounds.top + gap, bounds.bottom - height - gap);
  const position = [
    [centeredLeft(width), pin.top - gap - height],
    [pin.left - gap - width, top],
    [pin.right + gap, top],
    [centeredLeft(width), pin.bottom + gap]
  ].find(rect => fits(rect, width, height));

  if (!position) {
    callout.dataset.placement = 'hidden';
    return;
  }

  const [left, cardTop] = position;
  setPosition(position);
  const endX = clamp(centerX, left, left + width);
  const endY = clamp(centerY, cardTop, cardTop + height);
  const startX = clamp(endX, pin.left, pin.right);
  const startY = clamp(endY, pin.top, pin.bottom);
  leader.style.left = `${startX - markerBounds.left}px`;
  leader.style.top = `${startY - markerBounds.top}px`;
  leader.style.width = `${Math.hypot(endX - startX, endY - startY)}px`;
  leader.style.transform = `rotate(${Math.atan2(endY - startY, endX - startX)}rad)`;
}

function LandmarkMarkerImage({ url, title, className = 'image-marker-content', icon = false }) {
  const image = useRef(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    if (inView) return;
    if (!window.IntersectionObserver) {
      setInView(true);
      return;
    }
    const element = image.current;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setInView(true);
    }, { root: element.closest('.maplibregl-map') });
    observer.observe(element);
    return () => observer.disconnect();
  }, [inView]);

  return (
    <img
      ref={image}
      className={className}
      src={inView ? url : undefined}
      alt=""
      aria-label={icon ? undefined : title || 'landmark'}
      fetchpriority="low"
      style={{ objectFit: icon ? 'contain' : 'cover' }}
    />
  );
}

function getCoordinates(place) {
  const lat = place.lat ?? place.latitude ?? place.location?.lat ?? place.geo?.lat
    ?? place.coordinates?.[0] ?? place.geometry?.coordinates?.[1];
  const lng = place.lng ?? place.longitude ?? place.location?.lng ?? place.geo?.lng
    ?? place.coordinates?.[1] ?? place.geometry?.coordinates?.[0];
  if (lat == null || lng == null) return null;

  const coords = { lat: Number(lat), lng: Number(lng) };
  return Number.isFinite(coords.lat) && Number.isFinite(coords.lng) && Math.abs(coords.lat) <= 90
    ? coords : null;
}

function getImages(place) {
  const images = [place.image, place.images]
    .flat()
    .filter(image => typeof image === 'string' && image.trim());
  return [...new Set(images)];
}

export function getLandmarkId(place) {
  return place.id || place.poi_id || place.poiId || place.value || place.subGroupValue;
}

export function LandmarkMarkerPlaceholder() {
  return <span className="image-marker-content landmark-marker-placeholder" aria-hidden="true" />;
}

export default function LandmarkPhotoMarkers({
  places, floor, isRtl, isPitched, bearing = 0, matchesPlace, selectedPlace, scoreCallout,
  showWithoutPhoto = false, navigationStyle = false, turnCoordinate, onSelect
}) {
  const { current: map } = useMap();
  const calloutRef = useRef(null);
  const [scales, setScales] = useState(() => new Map());
  const tipOffset = isRtl ? LANDMARK_TIP_OFFSET_RTL : LANDMARK_TIP_OFFSET_LTR;
  const tipX = `calc(50% - (${tipOffset[0]}px))`;

  const markers = useMemo(() => {
    const seen = new Set();
    return (Array.isArray(places) ? places : []).flatMap(place => {
      if (!pointIsOnFloor(place, floor) || (matchesPlace && !matchesPlace(place))) return [];
      const coords = getCoordinates(place);
      const images = getImages(place);
      const categoryIcon = navigationStyle ? serviceIcons.get(place.group) : undefined;
      if (!coords || (!showWithoutPhoto && images.length === 0 && !categoryIcon)) return [];

      const coordKey = `${coords.lng.toFixed(6)}-${coords.lat.toFixed(6)}`;
      const id = getLandmarkId(place);
      const markerKey = showWithoutPhoto ? id ?? coordKey : coordKey;
      if (seen.has(markerKey)) return [];
      seen.add(markerKey);

      return [{
        coords,
        images,
        categoryIcon,
        title: place.title || place.name || place.label || place.subGroup,
        id: id ?? `landmark-${coords.lat}-${coords.lng}`,
        place,
        world: maplibregl.MercatorCoordinate.fromLngLat(coords)
      }];
    });
  }, [places, floor, matchesPlace, showWithoutPhoto, navigationStyle]);

  useEffect(() => {
    if (!isPitched || !map || markers.length === 0) return;

    const updateScales = () => {
      const halfHeight = map.getCanvas().clientHeight / 2;
      if (!halfHeight) return;
      const strength = Math.min(1, map.getPitch() / 60);
      const centerY = map.project(map.getCenter()).y;
      const nextScales = new Map(markers.map(({ coords }) => {
        // On the ground plane, points below the projected center are closer.
        const depth = (map.project(coords).y - centerY) / halfHeight;
        const boundedDepth = Math.max(-1, Math.min(1, depth));
        const range = boundedDepth < 0 ? 0.5 : 0.1;
        const scale = Number.isNaN(depth) ? 1 : 1 + boundedDepth * range * strength;
        return [coords, Math.round(scale * 1000) / 1000];
      }));

      setScales(previous => (
        previous.size === nextScales.size && markers.every(({ coords }) => previous.get(coords) === nextScales.get(coords))
          ? previous : nextScales
      ));
    };

    updateScales();
    map.on('move', updateScales);
    map.on('resize', updateScales);
    return () => {
      map.off('move', updateScales);
      map.off('resize', updateScales);
    };
  }, [map, markers, isPitched]);

  const ordered = useMemo(() => {
    if (!isPitched) return markers;
    const angle = bearing * Math.PI / 180;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    // On the map plane, increasing camera-relative Y is closer to the camera.
    return markers.map(marker => ({
      ...marker,
      depth: marker.world.y * cos - marker.world.x * sin
    })).sort((a, b) => a.depth - b.depth);
  }, [markers, bearing, isPitched]);

  const calloutMarker = useMemo(() => {
    if (!scoreCallout) return null;
    let bestScore = Infinity;
    let bestMarker = null;
    for (const marker of markers) {
      if (!marker.title) continue;
      const score = scoreCallout(marker);
      if (score >= bestScore) continue;
      bestScore = score;
      bestMarker = marker;
    }
    return bestMarker;
  }, [markers, scoreCallout]);

  useLayoutEffect(() => {
    if (map && calloutRef.current) positionLandmarkCallout(map, calloutRef.current, turnCoordinate);
  });

  useEffect(() => {
    if (!map || !calloutMarker) return;
    const updatePosition = () => {
      if (calloutRef.current) positionLandmarkCallout(map, calloutRef.current, turnCoordinate);
    };
    map.on('move', updatePosition);
    map.on('resize', updatePosition);
    return () => {
      map.off('move', updatePosition);
      map.off('resize', updatePosition);
    };
  }, [map, calloutMarker, turnCoordinate]);

  return ordered.map(({ id, coords, images, categoryIcon, title, place }, index) => {
    const perspectiveScale = isPitched ? scales.get(coords) ?? 1 : 1;
    const scale = navigationStyle ? Math.max(NAVIGATION_PIN_MIN_SCALE, perspectiveScale) : perspectiveScale;
    const markerImage = categoryIcon || images[0];
    const isSelected = selectedPlace &&
      [selectedPlace.id, selectedPlace.value, selectedPlace.subGroupValue].includes(id);
    const select = (event) => {
      event.stopPropagation();
      onSelect({ id, coords, images, title, place });
    };

    return (
      <Marker
        key={`${id}-${coords.lng}-${coords.lat}`}
        longitude={coords.lng}
        latitude={coords.lat}
        anchor="bottom"
        offset={tipOffset}
        style={{ zIndex: isPitched ? index + 1 : '' }}
      >
        <div
          className={`image-marker-container${isSelected ? ' selected-landmark-container' : ''}${navigationStyle ? ' rng-landmark-marker' : ''}`}
          role="button"
          tabIndex={0}
          aria-label={title}
          onClick={select}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              select(event);
            }
          }}
        >
          <div
            className="landmark-photo-marker-visual"
            style={{
              position: 'absolute',
              inset: 0,
              pointerEvents: 'none',
              '--landmark-tip-x': tipX,
              '--landmark-tip-bottom': `${tipOffset[1]}px`,
              transform: scale === 1 ? undefined : `scale(${scale})`,
              transformOrigin: `${tipX} calc(100% - ${tipOffset[1]}px)`
            }}
          >
            {isSelected && <div className="selected-landmark-effect" />}
            <svg
              width="40"
              height="47"
              viewBox="0 0 55 63"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M54.6562 27.3281C54.6562 39.6299 46.5275 50.0319 35.3486 53.459C35.1079 53.8493 34.8535 54.2605 34.585 54.6924L33.1699 56.9687C30.7353 60.8845 29.5175 62.8418 27.7412 62.8418C25.9651 62.8417 24.7479 60.8842 22.3135 56.9687L20.8975 54.6924C20.6938 54.3648 20.4993 54.0485 20.3115 53.7451C8.61859 50.6476 8.59898e-05 39.9953 -1.19455e-06 27.3281C-5.34814e-07 12.2351 12.2351 -1.85429e-06 27.3281 -1.19455e-06C42.4211 0.000106671 54.6562 12.2352 54.6562 27.3281Z"
                fill="white"
                stroke={isSelected ? "#006b5c" : navigationStyle ? "#192b36" : "rgba(58, 56, 56, 0.696"}
                strokeWidth={isSelected || navigationStyle ? "3" : "2"}
              />
            </svg>
            {markerImage
              ? <LandmarkMarkerImage url={markerImage} title={title} icon={Boolean(categoryIcon)}
                  className={categoryIcon ? 'image-marker-content rng-landmark-service-icon' : undefined} />
              : <LandmarkMarkerPlaceholder />}
          </div>
          {calloutMarker?.coords === coords && (
            <>
              <span className="rng-photo-landmark-name rng-landmark-callout" ref={calloutRef} aria-hidden="true">
                {markerImage && (
                  <span className={`rng-landmark-callout-picture${categoryIcon ? ' rng-landmark-service-icon' : ''}`}>
                    <LandmarkMarkerImage url={markerImage} icon={Boolean(categoryIcon)} className="rng-landmark-callout-image" />
                  </span>
                )}
                <span>{title}</span>
              </span>
              <span className="rng-landmark-callout-leader" aria-hidden="true" />
            </>
          )}
        </div>
      </Marker>
    );
  });
}
