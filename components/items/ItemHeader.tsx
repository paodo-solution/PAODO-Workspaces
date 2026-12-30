"use client";

import { useState, type ReactNode } from "react";
import ConfirmModal from "@/components/shared/ConfirmModal";
import type { MutationResult } from "@/lib/client/apiError";

interface ItemHeaderProps {
  /** What the item is, above its name. */
  kind: string;
  name: string;
  /** The line under the name. */
  meta: ReactNode;
  deleteTitle: string;
  /** The page's main action, before Rename and Delete. */
  children?: ReactNode;
  onRename(name: string): Promise<MutationResult>;
  onDelete(): Promise<void>;
}

/** Top of the selected item's settings: its name, and the actions on the item itself. Key it by item id. */
export default function ItemHeader({ kind, name, meta, deleteTitle, children, onRename, onDelete }: ItemHeaderProps) {
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await onDelete();
    } finally {
      setDeleting(false);
      setConfirmingDelete(false);
    }
  };

  return (
    <>
      <div className="uppercase text-2xs tracking-[.12em] text-text-3 font-semibold">{kind}</div>

      {renaming ? (
        <RenameForm name={name} onRename={onRename} onClose={() => setRenaming(false)} />
      ) : (
        <h1 className="text-[34px] font-semibold tracking-[-0.02em] my-1.5 text-text">{name}</h1>
      )}

      <div className="text-text-2 text-sm min-h-5">{meta}</div>

      <div className="flex gap-2.5 mt-7 mb-2">
        {children}
        <button className="btn btn-ghost btn-lg" onClick={() => setRenaming(true)}>
          Rename
        </button>
        <button className="btn btn-danger btn-lg" onClick={() => setConfirmingDelete(true)}>
          Delete
        </button>
      </div>

      {confirmingDelete && (
        <ConfirmModal
          title={deleteTitle}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={deleting}
          onConfirm={() => void handleDelete()}
          onCancel={() => setConfirmingDelete(false)}
        >
          This will permanently delete <b className="text-text">{name}</b>. This action can&apos;t be undone.
        </ConfirmModal>
      )}
    </>
  );
}

interface RenameFormProps {
  name: string;
  onRename(name: string): Promise<MutationResult>;
  onClose(): void;
}

// Stays open on failure, so the user can correct the name.
function RenameForm({ name, onRename, onClose }: RenameFormProps) {
  const [draft, setDraft] = useState(name);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!draft.trim()) return;
    setError(null);
    const result = await onRename(draft.trim());
    if (result.ok) onClose();
    else setError(result.error);
  };

  return (
    <div className="my-1.5">
      <div className="flex gap-2 items-center">
        <input
          autoFocus
          className="input"
          style={{ fontSize: 20, fontWeight: 600, height: 44 }}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
            if (e.key === "Escape") onClose();
          }}
        />
        <button className="btn btn-primary" onClick={() => void submit()}>
          Done
        </button>
        <button className="linkbtn" onClick={onClose}>
          Cancel
        </button>
      </div>
      {error && (
        <div role="alert" className="text-xs text-danger mt-1">
          {error}
        </div>
      )}
    </div>
  );
}
