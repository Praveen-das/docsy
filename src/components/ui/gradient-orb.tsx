"use client";

import { memo, useRef, useMemo, useEffect, useState } from "react";

/**
 * Configuration options for the gradient orb.
 * All fields are optional and fall back to sensible defaults.
 */
export type GradientOrbConfig = {
  /** CSS color string for the canvas background. @default "#0a0a0a" */
  background?: string;
  /** Hue rotation in degrees applied to all gradient colors. @default 0 */
  hue?: number;
  /** Constant rotation speed of the orb (radians/sec). @default 0.3 */
  rotationSpeed?: number;
  /** Scale of the noise pattern inside the orb. @default 0.65 */
  noiseScale?: number;
  /** Inner radius of the orb glow (0–1). @default 0.1 */
  innerRadius?: number;
  /** Intensity of the organic liquid wobble/deformation (0–1). @default 0.45 */
  wobbleStrength?: number;
  /** Speed of the fluid wobble undulation. @default 1.2 */
  wobbleSpeed?: number;
  /**
   * Scale factor of the orb relative to the canvas.
   * Lower values (e.g. 0.60–0.70) give generous breathing margin so lobes,
   * outer glow falloff, and hover scaling never clip against the canvas boundaries.
   * @default 0.65
   */
  scaleFactor?: number;
};

const defaults: Required<GradientOrbConfig> = {
  background: "#0a0a0a",
  hue: 0,
  rotationSpeed: 0.3,
  noiseScale: 0.65,
  innerRadius: 0.1,
  wobbleStrength: 0.45,
  wobbleSpeed: 1.2,
  scaleFactor: 0.65,
};

/**
 * GLSL vertex shader — outputs clip-space NDC positions directly and computes
 * hue-rotated palette colors once per vertex instead of per pixel.
 */
const vertexShader = /* glsl */ `
  attribute vec2 position;
  uniform float hue;

  varying vec2 vUv;
  varying vec3 vColor0;
  varying vec3 vColor1;
  varying vec3 vColor2;

  const vec3 baseColor0 = vec3(0.239, 0.353, 1.0);   // blue
  const vec3 baseColor1 = vec3(0.616, 0.0, 1.0);     // purple
  const vec3 baseColor2 = vec3(1.0, 0.373, 0.122);   // orange

  vec3 rgb2yiq(vec3 c) {
    return vec3(
      dot(c, vec3(0.299, 0.587, 0.114)),
      dot(c, vec3(0.596, -0.274, -0.322)),
      dot(c, vec3(0.211, -0.523, 0.312))
    );
  }

  vec3 yiq2rgb(vec3 c) {
    return vec3(
      c.x + 0.956 * c.y + 0.621 * c.z,
      c.x - 0.272 * c.y - 0.647 * c.z,
      c.x - 1.106 * c.y + 1.703 * c.z
    );
  }

  vec3 adjustHue(vec3 color, float hueDeg) {
    float hueRad = radians(hueDeg);
    vec3 yiq = rgb2yiq(color);
    float cosA = cos(hueRad);
    float sinA = sin(hueRad);
    yiq.yz = vec2(yiq.y * cosA - yiq.z * sinA, yiq.y * sinA + yiq.z * cosA);
    return yiq2rgb(yiq);
  }

  void main() {
    vUv = position * 0.5 + 0.5;
    vColor0 = adjustHue(baseColor0, hue);
    vColor1 = adjustHue(baseColor1, hue);
    vColor2 = adjustHue(baseColor2, hue);
    gl_Position = vec4(position, 0.0, 1.0);
  }
`;

/**
 * GLSL fragment shader — renders a glowing orb with three noise-mixed colors,
 * hue rotation, constant rotation, and organic liquid wobbling.
 */
