import { useEffect, useRef, type PointerEvent } from "react";
import { useVuLevels } from "../hooks/useVuLevels";
import { layerBounds, hitTest } from "../screens/geometry";
import { ScreenRenderer, simulatedAudio } from "../screens/render";
import { SCREEN_H, SCREEN_W, isAnimated, type FootswitchState, type Layer, type ScreenPack } from "../screens/types";

export type PreviewAudio = "sim" | "live" | "silent";

interface Props {
  pack: ScreenPack;
  audio: PreviewAudio;
  playing: boolean;
  pedalboard: string;
  snapshot: string;
  footswitches: FootswitchState[];
  selectedLayerId: string | null;
  onSelectLayer?: (id: string | null) => void;
  /** Drag-to-move: called with the new x/y for the selected layer. */
  onMoveLayer?: (id: string, x: number, y: number) => void;
}

const SCALE = 2; // backing store pixels per LCD pixel, for crisp phone screens

/** Live 320×240 preview of a screen pack, as the pedal LCD would draw it. */
export function ScreenPreview({
  pack,
  audio,
  playing,
  pedalboard,
  snapshot,
  footswitches,
  selectedLayerId,
  onSelectLayer,
  onMoveLayer,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<ScreenRenderer | null>(null);
  const live = useVuLevels(audio === "live");

  // Latest props for the animation loop without restarting it every render.
  const latest = useRef({ pack, audio, playing, pedalboard, snapshot, footswitches, selectedLayerId, live });
  latest.current = { pack, audio, playing, pedalboard, snapshot, footswitches, selectedLayerId, live };

  if (!rendererRef.current) rendererRef.current = new ScreenRenderer(pack);
  rendererRef.current.setPack(pack);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    let raf = 0;
    let t = 0;
    let lastWall = performance.now();
    let lastDraw = 0;
    let slow = 0;

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const p = latest.current;
      const dtWall = Math.min(0.1, (now - lastWall) / 1000);
      lastWall = now;
      const animated = isAnimated(p.pack);
      if (p.playing && animated) t += dtWall;
      // Static screens: a still at t = 0, redrawn a few times a second so edits show.
      const fps = animated ? Math.min(30, Math.max(5, p.pack.fps ?? 15)) : 8;
      // Throttle to the pack's fps so the preview matches the pedal's pacing.
      if ((p.playing || !animated) && now - lastDraw < 1000 / fps - 2) return;
      lastDraw = now;

      let a = { in: 0, out: 0, onset: 0 };
      if (!animated) {
        t = 0;
        rendererRef.current!.reset();
      } else if (p.audio === "sim") a = simulatedAudio(t);
      else if (p.audio === "live") {
        const lin = Math.max(p.live.inL, p.live.inR);
        const lout = Math.max(p.live.outL, p.live.outR);
        slow += (lin - slow) * Math.min(1, dtWall * 6);
        a = { in: lin, out: lout, onset: Math.min(1, Math.max(0, (lin - slow) * 4)) };
      }

      ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
      rendererRef.current!.frame(ctx, {
        t,
        audio: a,
        data: { pedalboard: p.pedalboard, snapshot: p.snapshot, footswitches: p.footswitches },
      });

      const sel = p.selectedLayerId ? p.pack.layers.find((l) => l.id === p.selectedLayerId) : null;
      if (sel) {
        const b = layerBounds(sel);
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.shadowBlur = 0;
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = "#3dd68c";
        ctx.lineWidth = 1;
        ctx.strokeRect(b.x - 1.5, b.y - 1.5, b.w + 3, b.h + 3);
        ctx.restore();
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Restart animation state when switching packs.
  useEffect(() => {
    rendererRef.current?.reset();
  }, [pack.id]);

  const drag = useRef<{ id: string; dx: number; dy: number } | null>(null);

  const toScreen = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * SCREEN_W,
      y: ((e.clientY - r.top) / r.height) * SCREEN_H,
    };
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!onSelectLayer) return;
    const pt = toScreen(e);
    const hit: Layer | null = hitTest(pack.layers, pt.x, pt.y);
    onSelectLayer(hit?.id ?? null);
    if (hit && onMoveLayer) {
      drag.current = { id: hit.id, dx: pt.x - hit.x, dy: pt.y - hit.y };
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drag.current || !onMoveLayer) return;
    const pt = toScreen(e);
    onMoveLayer(drag.current.id, Math.round(pt.x - drag.current.dx), Math.round(pt.y - drag.current.dy));
  };

  const endDrag = () => {
    drag.current = null;
  };

  return (
    <canvas
      ref={canvasRef}
      className="screen-preview"
      width={SCREEN_W * SCALE}
      height={SCREEN_H * SCALE}
      aria-label={`Preview of ${pack.name} at 320 by 240`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    />
  );
}
