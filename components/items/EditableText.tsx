"use client";

import { useState } from "react";

interface EditableTextProps {
  value: string;
  maxLength: number;
  /** Invites to click, while there is no text. */
  emptyText: string;
  /** Shown in the field itself, while it is empty. */
  placeholder: string;
  onChange(value: string): void;
}

/** A long text of the selected item (description, instructions), edited in place. Key it by item id. */
export default function EditableText({ value, maxLength, emptyText, placeholder, onChange }: EditableTextProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  const save = () => {
    onChange(draft);
    setEditing(false);
  };
  const cancel = () => {
    setDraft(value);
    setEditing(false);
  };

  return (
    <div
      className={`relative flex flex-col overflow-hidden border rounded-card p-[16px_18px] transition-[border-color,background] duration-[140ms] ${editing ? "border-primary-2 bg-bg" : "border-border bg-bg-tint cursor-text hover:border-primary-2 hover:bg-bg group"}`}
      style={{ height: 240 }}
      onClick={() => {
        if (!editing) {
          setDraft(value);
          setEditing(true);
        }
      }}
    >
      {editing ? (
        <>
          <textarea
            autoFocus
            className="w-full flex-1 min-h-0 resize-none border-0 bg-transparent p-0 outline-none text-text leading-[1.55]"
            value={draft}
            maxLength={maxLength}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={placeholder}
            onKeyDown={(e) => {
              if (e.key === "Escape") cancel();
            }}
          />
          <div className="mt-2 flex gap-2 items-center">
            <button className="btn btn-primary btn-sm" onClick={save}>
              Save
            </button>
            <button className="linkbtn" onClick={cancel}>
              Cancel
            </button>
          </div>
        </>
      ) : value ? (
        <p className="m-0 flex-1 min-h-0 overflow-y-auto text-text leading-[1.55] whitespace-pre-wrap break-words">
          {value}
        </p>
      ) : (
        <p className="m-0 text-text-3">{emptyText}</p>
      )}
      <span className="absolute right-3 bottom-2 text-2xs text-text-3 opacity-0 group-hover:opacity-100 transition-opacity duration-[140ms]">
        Click to edit
      </span>
    </div>
  );
}