const fragmentShader = /* glsl */ `
  precision highp float;

  uniform float iTime;
  uniform float uNoiseTime;
  uniform vec3 iResolution;
  uniform float rot;
  uniform float noiseScale;
  uniform float innerRadius;
  uniform float wobbleStrength;
  uniform float uScale;
  uniform float uScaleFactor;

  varying vec2 vUv;
  varying vec3 vColor0;
  varying vec3 vColor1;
  varying vec3 vColor2;

  // --- 3D simplex noise (hash-based) ---

  vec3 hash33(vec3 p3) {
    p3 = fract(p3 * vec3(0.1031, 0.11369, 0.13787));
    p3 += dot(p3, p3.yxz + 19.19);
    return -1.0 + 2.0 * fract(vec3(p3.x + p3.y, p3.x + p3.z, p3.y + p3.z) * p3.zyx);
  }

  float snoise3(vec3 p) {
    const float K1 = 0.333333333;
    const float K2 = 0.166666667;
    vec3 i = floor(p + (p.x + p.y + p.z) * K1);
    vec3 d0 = p - (i - (i.x + i.y + i.z) * K2);
    vec3 e = step(vec3(0.0), d0 - d0.yzx);
    vec3 i1 = e * (1.0 - e.zxy);
    vec3 i2 = 1.0 - e.zxy * (1.0 - e);
    vec3 d1 = d0 - (i1 - K2);
    vec3 d2 = d0 - (i2 - K1);
    vec3 d3 = d0 - 0.5;
    vec4 h = max(0.6 - vec4(dot(d0, d0), dot(d1, d1), dot(d2, d2), dot(d3, d3)), 0.0);
    vec4 n = h * h * h * h * vec4(
      dot(d0, hash33(i)),
      dot(d1, hash33(i + i1)),
      dot(d2, hash33(i + i2)),
      dot(d3, hash33(i + 1.0))
    );
    return dot(vec4(31.316), n);
  }

  // Wrap noise Z periodically with a smooth crossfade so coordinates stay bounded forever
  float snoise3Loop(vec2 xy, float z, float period) {
    const float blend = 4.0;
    float n1 = snoise3(vec3(xy, z));
    float start = period - blend;
    if (z > start) {
      float alpha = smoothstep(start, period, z);
      return mix(n1, snoise3(vec3(xy, z - period)), alpha);
    }
    return n1;
  }

  // --- Orb rendering ---

  float light1(float intensity, float attenuation, float dist) {
    return intensity / (1.0 + dist * attenuation);
  }

  float light2(float intensity, float attenuation, float dist) {
    return intensity / (1.0 + dist * dist * attenuation);
  }

  vec4 draw(vec2 uv) {
    // Early-out outside outer/inner smoothstep support to skip noise & trig on empty pixels
    float rawLen = length(uv);
    float maxRadius = 1.18 + 0.65 * wobbleStrength;
    float minRadius = innerRadius * 0.846 - 0.15;
    if (rawLen > maxRadius || rawLen < minRadius) {
      return vec4(0.0);
    }

    float time = iTime;
    float angle = atan(uv.y, uv.x);

    // Multi-harmonic liquid radial wobble (generates organic morphing lobes)
    float radialWobble = sin(angle * 3.0 + time * 1.4) * 0.16
                       + cos(angle * 2.0 - time * 0.9) * 0.14
                       + sin(angle * 5.0 + time * 2.2) * 0.08
                       + cos(angle * 4.0 - time * 1.7) * 0.06;

    // 2D simplex domain warp: coordinates stay bounded via snoise3Loop
    vec2 p = uv * noiseScale;
    vec2 noiseOffset = vec2(
      snoise3Loop(p, uNoiseTime * 0.65, 78.0),
      snoise3Loop(p + vec2(43.12, 17.54), uNoiseTime * 0.65, 78.0)
    ) * (wobbleStrength * 0.45);

    vec2 warpedUv = uv + noiseOffset;
    float len = length(warpedUv);

    // Internal noise field
    float n0 = snoise3Loop(warpedUv * noiseScale, uNoiseTime * 0.5, 60.0) * 0.5 + 0.5;

    // Fluid wobbly boundary radius
    float dynamicRadius = 0.88 + radialWobble * wobbleStrength;
    float dynamicInner = innerRadius * (1.0 + radialWobble * 0.35);

    float r0 = mix(dynamicInner, dynamicRadius, n0 * 0.5 + 0.25);

    float d0 = abs(len - r0);
    float v0 = light1(1.0, 8.0, d0);
    v0 *= smoothstep(r0 * 1.15, r0 * 0.85, len);

    // Swirling chromatic flow
    float cl = cos(atan(warpedUv.y, warpedUv.x) + time * 1.2 + n0 * 2.5) * 0.5 + 0.5;

    // Orbiting chromatic beacon
    float a = time * -0.9;
    vec2 pos = vec2(cos(a), sin(a)) * r0;
    float d = distance(warpedUv, pos);
    float v1 = light2(1.6, 4.0, d);
    v1 *= light1(1.0, 35.0, d0);

    // Smooth organic edge falloffs (no hard circular cutoffs)
    float v2 = smoothstep(dynamicRadius + 0.25, dynamicRadius - 0.12, rawLen + noiseOffset.x * 0.4);
    float v3 = smoothstep(dynamicInner - 0.15, dynamicInner + 0.1, rawLen);

    vec3 col = mix(vColor1, vColor2, cl);
    col = mix(col, vColor0, n0);
    col *= v0 * 0.7;
    col = (col + v1 * 0.85) * v2 * v3;
    col = clamp(col, 0.0, 1.0);

    return vec4(col, max(max(col.r, col.g), col.b));
  }

  void main() {
    vec2 center = iResolution.xy * 0.5;
    float size = min(iResolution.x, iResolution.y);

    // Fit coordinate space using scaleFactor: prevents canvas rectangle edge clipping
    float safeScaleFactor = max(uScaleFactor, 0.1);
    vec2 uv = ((vUv * iResolution.xy - center) / (size * safeScaleFactor)) * 2.0;

    // Procedural blob scale without CSS transforms:
    // Dividing uv expands the rendered blob outwards organically
    float sFactor = max(uScale, 0.001);
    uv = uv / sFactor;

    float s = sin(rot);
    float c = cos(rot);
    uv = vec2(c * uv.x - s * uv.y, s * uv.x + c * uv.y);

    gl_FragColor = draw(uv);
  }
`;

