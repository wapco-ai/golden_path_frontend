import React from 'react';
import { FormattedMessage, useIntl } from 'react-intl';

const paths = {
  up: 'M12 21V4m-6 6 6-6 6 6',
  left: 'M18 21v-6a6 6 0 0 0-6-6H4m5-5L4 9l5 5',
  right: 'M6 21v-6a6 6 0 0 1 6-6h8m-5-5 5 5-5 5',
  'bend-left': 'M17 21v-6L6 4m0 8V4h8',
  'bend-right': 'M7 21v-6L18 4m0 8V4h-8',
  down: 'M5 21V9a6 6 0 0 1 12 0v9m-5-5 5 5 5-5',
  floor: 'M4 20h5v-5h5v-5h6M3 11l7-7M4 4h6v6',
  'floor-down': 'M4 20h5v-5h5v-5h6M10 4l-7 7m0-6v6h6',
  arrived: 'M6 21V3l12 2-3 4 3 4-12-2',
  entrance: 'M12 4h7v16h-7M3 12h10m-3-3 3 3-3 3',
  route: 'M5 18h3a3 3 0 0 0 3-3V9a3 3 0 0 1 3-3h5M5 18h.01M19 6h.01',
};
const actionMessages = { right: 'stepTurnRight', left: 'stepTurnLeft', down: 'stepTurnBack', up: 'stepContinueOnRoute' };

export function turnName(intl, direction, angle) {
  if (Math.abs(angle) >= 120 && Math.abs(angle) <= 150 && ['left', 'right'].includes(direction)) {
    const sharp = { fa: ['پیچ تند به چپ', 'پیچ تند به راست'], en: ['sharp left', 'sharp right'],
      ar: ['انعطف بشدة إلى اليسار', 'انعطف بشدة إلى اليمين'], ur: ['تیز بائیں موڑ', 'تیز دائیں موڑ'] };
    return (sharp[intl.locale.split('-')[0]] || sharp.en)[direction === 'right' ? 1 : 0];
  }
  const key = { 'bend-right': 'bendRight', 'bend-left': 'bendLeft' }[direction] ?? direction;
  return intl.formatMessage({ id: 'rngTurnName' }, { direction: key });
}

export function stepActionLabel(intl, direction, instruction, nextTurn, meters) {
  if (nextTurn) return intl.formatMessage({ id: 'rngTurnAhead' }, {
    distance: intl.formatNumber(meters), name: turnName(intl, nextTurn.direction, nextTurn.angle),
  });
  const action = actionMessages[direction];
  const label = action && intl.formatMessage({ id: action });
  return label && label !== instruction?.trim() ? label : null;
}

export function StepArrow({ direction = 'route' }) {
  return (
    <svg data-direction={direction} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[direction]} />
    </svg>
  );
}

export function StepList({ steps, guide, index, dialog, showTrigger, onOpen, onPreview }) {
  const intl = useIntl();
  return (
    <div className="rng-step-list" onPointerDown={event => event.stopPropagation()}>
      {showTrigger && (
        <button type="button" className="rng-browse" aria-haspopup="dialog"
          onClick={onOpen}><FormattedMessage id="rngStepList" /></button>
      )}
      <dialog ref={dialog} aria-labelledby="rng-steps-title">
        <header><strong id="rng-steps-title"><FormattedMessage id="rngStepList" /></strong>
          <button type="button" onClick={() => dialog.current.close()}><FormattedMessage id="close" /></button>
        </header>
        <ol>{steps.map((step, i) => (
          <li key={step.id ?? i} aria-current={i === index ? 'step' : undefined}>
            <StepArrow direction={guide[i]?.direction} />
            <div>{step.instruction}
              {guide[i]?.sequence.length > 1 && <small>{guide[i].sequence.map(turn => turnName(intl, turn.direction, turn.angle))
                .reduce((first, next) => intl.formatMessage({ id: 'rngTurnThen' }, { first, next }))}</small>}
              <small>{[step.distance, step.time].filter(Boolean).join(' · ')}</small></div>
          </li>
        ))}</ol>
        {onPreview && <footer>
          <button type="button" className="rng-step-map-button" onClick={() => {
            dialog.current.close();
            onPreview();
          }}><FormattedMessage id="rngStepMapPreview" /></button>
        </footer>}
      </dialog>
    </div>
  );
}
