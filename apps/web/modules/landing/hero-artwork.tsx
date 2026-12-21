import { contours } from "@/lib/hero/geometry";
import { ParticleCanvas } from "./particle-canvas";

export function HeroArtwork() {
  return (
    <div className="art">
      <svg
        aria-hidden="true"
        className="still"
        viewBox="0 0 600 465"
        preserveAspectRatio="none"
        fill="none"
        strokeLinecap="round"
        strokeWidth="1.65"
      >
        <defs>
          <linearGradient
            id="ink"
            gradientUnits="userSpaceOnUse"
            x1="183"
            y1="215"
            x2="295"
            y2="252"
          >
            <stop stopColor="#161616" />
            <stop offset="1" stopColor="#ff4905" />
          </linearGradient>
        </defs>
        {contours(38).map(({ points, u }) => (
          <path
            key={u}
            stroke="url(#ink)"
            strokeDasharray={`0.1 ${2.6 + 5 * u}`}
            d={`M${points[0]} C${points
              .slice(1)
              .map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`)
              .join(" ")}`}
          />
        ))}
      </svg>
      <ParticleCanvas />
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <span aria-hidden="true" className="caption">
        FIG.01 &nbsp;/&nbsp; POROS
      </span>
    </div>
  );
}
