"use client";

interface GraphToolbarProps {
  isDirty: boolean;
  saved: boolean;
  selectionLabel: string;
  onAddDrive(): void;
  onDeleteSelection(): void;
  onSave(): void;
}

/** The graph's own actions, floating over the canvas so the page header stays the same as everywhere else. */
export default function GraphToolbar({
  isDirty,
  saved,
  selectionLabel,
  onAddDrive,
  onDeleteSelection,
  onSave,
}: GraphToolbarProps) {
  return (
    <div
      role="toolbar"
      aria-label="Graph actions"
      className="flex items-center gap-1.5 p-1.5 bg-bg-raised border border-border rounded-card shadow-md"
    >
      {isDirty && <span className="px-1.5 text-xs text-text-3 italic">Unsaved changes</span>}
      <button className="btn btn-ghost btn-sm" onClick={onAddDrive}>
        Add drive
      </button>
      {selectionLabel && (
        <button
          className="btn btn-ghost btn-sm text-danger"
          onClick={onDeleteSelection}
          title={`Delete ${selectionLabel}`}
        >
          Delete
        </button>
      )}
      <button className="btn btn-primary btn-sm" onClick={onSave} disabled={!isDirty}>
        {saved ? "Saved ✓" : "Save"}
      </button>
    </div>
  );
}
