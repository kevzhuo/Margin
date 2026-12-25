import { useEffect, useRef, useState, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import { useStore } from "../state/store";
import { prefersReducedMotion } from "./usePresence";

/** How far a press has to move to drag the tab rather than click it. */
const DRAG_THRESHOLD = 4;
/** The most a dragged tab scrolls the strip in one frame. */
const SCROLL_MAX = 12;
const SETTLE_MS = 140;

interface Press {
  id: number;
  startX: number;
  startScroll: number;
  /** Where the pointer is now. */
  x: number;
  /** Whether it has moved far enough to be a drag. */
  moved: boolean;
}

interface Drag {
  id: number;
  /** The place in the strip the tab came from, and the one it would drop into. */
  from: number;
  to: number;
  /** How far the tab is from the place it came from. */
  offset: number;
  /** The distance from one place to the next: tabs are all the same width. */
  step: number;
}

/**
 * Dragging a tab along the strip to change the order. The tab follows the
 * pointer and the others make room for it; the order changes when it's
 * dropped, and Escape puts it back. Past an end of the strip it scrolls.
 */
export function useTabDrag() {
  const stripRef = useRef<HTMLElement>(null);
  const press = useRef<Press | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  /** The drag as it is now, or null if its tab has closed meanwhile. */
  const measure = (): Drag | null => {
    const strip = stripRef.current;
    if (!strip || !press.current) return null;
    const { id, x, startX, startScroll } = press.current;
    const from = useStore.getState().tabs.findIndex((t) => t.id === id);
    if (from < 0) return null;
    const [first, second] = strip.children as HTMLCollectionOf<HTMLElement>;
    const step = second.offsetLeft - first.offsetLeft;
    const last = strip.children.length - 1;
    const offset = Math.min((last - from) * step, Math.max(-from * step, x - startX + strip.scrollLeft - startScroll));
    return { id, from, to: from + Math.round(offset / step), offset, step };
  };

  /** Let go of the tab: into its new place, or back where it came from. */
  const release = (drop: boolean) => {
    const strip = stripRef.current;
    const last = press.current?.moved ? measure() : null;
    press.current = null;
    if (!strip || !last) return setDrag(null);
    const { scrollLeft } = strip;
    const place = drop ? last.to : last.from;
    flushSync(() => {
      setDrag(null);
      if (place !== last.from) useStore.getState().moveTab(last.id, place);
    });
    // A new order brings the tab in front into view. Here, stay with the tab that was dropped.
    strip.scrollLeft = scrollLeft;
    const left = last.offset - (place - last.from) * last.step;
    strip.children[place].animate({ transform: [`translateX(${left}px)`, "none"], zIndex: [1, 1] }, { duration: prefersReducedMotion() ? 0 : SETTLE_MS, easing: "ease-out" });
  };

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const scroll = () => {
      frame = requestAnimationFrame(scroll);
      const strip = stripRef.current;
      const now = measure();
      if (!strip || !now) return release(false);
      const left = now.from * now.step + now.offset - strip.scrollLeft;
      const past = Math.min(left, 0) || Math.max(left + strip.children[now.from].clientWidth - strip.clientWidth, 0);
      const before = strip.scrollLeft;
      strip.scrollLeft += Math.min(SCROLL_MAX, Math.max(-SCROLL_MAX, past));
      if (strip.scrollLeft !== before) setDrag(measure());
    };
    let frame = requestAnimationFrame(scroll);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      release(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown, true);
    };
    // The functions above read refs and the store, so those of any render do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging]);

  return {
    stripRef,
    /** The id of the tab being dragged. */
    dragged: drag?.id,
    /** How far from its place to draw the tab at `i`. */
    shift(i: number): number {
      if (!drag) return 0;
      const { from, to, offset, step } = drag;
      if (i === from) return offset;
      if (i > from && i <= to) return -step;
      return i < from && i >= to ? step : 0;
    },
    /** Start here on a press: it's a drag once the pointer moves far enough. */
    onTabPointerDown(e: PointerEvent, id: number) {
      if (e.button !== 0 || !stripRef.current) return;
      press.current = { id, startX: e.clientX, startScroll: stripRef.current.scrollLeft, x: e.clientX, moved: false };
    },
    stripHandlers: {
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const now = press.current;
        if (!now) return;
        // The button was let go outside the strip, before this became a drag.
        if (!e.buttons) return release(false);
        now.x = e.clientX;
        if (!now.moved) {
          if (Math.abs(now.x - now.startX) < DRAG_THRESHOLD) return;
          now.moved = true;
          // Follow the pointer anywhere. The click that ends the drag comes to the strip too, so it doesn't select the tab.
          e.currentTarget.setPointerCapture(e.pointerId);
        }
        setDrag(measure());
      },
      onPointerUp: () => press.current && release(true),
      onPointerCancel: () => press.current && release(false),
    },
  };
}
