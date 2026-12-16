import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

const HOLD_DELAY_MS = 520;
const HOLD_MOVE_TOLERANCE_PX = 9;
const REFERENCE_VISIBLE_MS = 5500;
const CLICK_SUPPRESSION_MS = 500;

export type ReferenceAnchor = {
  x: number;
  y: number;
} | null;

/**
 * Adds a lightweight card reference popover via right-click (without entering edit mode),
 * Option/Alt + click, or a deliberate press-and-hold (520ms).
 * Nested cards own their own actions so ancestor containers ignore descendant events.
 */
export function useReferenceHold(enabled: boolean, _reference: () => void) {
  const [showReference, setShowReference] = useState(false);
  const [anchor, setAnchor] = useState<ReferenceAnchor>(null);
  const press = useRef<{
    pointerId: number;
    x: number;
    y: number;
    timer: number;
    activated: boolean;
  } | null>(null);
  const hideReferenceTimer = useRef<number | null>(null);
  const suppressClickTimer = useRef<number | null>(null);
  const releasePointerListeners = useRef<() => void>(() => {});
  const suppressClick = useRef(false);

  const scheduleAutoHide = useCallback(() => {
    if (hideReferenceTimer.current !== null) window.clearTimeout(hideReferenceTimer.current);
    hideReferenceTimer.current = window.setTimeout(() => {
      setShowReference(false);
      setAnchor(null);
      hideReferenceTimer.current = null;
    }, REFERENCE_VISIBLE_MS);
  }, []);

  const stopTracking = useCallback((hide: boolean) => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
    releasePointerListeners.current();
    releasePointerListeners.current = () => {};
    if (hide) {
      setShowReference(false);
      setAnchor(null);
      if (hideReferenceTimer.current !== null) window.clearTimeout(hideReferenceTimer.current);
      hideReferenceTimer.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      stopTracking(true);
      suppressClick.current = false;
      if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
    }
  }, [enabled, stopTracking]);

  useEffect(() => {
    if (!showReference) return;
    const onOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-card-reference-action]')) return;
      setShowReference(false);
      setAnchor(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowReference(false);
        setAnchor(null);
      }
    };
    window.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [showReference]);

  useEffect(
    () => () => {
      if (press.current) window.clearTimeout(press.current.timer);
      if (hideReferenceTimer.current !== null) window.clearTimeout(hideReferenceTimer.current);
      if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
      releasePointerListeners.current();
    },
    [],
  );

  function computeLocalAnchor(frameEl: HTMLElement, clientX: number, clientY: number): ReferenceAnchor {
    const rect = frameEl.getBoundingClientRect();
    if (!rect.width && !rect.height) return null;
    const menuW = 160;
    const menuH = 84;
    const rawX = clientX - rect.left;
    const rawY = clientY - rect.top;
    return {
      x: Math.max(8, Math.min(rawX, Math.max(8, rect.width - menuW - 8))),
      y: Math.max(8, Math.min(rawY, Math.max(8, rect.height - menuH - 8))),
    };
  }

  function onContextMenu(event: ReactMouseEvent<HTMLElement>) {
    if (!enabled || !(event.target instanceof Element)) return;
    const target = event.target;
    if (target.closest('input, textarea, [contenteditable], [data-editor-only], [data-card-reference-action]')) {
      return;
    }
    if (target.closest('[data-widget-id]') !== event.currentTarget) return;
    const sel = window.getSelection?.()?.toString().trim();
    if (sel) return;

    event.preventDefault();
    event.stopPropagation();
    stopTracking(false);
    setAnchor(computeLocalAnchor(event.currentTarget, event.clientX, event.clientY));
    setShowReference(true);
    scheduleAutoHide();
  }

  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (!enabled || event.isPrimary === false || event.button > 0 || event.altKey || !(event.target instanceof Element))
      return;
    const target = event.target;
    if (
      target.closest(
        'button, a, input, select, textarea, summary, [role="tab"], [role="button"], [role="menuitem"], [data-editor-only], [data-card-reference-action]',
      )
    )
      return;
    if (target.closest('[data-widget-id]') !== event.currentTarget) return;

    stopTracking(true);
    const active = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      timer: 0,
      activated: false,
    };
    press.current = active;
    active.timer = window.setTimeout(() => {
      if (press.current !== active) return;
      active.activated = true;
      setAnchor(null);
      setShowReference(true);
      scheduleAutoHide();
    }, HOLD_DELAY_MS);

    const move = (pointer: PointerEvent) => {
      if (press.current !== active || pointer.pointerId !== active.pointerId) return;
      if (Math.hypot(pointer.clientX - active.x, pointer.clientY - active.y) <= HOLD_MOVE_TOLERANCE_PX) return;
      stopTracking(true);
    };
    const end = (pointer: PointerEvent) => {
      if (press.current !== active || pointer.pointerId !== active.pointerId) return;
      const activated = active.activated;
      stopTracking(pointer.type === 'pointercancel');
      if (pointer.type === 'pointerup' && activated) {
        suppressClick.current = true;
        if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
        suppressClickTimer.current = window.setTimeout(() => {
          suppressClick.current = false;
          suppressClickTimer.current = null;
        }, CLICK_SUPPRESSION_MS);
      }
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    releasePointerListeners.current = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
    };
  }

  function onClickCapture(event: ReactMouseEvent<HTMLElement>) {
    if (event.target instanceof Element && event.target.closest('[data-card-reference-action]')) {
      suppressClick.current = false;
      if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
      return;
    }
    if (enabled && event.altKey && event.button === 0 && event.target instanceof Element) {
      const target = event.target;
      if (
        !target.closest('input, textarea, [contenteditable], [data-editor-only], [data-card-reference-action]') &&
        target.closest('[data-widget-id]') === event.currentTarget
      ) {
        event.preventDefault();
        event.stopPropagation();
        stopTracking(false);
        setAnchor(computeLocalAnchor(event.currentTarget, event.clientX, event.clientY));
        setShowReference(true);
        scheduleAutoHide();
        return;
      }
    }
    if (!enabled || !suppressClick.current) return;
    suppressClick.current = false;
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
    suppressClickTimer.current = null;
    event.preventDefault();
    event.stopPropagation();
  }

  function dismissReference() {
    setShowReference(false);
    setAnchor(null);
    suppressClick.current = false;
    if (hideReferenceTimer.current !== null) window.clearTimeout(hideReferenceTimer.current);
    hideReferenceTimer.current = null;
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
    suppressClickTimer.current = null;
  }

  return { showReference, anchor, onPointerDown, onContextMenu, onClickCapture, dismissReference };
}
