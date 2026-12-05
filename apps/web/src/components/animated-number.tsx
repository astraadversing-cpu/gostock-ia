"use client";

import { useEffect, useRef, useState } from "react";

/**
 * A money value that moves: when it changes it counts from the old value to the new one and glows
 * green (up) or red (down). Only real changes animate; the first render shows the value as is.
 */
export function AnimatedNumber({ value, format, className = "" }: { value: number; format: (v: number) => string; className?: string }) {
  const [shown, setShown] = useState(value);
  const [dir, setDir] = useState<"up" | "down" | null>(null);
  const from = useRef(value);
  const raf = useRef<number | null>(null);

  useEffect(() => {
    const start = from.current;
    if (Math.abs(value - start) < 0.000001) return;
    const reduce = typeof document !== "undefined" && (document.documentElement.dataset.motion === "off" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    setDir(value > start ? "up" : "down");
    if (reduce) {
      setShown(value);
      from.current = value;
    } else {
      const t0 = performance.now();
      const dur = 900;
      const step = (t: number) => {
        const k = Math.min(1, (t - t0) / dur);
        const e = 1 - Math.pow(1 - k, 3);
        setShown(start + (value - start) * e);
        if (k < 1) raf.current = requestAnimationFrame(step);
        else from.current = value;
      };
      if (raf.current) cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(step);
    }
    const t = setTimeout(() => setDir(null), 1600);
    return () => {
      clearTimeout(t);
      if (raf.current) cancelAnimationFrame(raf.current);
      from.current = value;
    };
  }, [value]);

  return (
    <span
      className={`${className} transition-[color,text-shadow] duration-700 ${dir === "up" ? "text-[#1fd17a] [text-shadow:0_0_18px_rgba(31,209,122,0.55)]" : dir === "down" ? "text-[#ff6b7a] [text-shadow:0_0_18px_rgba(255,107,122,0.45)]" : ""}`}
    >
      {format(shown)}
    </span>
  );
}