const TRIG_PERIOD = Math.PI * 20;
const NOISE_PERIOD = 120;
const TWO_PI = Math.PI * 2;
const FULLSCREEN_TRIANGLE = new Float32Array([-1, -1, 3, -1, -1, 3]);

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export interface GradientOrbProps {
  config?: GradientOrbConfig;
  className?: string;
  /** Target orb scale animated internally via damped spring */
  scale?: number;
  /** Or pass isHovered directly to animate between 1.0 and 1.15 */
  isHovered?: boolean;
  /** Optional spring physics overrides */
  springConfig?: { tension?: number; friction?: number; precision?: number };
}

/**
 * Glowing shader orb with noise-based 3-color mixing, YIQ hue rotation,
 * constant rotation, and damped-spring expansion — rendered directly via WebGL
 * on a single fullscreen triangle with explicit resource disposal on unmount.
 */
export const GradientOrb = memo(function GradientOrb({
  config: configOverrides,
  className = "",
  scale: targetScale,
  isHovered = false,
  springConfig,
}: GradientOrbProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mounted, setMounted] = useState(false);

  const configKey = JSON.stringify(configOverrides);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const config = useMemo(() => ({ ...defaults, ...configOverrides }), [configKey]);
  const desiredScale = targetScale ?? (isHovered ? 1.15 : 1.0);
  const tension = springConfig?.tension ?? 260;
  const friction = springConfig?.friction ?? 16;
  const precision = springConfig?.precision ?? 0.001;

  const stateRef = useRef({
    config,
    desiredScale,
    tension,
    friction,
    precision,
    isVisible: true,
    reducedMotion: false,
    scheduleDraw: null as (() => void) | null,
  });

  stateRef.current.config = config;
  stateRef.current.desiredScale = desiredScale;
  stateRef.current.tension = tension;
  stateRef.current.friction = friction;
  stateRef.current.precision = precision;

  useEffect(() => {
    setMounted(true);
  }, []);

  // Trigger an on-demand draw when props update while paused (offscreen or reduced-motion)
  useEffect(() => {
    stateRef.current.scheduleDraw?.();
  }, [config, desiredScale]);

  useEffect(() => {
    if (!mounted) return;
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const gl = canvas.getContext("webgl", {
      antialias: false,
      alpha: true,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl) return;

    const vs = compileShader(gl, gl.VERTEX_SHADER, vertexShader);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentShader);
    const program = vs && fs ? gl.createProgram() : null;
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return;
    }

    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return;
    }

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, FULLSCREEN_TRIANGLE, gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(program, "position");
    const uLoc = {
      hue: gl.getUniformLocation(program, "hue"),
      iTime: gl.getUniformLocation(program, "iTime"),
      uNoiseTime: gl.getUniformLocation(program, "uNoiseTime"),
      iResolution: gl.getUniformLocation(program, "iResolution"),
      rot: gl.getUniformLocation(program, "rot"),
      noiseScale: gl.getUniformLocation(program, "noiseScale"),
      innerRadius: gl.getUniformLocation(program, "innerRadius"),
      wobbleStrength: gl.getUniformLocation(program, "wobbleStrength"),
      uScale: gl.getUniformLocation(program, "uScale"),
      uScaleFactor: gl.getUniformLocation(program, "uScaleFactor"),
    };

    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.clearColor(0, 0, 0, 0);

    let disposed = false;
    let rafId: number | null = null;
    let lastTimeMs: number | null = null;
    let rot = 0;
    let trigTime = 1.0;
    let noiseTime = 1.0;
    let currentScale = stateRef.current.desiredScale;
    let velocity = 0;
    let width = Math.max(1, container.clientWidth);
    let height = Math.max(1, container.clientHeight);
    let dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 1.5);

    const syncCanvasSize = () => {
      dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 1.5);
      const pxW = Math.max(1, Math.round(width * dpr));
      const pxH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      gl.viewport(0, 0, pxW, pxH);
    };

    const drawFrame = (dt: number) => {
      const s = stateRef.current;
      const cfg = s.config;

      if (s.reducedMotion) {
        currentScale = s.desiredScale;
        velocity = 0;
      } else if (dt > 0) {
        rot = (rot + dt * cfg.rotationSpeed) % TWO_PI;
        const wobbleDelta = dt * cfg.wobbleSpeed;
        trigTime = (trigTime + wobbleDelta) % TRIG_PERIOD;
        noiseTime = (noiseTime + wobbleDelta) % NOISE_PERIOD;

        // Sub-stepped spring integration for stability under high tension
        const steps = Math.max(1, Math.ceil(dt / 0.008));
        const subDt = dt / steps;
        for (let i = 0; i < steps; i++) {
          const force = -s.tension * (currentScale - s.desiredScale) - s.friction * velocity;
          velocity += force * subDt;
          currentScale += velocity * subDt;
        }
        if (Math.abs(currentScale - s.desiredScale) < s.precision && Math.abs(velocity) < s.precision) {
          currentScale = s.desiredScale;
          velocity = 0;
        }
      }

      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uLoc.hue, cfg.hue);
      gl.uniform1f(uLoc.iTime, trigTime);
      gl.uniform1f(uLoc.uNoiseTime, noiseTime);
      gl.uniform3f(uLoc.iResolution, canvas.width, canvas.height, width / height);
      gl.uniform1f(uLoc.rot, rot);
      gl.uniform1f(uLoc.noiseScale, cfg.noiseScale);
      gl.uniform1f(uLoc.innerRadius, cfg.innerRadius);
      gl.uniform1f(uLoc.wobbleStrength, s.reducedMotion ? cfg.wobbleStrength * 0.3 : cfg.wobbleStrength);
      gl.uniform1f(uLoc.uScale, currentScale);
      gl.uniform1f(uLoc.uScaleFactor, cfg.scaleFactor);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const tick = (nowMs: number) => {
      if (disposed) return;
      rafId = null;

      if (lastTimeMs === null) lastTimeMs = nowMs;
      const dt = Math.min(Math.max((nowMs - lastTimeMs) / 1000, 0), 0.05);
      lastTimeMs = nowMs;

      drawFrame(dt);

      if (stateRef.current.isVisible && !stateRef.current.reducedMotion) {
        rafId = requestAnimationFrame(tick);
      } else {
        lastTimeMs = null;
      }
    };

    const scheduleDraw = () => {
      if (disposed || rafId !== null) return;
      rafId = requestAnimationFrame(tick);
    };
    stateRef.current.scheduleDraw = scheduleDraw;

    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    stateRef.current.reducedMotion = mql.matches;
    const onMotionChange = (e: MediaQueryListEvent) => {
      stateRef.current.reducedMotion = e.matches;
      lastTimeMs = null;
      scheduleDraw();
    };
    mql.addEventListener("change", onMotionChange);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(([entry]) => {
        if (!entry) return;
        width = Math.max(1, entry.contentRect.width);
        height = Math.max(1, entry.contentRect.height);
        syncCanvasSize();
        drawFrame(0);
      });
      resizeObserver.observe(container);
    }

    let intersectionObserver: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      intersectionObserver = new IntersectionObserver(
        ([entry]) => {
          stateRef.current.isVisible = entry.isIntersecting;
          if (entry.isIntersecting) {
            lastTimeMs = null;
            scheduleDraw();
          } else if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
            lastTimeMs = null;
          }
        },
        { threshold: 0.05 },
      );
      intersectionObserver.observe(container);
    }

    syncCanvasSize();
    drawFrame(0);
    if (stateRef.current.isVisible && !stateRef.current.reducedMotion) {
      scheduleDraw();
    }

    return () => {
      disposed = true;
      stateRef.current.scheduleDraw = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      mql.removeEventListener("change", onMotionChange);
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      if (buffer) gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!canvas.isConnected) {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    };
  }, [mounted]);

  const isTransparent = config.background === "transparent";

  if (!mounted) {
    return (
      <div
        className={`w-full h-full ${className}`}
        style={{ background: isTransparent ? undefined : config.background }}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      className={`w-full h-full ${className}`}
      style={{ background: isTransparent ? undefined : config.background, contain: "strict" }}
    >
      <canvas ref={canvasRef} className="block w-full h-full" />
    </div>
  );
});
