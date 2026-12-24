import { useEffect, useRef, useState } from "react";
import type { Mood } from "../../shared/types";

export type MargaretExpression =
  | "neutral"
  | "happy"
  | "confused"
  | "hesitant"
  | "comfortable"
  | "concerned";

const MOOD_TO_EXPRESSION: Record<Mood, MargaretExpression> = {
  neutral: "neutral",
  calm: "neutral",
  happy: "happy",
  comfortable: "comfortable",
  confused: "confused",
  hesitant: "hesitant",
  guarded: "hesitant",
  embarrassed: "hesitant",
  concerned: "concerned",
  anxious: "concerned",
  upset: "concerned",
  distressed: "concerned",
};

const EXPRESSION_LABELS: Record<MargaretExpression, string> = {
  neutral: "Calm",
  happy: "Warm",
  confused: "Uncertain",
  hesitant: "Hesitant",
  comfortable: "At ease",
  concerned: "Concerned",
};

export function resolveMargaretExpression(mood: string | undefined): MargaretExpression {
  if (!mood) return "neutral";
  const normalized = mood.trim().toLowerCase() as Mood;
  return MOOD_TO_EXPRESSION[normalized] ?? "neutral";
}

export function getExpressionImagePath(expression: MargaretExpression): string {
  return `/images/margaret/${expression}.png`;
}

interface MargaretAvatarProps {
  mood?: string;
  size?: "sm" | "lg";
  className?: string;
}

export function MargaretAvatar({ mood, size = "lg", className = "" }: MargaretAvatarProps) {
  const expression = resolveMargaretExpression(mood);
  const nextSrc = getExpressionImagePath(expression);

  const [activeSrc, setActiveSrc] = useState(nextSrc);
  const [fadingSrc, setFadingSrc] = useState<string | null>(null);
  const prevSrcRef = useRef(nextSrc);

  useEffect(() => {
    if (nextSrc === prevSrcRef.current) return;
    const previous = prevSrcRef.current;
    prevSrcRef.current = nextSrc;
    setFadingSrc(previous);
    setActiveSrc(nextSrc);

    const timer = window.setTimeout(() => {
      setFadingSrc(null);
    }, 320);

    return () => window.clearTimeout(timer);
  }, [nextSrc]);

  const sizeClasses =
    size === "sm"
      ? "h-16 w-16 rounded-xl"
      : "aspect-square w-full max-w-[240px] sm:max-w-[270px] rounded-2xl";

  return (
    <div
      className={`relative overflow-hidden bg-stone-100 ${sizeClasses} ${className}`}
      aria-label={`Margaret expression: ${EXPRESSION_LABELS[expression]}`}
    >
      {fadingSrc && (
        <img
          src={fadingSrc}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 h-full w-full object-contain transition-opacity duration-300 opacity-0"
        />
      )}
      <img
        key={activeSrc}
        src={activeSrc}
        alt={`Margaret (${EXPRESSION_LABELS[expression]})`}
        onError={(e) => {
          const img = e.currentTarget;
          if (!img.src.endsWith("/images/margaret/neutral.png")) {
            img.src = "/images/margaret/neutral.png";
          }
        }}
        className="relative h-full w-full object-contain transition-opacity duration-300 opacity-100"
      />
    </div>
  );
}
