"use client";

import { useState, type ReactNode } from "react";
import { Spinner } from "@/components/shared/Spinner";
import type { MutationResult } from "@/lib/client/apiError";

interface ItemSidebarProps {
  title: string;
  newLabel: string;
  namePlaceholder: string;
  items: { id: string; name: string }[];
  selectedId: string | null;
  /** Shown in place of the list while there is nothing in it. */
  empty: ReactNode;
  onSelect(id: string): void;
  onCreate(name: string): Promise<MutationResult>;
}

/** Left column of a main page: the create form, then the list. */
export default function ItemSidebar({
  title,
  newLabel,
  namePlaceholder,
  items,
  selectedId,
  empty,
  onSelect,
  onCreate,
}: ItemSidebarProps) {
  const [showForm, setShowForm] = useState(false);

  return (
    <aside className="w-[260px] flex-none min-h-0 h-full overflow-hidden bg-bg-tint border-r border-border p-[20px_16px_24px] flex flex-col gap-3">
      <button
        className={"btn btn-primary btn-block flex-none" + (showForm ? " is-active" : "")}
        onClick={() => setShowForm(true)}
      >
        <span className="font-semibold">+</span> {newLabel}
      </button>

      {showForm && <CreateForm placeholder={namePlaceholder} onCreate={onCreate} onClose={() => setShowForm(false)} />}

      <div className="flex-none mt-2 text-2xs font-semibold text-text-3 tracking-[.08em] px-1.5 uppercase">{title}</div>
      <div className="item-list h-0 flex-1 min-h-0 overflow-y-scroll overscroll-contain flex flex-col gap-1 mr-[-16px] pr-2">
        {items.length === 0 && empty}
        {items.map((item) => (
          <button
            key={item.id}
            className={`flex-none flex items-center justify-between min-h-[34px] px-2.5 py-[7px] border-0 border-l-[3px] bg-transparent rounded-[4px] cursor-pointer text-left text-sm w-full transition-[background,border-color,color] duration-[120ms] overflow-hidden
              ${
                item.id === selectedId
                  ? "bg-primary-tint border-l-primary text-primary-ink font-medium"
                  : "border-l-transparent text-text hover:bg-hover"
              }`}
            onClick={() => onSelect(item.id)}
          >
            <span className="overflow-hidden text-ellipsis whitespace-nowrap">{item.name}</span>
          </button>
        ))}
      </div>
    </aside>
  );
}

export function EmptyList({ children }: { children: ReactNode }) {
  return <div className="flex-none text-text-3 text-ms p-[8px_6px]">{children}</div>;
}

interface CreateFormProps {
  placeholder: string;
  onCreate(name: string): Promise<MutationResult>;
  onClose(): void;
}

// Stays open on failure, so the user can fix the name (e.g. a duplicate or invalid name).
function CreateForm({ placeholder, onCreate, onClose }: CreateFormProps) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const submit = async () => {
    if (creating || !name.trim()) return;
    setError(null);
    setCreating(true);
    try {
      const result = await onCreate(name.trim());
      if (result.ok) onClose();
      else setError(result.error);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="flex-none bg-bg border border-border rounded-card p-2.5 flex flex-col gap-2 shadow-sm">
      <input
        autoFocus
        className="input"
        placeholder={placeholder}
        value={name}
        readOnly={creating}
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
          if (e.key === "Escape" && !creating) onClose();
        }}
      />
      {error && (
        <div role="alert" className="text-xs text-danger">
          {error}
        </div>
      )}
      <div className="flex gap-2 items-center">
        <button
          className={
            "btn btn-primary btn-sm gap-1.5" +
            (creating ? " disabled:opacity-100 disabled:bg-primary disabled:border-primary disabled:cursor-wait" : "")
          }
          disabled={!name.trim() || creating}
          aria-busy={creating}
          onClick={() => void submit()}
        >
          {creating && <Spinner className="w-3 h-3" decorative />}
          {creating ? "Creating…" : "Create"}
        </button>
        <button className="linkbtn" disabled={creating} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
