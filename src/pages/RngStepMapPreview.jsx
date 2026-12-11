import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FormattedMessage, useIntl } from 'react-intl';
import { useNavigate } from 'react-router-dom';
import Map, { Layer, Source } from 'react-map-gl';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import BackButton from '../components/common/BackButton';
import { StepArrow } from '../components/map/RngStepGuide';
import usePublicFloorMap from '../hooks/usePublicFloorMap';
import { MBTILES_SATELLITE_STYLE } from '../services/mbtilesMapStyle';
import { floorLabel, getPointFloor } from '../utils/floors';
import { routeCoordinatesOnFloor, routeOnMapFloor } from '../utils/multifloorRoute';
import useLocaleDigits from '../utils/useLocaleDigits';
import '../styles/RngStepMapPreview.css';

const ROUTE_COLOR = '#8398aa';
const STEP_COLOR = '#7436cc';
const lineLayout = { 'line-cap': 'round', 'line-join': 'round' };

function previewGeometry(step, coordinates) {
  const [start] = coordinates;
  const end = coordinates.at(-1);
  const features = [];
  if (!start) return { type: 'FeatureCollection', features };

  features.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: start } });
  if (step.type !== 'stepChangeFloor' && coordinates.some(([lng, lat]) => lng !== start[0] || lat !== start[1])) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } });
    if (start[0] !== end[0] || start[1] !== end[1]) {
      features.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: end } });
    }
  }
  return { type: 'FeatureCollection', features };
}

export default function RngStepMapPreview({ preview }) {
  const { steps, geo, originFloor } = preview;
  const intl = useIntl();
  const formatDigits = useLocaleDigits();
  const navigate = useNavigate();
  const mapRef = useRef(null);
  const [index, setIndex] = useState(() => Math.max(0, Math.min(preview.index, steps.length - 1)));
  const [readyKey, setReadyKey] = useState(null);
  const step = steps[index];
  const floor = getPointFloor(step, originFloor);
  const isRtl = ['fa', 'ar', 'ur'].includes(intl.locale);
  const { mapStyle, mapRenderKey, isEngineeringMap, onMapError } = usePublicFloorMap(
    floor, intl.locale, MBTILES_SATELLITE_STYLE, 'rng-step-preview-satellite', undefined, 'satellite'
  );
  const fullRoute = useMemo(() => routeOnMapFloor(geo, floor, originFloor), [geo, floor, originFloor]);
  const floorCoordinates = useMemo(() => routeCoordinatesOnFloor(geo, floor, originFloor), [geo, floor, originFloor]);
  const coordinates = useMemo(() => {
    const points = step.coordinates?.filter(point => Array.isArray(point)
      && Number.isFinite(point[0]) && Number.isFinite(point[1])) || [];
    if (points.length) return step.type === 'stepChangeFloor' ? points.slice(0, 1) : points;
    return step.type === 'stepArriveDestination' && floorCoordinates.length ? [floorCoordinates.at(-1)] : [];
  }, [step, floorCoordinates]);
  const selected = useMemo(() => previewGeometry(step, coordinates), [step, coordinates]);
  const [longitude, latitude] = coordinates[0] || floorCoordinates[0] || [59.615, 36.287];

  useEffect(() => {
    const map = mapRef.current?.getMap();
    const points = coordinates.length ? coordinates : floorCoordinates;
    if (readyKey !== mapRenderKey || !map || !points.length) return;
    if (points.length === 1) {
      map.easeTo({ center: points[0], zoom: 19, duration: 300 });
      return;
    }
    const bounds = new maplibregl.LngLatBounds(points[0], points[0]);
    points.forEach(point => bounds.extend(point));
    const padding = Math.min(64, Math.floor(Math.min(map.getContainer().clientWidth, map.getContainer().clientHeight) / 4));
    map.fitBounds(bounds, { padding, maxZoom: 19.5, duration: 350 });
  }, [coordinates, floorCoordinates, mapRenderKey, readyKey]);

  const previousArrow = isRtl ? '→' : '←';
  const nextArrow = isRtl ? '←' : '→';
  return (
    <article className="rng-preview-page" dir={isRtl ? 'rtl' : 'ltr'}>
      <header className="rng-preview-header">
        <BackButton onClick={() => navigate(-1)} />
        <h1><FormattedMessage id="rngStepMapPreview" /></h1>
      </header>
      <div className="rng-preview-map">
        <Map key={mapRenderKey} ref={mapRef} mapLib={maplibregl} mapStyle={mapStyle}
          style={{ width: '100%', height: '100%' }}
          styleDiffing={false} onError={onMapError} onLoad={() => setReadyKey(mapRenderKey)}
          initialViewState={{ longitude, latitude, zoom: 18, pitch: isEngineeringMap ? 0 : 35 }}
          attributionControl={false}>
          {fullRoute && (
            <Source id="rng-preview-route" type="geojson" data={fullRoute}>
              <Layer id="rng-preview-route-outline" type="line" layout={lineLayout}
                paint={{ 'line-width': 8, 'line-color': '#e8eef4' }} />
              <Layer id="rng-preview-route-line" type="line" layout={lineLayout}
                paint={{ 'line-width': 5, 'line-color': ROUTE_COLOR }} />
            </Source>
          )}
          <Source id="rng-preview-step" type="geojson" data={selected}>
            <Layer id="rng-preview-step-outline" type="line" layout={lineLayout}
              filter={['==', ['geometry-type'], 'LineString']}
              paint={{ 'line-width': 13, 'line-color': 'white' }} />
            <Layer id="rng-preview-step-line" type="line" layout={lineLayout}
              filter={['==', ['geometry-type'], 'LineString']}
              paint={{ 'line-width': 9, 'line-color': STEP_COLOR }} />
            <Layer id="rng-preview-step-points" type="circle" filter={['==', ['geometry-type'], 'Point']}
              paint={{ 'circle-radius': 5, 'circle-color': 'white', 'circle-stroke-width': 2, 'circle-stroke-color': STEP_COLOR }} />
          </Source>
        </Map>
        {floor !== null && <span className="rng-preview-floor">{floorLabel(floor, intl.locale)}</span>}
      </div>
      <div className="rng-preview-legend">
        <span><FormattedMessage id="rngSelectedStep" /></span>
        <span><FormattedMessage id="rngRemainingMapContext" /></span>
      </div>
      <div className="rng-preview-guide">
        <div className="rng-preview-instruction" aria-live="polite">
          <span className="rng-preview-direction"><StepArrow direction={step.direction} /></span>
          <div>
            <span className="rng-preview-step-number">
              <FormattedMessage id="stepNumber" values={{ num: formatDigits(index + 1) }} />
            </span>
            <strong>{formatDigits(step.instruction)}</strong>
            <small>{[step.distance, step.time].filter(Boolean).map(formatDigits).join(' · ')}</small>
          </div>
        </div>
        <div className="rng-preview-controls">
          <button type="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>
            <span aria-hidden="true">{previousArrow}</span><FormattedMessage id="rngPreviousStep" />
          </button>
          <button type="button" className="rng-preview-next" disabled={index === steps.length - 1} onClick={() => setIndex(index + 1)}>
            <FormattedMessage id="rngNextStep" /><span aria-hidden="true">{nextArrow}</span>
          </button>
        </div>
      </div>
    </article>
  );
}
