import React from 'react';
import { BiPause, BiPlay } from 'react-icons/bi';
import '../../styles/RngQrCorrection.css';

export default function RngPauseControl({ paused, busy, text, interrupted, error, retryLabel, onClick }) {
  const resumeLabel = interrupted ? text.fromStop : text.resume;
  const label = paused ? (error ? retryLabel : resumeLabel) : text.pause;
  const status = busy ? (interrupted ? text.restarting : text.checking)
    : error ? text[error] : null;
  return (
    <div className="rng-map-actions rng-pause-actions">
      <button type="button" className="rng-qr-button rng-pause-button"
        aria-label={label} aria-busy={busy} disabled={busy} onClick={onClick}>
        {paused ? <BiPlay size={25} aria-hidden="true" /> : <BiPause size={25} aria-hidden="true" />}
        <span>{label}</span>
      </button>
      {paused && status && <span className="rng-pause-status" role="status">{status}</span>}
    </div>
  );
}
