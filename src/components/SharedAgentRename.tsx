import { FC, KeyboardEvent, useEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";

interface Props {
  /** The name shown now. */
  name: string;
  /** The PC's own computer name: what an empty name goes back to. */
  original?: string;
  /** Saves the new name ("" = back to {@link original}). Resolves true when saved. */
  onSave: (name: string) => Promise<boolean>;
  onDone: () => void;
  /** Max characters. */
  max?: number;
}

/**
 * Renames a PC in place of its title: Enter or the tick saves, Escape or the
 * cross cancels. An empty name goes back to the PC's own computer name.
 */
export const PcRenameField: FC<Props> = ({ name, original, onSave, onDone, max = 60 }) => {
  const [value, setValue] = useState(name);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const save = async () => {
    const next = value.trim();
    if (next === name) {
      onDone();
      return;
    }
    setSaving(true);
    const ok = await onSave(next);
    setSaving(false);
    if (ok) onDone();
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDone();
    }
  };

  return (
    <span className="sa-rename">
      <input
        ref={input}
        className="input sa-rename-input"
        value={value}
        maxLength={max}
        placeholder={original || "PC name"}
        aria-label="PC name"
        title={original ? `Leave empty to use its own name, ${original}` : undefined}
        disabled={saving}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={onKey}
      />
      <button
        type="button"
        className="btn btn-secondary btn-small sa-ghost sa-icon-btn"
        aria-label="Save name"
        title="Save (Enter)"
        disabled={saving}
        onClick={() => void save()}
      >
        <Check size={13} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-small sa-ghost sa-icon-btn"
        aria-label="Cancel renaming"
        title="Cancel (Esc)"
        disabled={saving}
        onClick={onDone}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </span>
  );
};
