"use client";

import { gsap } from "gsap";
import { type FC, useEffect, useRef } from "react";

export const ServerIllustration: FC = () => {
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return undefined;
    }

    const layers = svg.querySelectorAll<SVGElement>("[data-layer]");
    gsap.set(layers, { opacity: 0, y: 12 });
    gsap.to(layers, {
      opacity: 1,
      y: 0,
      duration: 0.8,
      stagger: 0.12,
      ease: "power2.out",
      delay: 0.2,
    });

    return () => {
      gsap.killTweensOf(layers);
    };
  }, []);

  return (
    <svg
      ref={svgRef}
      viewBox="0 0 240 200"
      className="mx-auto h-36 w-full max-w-[220px] md:mx-0 md:h-44 md:max-w-none"
      aria-hidden
    >
      <g stroke="#FF4D00" strokeWidth="1.5" fill="none">
        <g data-layer>
          <path d="M40 150 L120 110 L200 150 L120 190 Z" />
          <path d="M40 150 L40 120 L120 80 L120 110" opacity="0.5" />
          <path d="M200 150 L200 120 L120 80 L120 110" opacity="0.5" />
        </g>
        <g data-layer>
          <path d="M55 125 L120 92 L185 125 L120 158 Z" />
          <circle cx="120" cy="92" r="3" fill="#FF4D00" />
          <circle cx="185" cy="125" r="3" fill="#FF4D00" />
          <circle cx="55" cy="125" r="3" fill="#FF4D00" />
        </g>
        <g data-layer>
          <path d="M70 100 L120 72 L170 100 L120 128 Z" />
          <path d="M85 94 L95 89" />
          <path d="M145 94 L155 89" />
          <path d="M120 72 L120 60" />
        </g>
      </g>
    </svg>
  );
};
