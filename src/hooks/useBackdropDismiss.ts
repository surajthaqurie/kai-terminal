import { useRef, type MouseEvent, type PointerEvent } from "react";

/**
 * Props for a modal backdrop that closes on a click outside the dialog, but only
 * when the press ALSO started on the backdrop. Dragging or resizing a dialog,
 * or selecting text in it, and letting go outside therefore never closes it.
 *
 *   <div className="modal-backdrop" {...useBackdropDismiss(onClose)}>
 */
export function useBackdropDismiss(onClose: () => void) {
  const pressedBackdrop = useRef(false);
  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      pressedBackdrop.current = e.target === e.currentTarget;
    },
    onClick: (e: MouseEvent<HTMLElement>) => {
      const dismiss = pressedBackdrop.current && e.target === e.currentTarget;
      pressedBackdrop.current = false;
      if (dismiss) onClose();
    },
  };
}
