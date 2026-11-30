import { FC, ReactNode, useEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";

interface MenuProps {
  /** Names the button for screen readers, e.g. "More for Office-PC". */
  label: string;
  /** The items; call `close` after an item has done its job. */
  children: (close: () => void) => ReactNode;
  /** Called when the menu closes, so a half-done "confirm" step can be undone. */
  onClose?: () => void;
}

/**
 * The "⋯" menu that keeps rarely used actions (disconnect, remove, leave…) out
 * of the way. Closes on Escape, on a click outside, or when an item asks it to.
 */
export const SharedAgentMenu: FC<MenuProps> = ({ label, children, onClose }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpen(false);
      closeRef.current?.();
    };
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    onClose?.();
  };

  return (
    <div className="sa-menu" ref={ref}>
      <button
        type="button"
        className="btn btn-secondary btn-small sa-icon-btn sa-ghost"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else setOpen(true);
        }}
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="sa-menu-pop" role="menu" aria-label={label}>
          {children(close)}
        </div>
      )}
    </div>
  );
};

interface ItemProps {
  onClick: () => void;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

export const MenuItem: FC<ItemProps> = ({
  onClick,
  children,
  danger,
  disabled,
  title,
  ariaLabel,
}) => (
  <button
    type="button"
    role="menuitem"
    className={`sa-menu-item${danger ? " sa-danger" : ""}`}
    onClick={onClick}
    disabled={disabled}
    title={title}
    aria-label={ariaLabel}
  >
    {children}
  </button>
);

export const MenuDivider: FC = () => <hr className="sa-menu-sep" />;
