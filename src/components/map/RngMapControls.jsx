import React, { useEffect, useRef } from 'react';
import '../../styles/RngMapControls.css';

const labels = {
  fa: { view: 'تغییر نمای نقشه', zoomIn: 'بزرگ‌نمایی', zoomOut: 'کوچک‌نمایی' },
  ar: { view: 'تغيير عرض الخريطة', zoomIn: 'تكبير', zoomOut: 'تصغير' },
  ur: { view: 'نقشے کا منظر تبدیل کریں', zoomIn: 'زوم ان', zoomOut: 'زوم آؤٹ' },
  en: { view: 'Change map view', zoomIn: 'Zoom in', zoomOut: 'Zoom out' }
};

export default function RngMapControls({ language, is3DView, panelRef, onToggleView, onZoom }) {
  const text = labels[language] || labels.fa;
  const controls = useRef(null);
  useEffect(() => {
    const group = controls.current;
    const panel = panelRef.current;
    const pause = panel?.querySelector('.rng-pause-actions');
    if (!pause) return;
    // The expanded panel overlays the map, and the guide photo can grow independently.
    const fit = () => {
      const room = pause.getBoundingClientRect().top - group.getBoundingClientRect().top;
      const stride = group.firstElementChild.offsetHeight + parseFloat(getComputedStyle(group).gap);
      group.dataset.layout = room < stride ? 'hidden' : room < stride * group.childElementCount ? 'row' : 'column';
    };
    const observer = new ResizeObserver(fit);
    observer.observe(group.parentElement);
    observer.observe(panel);
    observer.observe(pause);
    fit();
    return () => observer.disconnect();
  }, [panelRef]);

  return (
    <div ref={controls} className="rng-map-controls">
      <button type="button" aria-label={text.view} aria-pressed={is3DView} onClick={onToggleView}>
        <svg className="rng-compass-icon" aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="#354c59">
          <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.25" fill="none" />
          <path d="M12 1 9.5 12 12 10.8 14.5 12Z" fill="#ff2020" />
          <path d="M12 23 9.5 12 12 13.2 14.5 12Z" />
        </svg>
      </button>
      <button type="button" aria-label={text.zoomIn} onClick={() => onZoom(1)}>
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="2">
          <path d="M3 10H17M10 3V17" />
        </svg>
      </button>
      <button type="button" aria-label={text.zoomOut} onClick={() => onZoom(-1)}>
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="2">
          <path d="M3 10H17" />
        </svg>
      </button>
    </div>
  );
}
