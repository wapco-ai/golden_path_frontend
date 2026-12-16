
import React from 'react';

const ArrowMarker = ({ arrived = false, label, angle = null }) => {
  const arrow = React.useRef(null);
  const previous = React.useRef(null);
  React.useLayoutEffect(() => {
    const element = arrow.current;
    if (arrived || !Number.isFinite(angle)) {
      previous.current = null;
      element.style.removeProperty('transform');
      element.style.removeProperty('transition');
      return;
    }
    // Unwrap across north. The marker container remains centred by MapLibre.
    const last = previous.current;
    const next = last === null ? angle : last + ((angle - last % 360 + 900) % 360) - 180;
    element.style.transition = last === null || window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'none' : 'transform 130ms linear';
    element.style.transform = `rotate(${next}deg)`;
    previous.current = next;
  }, [angle, arrived]);
  const id = React.useId().replace(/:/g, '');

  const animation = `
    @keyframes ${id}-walk {
      from { transform: translateX(0); }
      to { transform: translateX(-500px); }
    }

    .${id}-sprite {
      animation: ${id}-walk 1s steps(5, end) infinite;
    }

    @media (prefers-reduced-motion: reduce) {
      .${id}-sprite {
        animation: none;
      }
    }
  `;

  return (
    <div
      data-navigation-marker={arrived ? 'arrived' : 'active'}
      role="img"
      aria-label={
        arrived
          ? (label || 'You have arrived')
          : 'Walking navigation'
      }
      style={{
        position: 'relative',
        width: 72,
        height: 72,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        pointerEvents: 'none',
        overflow: 'visible',
        filter: 'drop-shadow(0 5px 5px rgba(20, 35, 55, 0.3))'
      }}
    >
      <svg
        ref={arrow}
        width="72"
        height="72"
        viewBox="0 0 100 110"
        xmlns="http://www.w3.org/2000/svg"
        style={{
          display: 'block',
          overflow: 'visible'
        }}
      >
        <defs>
          <linearGradient
            id={`${id}-face`}
            x1="20"
            y1="8"
            x2="80"
            y2="80"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#69B5F5" />
            <stop offset="45%" stopColor="#4A90E2" />
            <stop offset="100%" stopColor="#2868B2" />
          </linearGradient>

          <linearGradient
            id={`${id}-shine`}
            x1="20"
            y1="0"
            x2="80"
            y2="100"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity=".55" />
            <stop offset="55%" stopColor="#FFFFFF" stopOpacity=".08" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>

          <filter
            id={`${id}-shadow`}
            x="-40%"
            y="-30%"
            width="180%"
            height="190%"
          >
            <feGaussianBlur stdDeviation="3" />
          </filter>

          <clipPath id={`${id}-face-clip`}>
            <path
              d="
                M50 13
                C48 13 46 15 44 18
                L17 55
                C13 61 17 70 25 70
                H75
                C83 70 87 61 83 55
                L56 18
                C54 15 52 13 50 13 Z
              "
            />
          </clipPath>
        </defs>

        <style>{animation}</style>


        {/* Ground shadow */}
        <path
          d="
            M50 5 L92 58
            Q98 70 84 77
            H16 Q2 70 8 58 Z
          "
          fill="#000000"
          opacity=".3"
          filter={`url(#${id}-shadow)`}
          transform="translate(0 7)"
        />

        {/* Lower 3D extrusion */}
        <path
          d="
            M50 5
            C47 5 44 7 41 11
            L8 57
            C2 66 8 78 19 78
            H81
            C92 78 98 66 92 57
            L59 11
            C56 7 53 5 50 5 Z
          "
          fill="#6B7280"
          transform="translate(0 5)"
        />

        <path
          d="
            M50 5
            C47 5 44 7 41 11
            L8 57
            C2 66 8 78 19 78
            H81
            C92 78 98 66 92 57
            L59 11
            C56 7 53 5 50 5 Z
          "
          fill="white"
          stroke="navy"
          strokeWidth="3.8"
        />

        <path
          d="
            M50 13
            C48 13 46 15 44 18
            L17 55
            C13 61 17 70 25 70
            H75
            C83 70 87 61 83 55
            L56 18
            C54 15 52 13 50 13 Z
          "
          fill={arrived ? '#15803D' : `url(#${id}-face)`}
        />

        {/* Glossy upper reflection */}
        <path
          d="M50 14 C48 14 46 16 44 19 L25 46"
          stroke={`url(#${id}-shine)`}
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />

        {/* Lower bevel */}
        <path
          d="M20 66 Q23 73 31 73 H69 Q77 73 80 66"
          stroke="#FFFFFF"
          strokeOpacity=".25"
          strokeWidth="1.3"
          fill="none"
        />

        {arrived ? (
          /* Arrival checkmark */
          <g
            transform="translate(24 18) scale(2.25)"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="2.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m5 12 4 4L19 6" />
          </g>
        ) : (
          <g clipPath={`url(#${id}-face-clip)`}>
            <svg
              x="34"
              y="22"
              width="32"
              height="48"
              viewBox="0 0 100 150"
              overflow="hidden"
              preserveAspectRatio="xMidYMid meet"
            >
              <g className={`${id}-sprite`}>
                {/* Walking heads */}
                <path
                  fill="white"
                  stroke="none"
                  d="
                    M72.2 24.6c0 8.6-7 15.6-15.6 15.6S41 33.2 41 24.6 48 9 56.6 9s15.6 7 15.6 15.6
                    m84.4-14.9c-8.6 0-15.6 7-15.6 15.6s7 15.6 15.6 15.6 15.6-7 15.6-15.6-7-15.6-15.6-15.6
                    m99-1.7C247 8 240 15 240 23.6s7 15.6 15.6 15.6 15.6-7 15.6-15.6S264.2 8 255.6 8
                    m99-2C346 6 339 13 339 21.6s7 15.6 15.6 15.6 15.6-7 15.6-15.6S363.2 6 354.6 6
                    m100.3.7c-8.6 0-15.6 7-15.6 15.6s7 15.6 15.6 15.6 15.6-7 15.6-15.6-7-15.6-15.6-15.6
                    m101 1.6c-8.6 0-15.6 7-15.6 15.6s7 15.6 15.6 15.6 15.6-7 15.6-15.6-7-15.6-15.6-15.6
                  "
                />

                {/* Walking bodies */}
                <path
                  fill="none"
                  stroke="white"
                  strokeLinecap="round"
                  strokeWidth="10"
                  d="
                    M54 52.7C39.7 65 48.3 105 43.5 117.5s-16.2 13.5-29 14
                    M77.3 89.7C58 81.7 61.3 57 56.6 52c-29.7 2-28.7 30.7-21.7 42
                    M64.7 143.7c5.5-15 7.8-25.7-1.7-38.7s-9-17-9-17l1-35.1
                    m65.3 75.4c12-1.7 27.3-5.7 28-10.3 2.7-16.7-9.7-58.7 2.7-62.7
                    0 0-3 28.3 6.7 41.7s13.3 28.3 1.7 47
                    M168.3 94.3c-14-12.3-9.7-37.3-12.7-42-12-1.7-27.7 19.7-11 43.7
                    M254 50.4c.6 6.4-.8 13.5-.5 20.3.4 10 2.1 19.4 6.8 26.4
                    M237.7 130.3c14.3-8.3 28.3-13.6 17.3-22s-21.7-37.3-6.3-56
                    M253 144c3.3-16.3 15.6-19.6-.3-50s-.7-43-.7-43
                    m88.3 93.3c4.7-12.3 13.3-32 9-48.7s-5.2-38 2.2-47.3
                    M347.3 134.7c7.7-9.7 15.7-18.3 8.3-31.7-4.8-8.8-2.5-29.7-1.4-43s-.2-11.8-.2-11.8
                    M358.7 95.3c-11-6-5.8-47.2-5.8-47.2m-1.9.9c-6 3.3-11.7 37.3-4.3 47
                    m92.3-2c-1.6-6.9-4.9-15.7-2.7-25.7s11-20.3 15.3-20.7c9.3 1.3 2.7 17.3 7 26s11 16.3 14.3 18.3
                    M450 53c5 60-8.7 74.7-22.3 90
                    M468 144c-5.3-24.7-16.3-48-23.3-58 0 0-4.3-13 2.3-26.7
                    m76.7 28C526.7 71 532 55 552 50c6.7 0 5.7 16.3 11 20.7s15.7 14.7 22.3 15
                    M578.7 143c-7.7-25.3-13.3-36.7-22.3-48s-1-41.3-1-41.3
                    m-40.7 86.6c13.7-9.7 26.3-15.3 29-36s2-43.3 5-50
                  "
                />
              </g>
            </svg>
          </g>
        )}
      </svg>
    </div>
  );
};

export default ArrowMarker;
