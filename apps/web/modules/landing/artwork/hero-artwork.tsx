"use client";

import { gsap } from "gsap";
import Image from "next/image";
import {
  type FC,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  buildParticleGeometry,
  ENTRANCE_SECONDS,
  flowPhase,
  particleColor,
  resolveParticleCount,
  sampleParticlePosition,
  type ParticleGeometry,
} from "./geometry";

type HeroArtworkProps = {
  className?: string;
};

function isFinePointer(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(pointer: fine)").matches;
}

function subscribeReducedMotion(onChange: () => void) {
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function getReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export const HeroArtwork: FC<HeroArtworkProps> = (props) => {
  const { className } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const geometryRef = useRef<ParticleGeometry | null>(null);
  const rafMounted = useRef(false);
  const pausedRef = useRef(false);
  const pointerRef = useRef({ x: 0, y: 0, active: false });
  const elapsedRef = useRef(0);
  const visibleRef = useRef(true);
  const [paused, setPaused] = useState(false);
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotion,
    () => false,
  );
  const showCanvas = !reducedMotion;
  const labelId = useId();

  const drawStatic = useCallback(
    (ctx: CanvasRenderingContext2D, g: ParticleGeometry) => {
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      const phase = 0.35;
      for (let i = 0; i < g.particleCount; i += 1) {
        const pos = sampleParticlePosition(g, i, phase);
        const mix = g.colorMix[i] ?? 0;
        ctx.fillStyle = particleColor(mix);
        ctx.fillRect(pos.x, pos.y, 1.1, 1.1);
      }
    },
    [],
  );

  const renderFrame = useCallback(() => {
    const canvas = canvasRef.current;
    const geometry = geometryRef.current;
    if (!canvas || !geometry || !visibleRef.current || pausedRef.current) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const phase = flowPhase(elapsedRef.current);
    const entrance = Math.min(1, elapsedRef.current / ENTRANCE_SECONDS);
    const pointer = pointerRef.current;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.globalAlpha = entrance;

    for (let i = 0; i < geometry.particleCount; i += 1) {
      let pos = sampleParticlePosition(geometry, i, phase);
      const mix = geometry.colorMix[i] ?? 0;
      if (pointer.active && isFinePointer()) {
        const dx = pos.x - pointer.x;
        const dy = pos.y - pointer.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 80 && dist > 0.001) {
          const force = (1 - dist / 80) * 12;
          pos = {
            x: pos.x + (dx / dist) * force,
            y: pos.y + (dy / dist) * force,
          };
        }
      }
      ctx.fillStyle = particleColor(mix);
      ctx.fillRect(pos.x, pos.y, 1.15, 1.15);
    }
    ctx.globalAlpha = 1;
  }, []);

  const resize = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    const rect = wrap.getBoundingClientRect();
    const mobile = rect.width < 768;
    const dprCap = mobile ? 1.5 : 2;
    const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));

    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext("2d");
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const count = resolveParticleCount(width, mobile);
    geometryRef.current = buildParticleGeometry(width, height, count);

    if (pausedRef.current || reducedMotion) {
      if (ctx && geometryRef.current) drawStatic(ctx, geometryRef.current);
    }
  }, [drawStatic, reducedMotion]);

  useEffect(() => {
    pausedRef.current = paused;
    if (!paused && geometryRef.current) {
      renderFrame();
    }
  }, [paused, renderFrame]);

  useEffect(() => {
    if (!showCanvas) return undefined;

    rafMounted.current = true;
    resize();

    const onResize = () => resize();
    window.addEventListener("resize", onResize);

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        visibleRef.current = Boolean(entry?.isIntersecting);
      },
      { threshold: 0.05 },
    );
    if (wrapRef.current) observer.observe(wrapRef.current);

    const onVisibility = () => {
      visibleRef.current = document.visibilityState === "visible";
    };
    document.addEventListener("visibilitychange", onVisibility);

    const tick = () => {
      if (!rafMounted.current) return;
      const mobile = (wrapRef.current?.clientWidth ?? 0) < 768;
      const frameBudget = mobile ? 1 / 30 : 1 / 60;
      elapsedRef.current += frameBudget;
      if (visibleRef.current && !pausedRef.current) {
        renderFrame();
      }
    };

    gsap.ticker.add(tick);

    return () => {
      rafMounted.current = false;
      gsap.ticker.remove(tick);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
      observer.disconnect();
    };
  }, [resize, renderFrame, showCanvas]);

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isFinePointer()) return;
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    pointerRef.current = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      active: true,
    };
  };

  const onPointerLeave = () => {
    pointerRef.current.active = false;
  };

  return (
    <div
      ref={wrapRef}
      className={`relative poros-dot-grid overflow-hidden ${className ?? ""}`}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
    >
      {showCanvas ? (
        <canvas ref={canvasRef} className="block h-full w-full" aria-hidden />
      ) : (
        <Image
          src="/brand/hero-artwork-fallback.svg"
          alt=""
          fill
          className="object-cover"
          priority
        />
      )}

      <div className="pointer-events-none absolute inset-0" aria-hidden>
        <span className="absolute left-[8%] top-[18%] text-[10px] text-[#b8b4ad]">
          +
        </span>
        <span className="absolute right-[22%] top-[12%] text-[10px] text-[#b8b4ad]">
          +
        </span>
        <span className="absolute bottom-[14%] right-[10%] font-mono text-[10px] tracking-widest text-[#9c9890]">
          FIG.01 / POROS
        </span>
      </div>

      <button
        type="button"
        className="absolute bottom-3 left-3 rounded-full border border-[#ddd9d2] bg-white/90 px-3 py-1 text-xs font-medium backdrop-blur-sm"
        aria-labelledby={labelId}
        onClick={() => setPaused((value) => !value)}
      >
        <span id={labelId} className="sr-only">
          Particle animation
        </span>
        {paused ? "Resume animation" : "Pause animation"}
      </button>
    </div>
  );
};
