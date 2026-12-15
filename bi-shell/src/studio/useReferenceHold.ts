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
const REFERENCE_VISIBLE_MS = 4500;
const CLICK_SUPPRESSION_MS = 500;

/**
 * Adds a temporary card reference action after a deliberate press-and-hold.
 * The card owns the action, so nested cards ignore pointer events that started
 * in one of their descendants.
 */
export function useReferenceHold(enabled: boolean, reference: () => void) {
  const [showReference, setShowReference] = useState(false);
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

  const stopTracking = useCallback((hide: boolean) => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
    releasePointerListeners.current();
    releasePointerListeners.current = () => {};
    if (hide) {
      setShowReference(false);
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

  useEffect(
    () => () => {
      if (press.current) window.clearTimeout(press.current.timer);
      if (hideReferenceTimer.current !== null) window.clearTimeout(hideReferenceTimer.current);
      if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
      releasePointerListeners.current();
    },
    [],
  );

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!enabled || event.isPrimary === false || event.button > 0 || !(event.target instanceof Element)) return;
    const target = event.target;
    if (target.closest('[data-editor-only], [data-card-reference-action]')) return;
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
      setShowReference(true);
      hideReferenceTimer.current = window.setTimeout(() => {
        setShowReference(false);
        hideReferenceTimer.current = null;
      }, REFERENCE_VISIBLE_MS);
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

  function onClickCapture(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest('[data-card-reference-action]')) {
      suppressClick.current = false;
      if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = null;
      return;
    }
    if (!enabled || !suppressClick.current)
      return;
    suppressClick.current = false;
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
    suppressClickTimer.current = null;
    event.preventDefault();
    event.stopPropagation();
  }

  function dismissReference() {
    setShowReference(false);
    suppressClick.current = false;
    if (hideReferenceTimer.current !== null) window.clearTimeout(hideReferenceTimer.current);
    hideReferenceTimer.current = null;
    if (suppressClickTimer.current !== null) window.clearTimeout(suppressClickTimer.current);
    suppressClickTimer.current = null;
  }

  return { showReference, onPointerDown, onClickCapture, dismissReference };
}
