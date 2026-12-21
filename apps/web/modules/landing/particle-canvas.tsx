"use client";

import { Pause, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { mountPassage } from "@/lib/hero/animation";

export function ParticleCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const engine = useRef<ReturnType<typeof mountPassage>>(undefined);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const passage = mountPassage(ref.current!);
    engine.current = passage;
    return () => passage?.dispose();
  }, []);
  const label = paused ? "Play animation" : "Pause animation";
  return (
    <>
      <canvas ref={ref} aria-hidden="true" />
      <button
        className="motion-control"
        type="button"
        aria-label={label}
        title={label}
        onClick={() => {
          engine.current?.pause(!paused);
          setPaused(!paused);
        }}
      >
        {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
      </button>
    </>
  );
}
