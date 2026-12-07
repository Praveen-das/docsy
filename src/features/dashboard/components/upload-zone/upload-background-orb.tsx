"use client";

import React from "react";
import { GradientOrb, type GradientOrbConfig } from "@/components/ui/gradient-orb";

const ORB_CONFIG: GradientOrbConfig = {
  background: "transparent",
  hue: 0,
  rotationSpeed: 0.35,
  noiseScale: 0.8,
  innerRadius: 0.45,
  wobbleStrength: 0.12,
  wobbleSpeed: 0.8,
  scaleFactor: 0.9,
};

const ORB_SPRING = {
  tension: 50,
  friction: 10,
  precision: 0.001,
};

export interface UploadBackgroundOrbProps {
  mousePos: { x: number; y: number };
  isHovered: boolean;
  isDragging: boolean;
}

export function UploadBackgroundOrb({ mousePos, isHovered, isDragging }: UploadBackgroundOrbProps) {
  const targetScale = isDragging ? 1.25 : isHovered ? 1.16 : 1.08;

  return (
    <div
      aria-hidden="true"
      style={{
        transform: `translate3d(${mousePos.x * 0.3}px, ${mousePos.y * 0.3}px, 0)`,
        transition: "transform 0.5s cubic-bezier(0.16, 1, 0.3, 1)",
        willChange: isHovered ? "transform" : "auto",
      }}
      className="absolute -inset-10 sm:-inset-20 lg:-inset-24 pointer-events-none z-0 overflow-hidden flex items-center justify-center opacity-90"
    >
      <GradientOrb config={ORB_CONFIG} scale={targetScale} springConfig={ORB_SPRING} className="w-full h-full" />
    </div>
  );
}
