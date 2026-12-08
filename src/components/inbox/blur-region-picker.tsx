"use client";

import { useCallback, useRef, useState } from "react";
import { X } from "lucide-react";
import type { NormalizedBox } from "@/lib/media/blur-image";

/**
 * Manual blur-region selection (AI automation batch, Feature 1 —
 * privacy-blur fallback).
 *
 * When auto-locate finds no number (or the blur can't be verified),
 * the agent draws rectangles over the number instead. Drag on the
 * image to draw a box; each box gets an × to remove it. Boxes are
 * stored in normalized 0–1000 coordinates so they survive zoom and
 * map straight onto the full-resolution image at download time.
 *
 * The wrapper hugs the image exactly (`relative mx-auto w-fit`), so
 * pointer coordinates relative to the overlay ARE image coordinates
 * — no measuring of the displayed image is needed.
 */

interface DraftBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function toNormalized(
  clientX: number,
  clientY: number,
  rect: DOMRect,
): { x: number; y: number } {
  return {
    x: Math.min(1000, Math.max(0, ((clientX - rect.left) / rect.width) * 1000)),
    y: Math.min(1000, Math.max(0, ((clientY - rect.top) / rect.height) * 1000)),
  };
}

function draftToBox(draft: DraftBox): NormalizedBox | null {
  const x_min = Math.min(draft.x0, draft.x1);
  const x_max = Math.max(draft.x0, draft.x1);
  const y_min = Math.min(draft.y0, draft.y1);
  const y_max = Math.max(draft.y0, draft.y1);
  // A sliver is a mis-drag, not a region — ignore it.
  if (x_max - x_min < 10 || y_max - y_min < 10) return null;
  return {
    x_min: Math.round(x_min),
    y_min: Math.round(y_min),
    x_max: Math.round(x_max),
    y_max: Math.round(y_max),
  };
}

export function BlurRegionPicker({
  src,
  alt,
  zoomed,
  boxes,
  onBoxesChange,
  onToggleZoom,
}: {
  src: string;
  alt: string;
  zoomed: boolean;
  boxes: NormalizedBox[];
  onBoxesChange: (boxes: NormalizedBox[]) => void;
  onToggleZoom: () => void;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<DraftBox | null>(null);

  const pointerPos = useCallback((e: React.PointerEvent) => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return toNormalized(e.clientX, e.clientY, rect);
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    // A click (no drag) on the image still toggles zoom when there
    // is no drag — but in blur mode a click starts a region, so zoom
    // is only on the toolbar button while selecting.
    if (e.button !== 0) return;
    const pos = pointerPos(e);
    if (!pos) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDraft({ x0: pos.x, y0: pos.y, x1: pos.x, y1: pos.y });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!draft) return;
    const pos = pointerPos(e);
    if (!pos) return;
    setDraft({ ...draft, x1: pos.x, y1: pos.y });
  };

  const onPointerUp = () => {
    if (!draft) return;
    const box = draftToBox(draft);
    setDraft(null);
    if (box) onBoxesChange([...boxes, box]);
  };

  const removeBox = (index: number) => {
    onBoxesChange(boxes.filter((_, i) => i !== index));
  };

  const renderBox = (box: NormalizedBox, key: string | number) => (
    <div
      key={key}
      className="absolute rounded-sm border-2 border-dashed border-[#00A884] bg-[#00A884]/25"
      style={{
        left: `${box.x_min / 10}%`,
        top: `${box.y_min / 10}%`,
        width: `${(box.x_max - box.x_min) / 10}%`,
        height: `${(box.y_max - box.y_min) / 10}%`,
      }}
    />
  );

  return (
    <div className="relative mx-auto w-fit select-none">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt}
        onClick={onToggleZoom}
        draggable={false}
        className={
          zoomed
            ? "block max-w-none cursor-zoom-out rounded-lg"
            : "mx-auto block max-h-[75vh] max-w-full cursor-zoom-in rounded-lg object-contain"
        }
      />
      <div
        ref={overlayRef}
        role="application"
        aria-label="Draw rectangles over the phone number to blur"
        className="absolute inset-0 cursor-crosshair touch-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setDraft(null)}
      >
        {boxes.map((box, i) => (
          <div key={i}>
            {renderBox(box, i)}
            <button
              type="button"
              aria-label="Remove this blur region"
              onClick={(e) => {
                e.stopPropagation();
                removeBox(i);
              }}
              className="absolute flex h-5 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-[#00A884] text-white shadow"
              style={{
                left: `${box.x_max / 10}%`,
                top: `${box.y_min / 10}%`,
              }}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        {draft && draftToBox(draft) && renderBox(draftToBox(draft)!, "draft")}
      </div>
    </div>
  );
}
