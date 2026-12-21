"use client";

import { useEffect, useRef } from "react";

export function ServerIllustration() {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = ref.current;
    if (!svg || !("IntersectionObserver" in window)) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      svg.classList.add("arrived");
      observer.disconnect();
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);
  return (
    <svg
      className="servers"
      ref={ref}
      viewBox="0 0 380 220"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    >
      <defs>
        <pattern
          id="mesh"
          width="9"
          height="8"
          patternUnits="userSpaceOnUse"
          patternTransform="skewY(12) scale(1 .62)"
        >
          <circle cx="1" cy="1" r=".8" fill="currentColor" stroke="none" />
        </pattern>
      </defs>
      <path
        strokeDasharray="1 4"
        d="M5 170 187 126 375 169 192 216ZM76 45V171M304 37V163M188 12V127M189 69V192"
      />
      {[110, 55, 0].map((y, i) => (
        <g key={y} transform={`translate(0 ${y})`}>
          <g className="layer" style={{ animationDelay: `${i * 100}ms` }}>
            <path fill="#111" d="M76 43 190 10 304 36V54L189 87 76 61Z" />
            <path fill="url(#mesh)" d="M76 43 190 10 304 36 189 69Z" />
            <path d="M189 69V87M87 52l40 9m-40-6 40 9m-40-6 40 9" />
            {[0, 1, 2].map((j) => (
              <circle
                key={j}
                cx={276 + j * 9}
                cy={53 - j * 2.5}
                r="2.2"
                fill="currentColor"
              />
            ))}
          </g>
        </g>
      ))}
    </svg>
  );
}
