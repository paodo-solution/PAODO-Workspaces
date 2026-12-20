// Gear icon that opens the settings dialog. Rendered by TopBar, so every page header has it.
"use client";

import { useState } from "react";
import SettingsModal from "./SettingsModal";

export default function SettingsButton({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button className="iconbtn" onClick={() => setOpen(true)} title="Settings" aria-label="Settings">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 15.25A3.25 3.25 0 1 0 12 8.75a3.25 3.25 0 0 0 0 6.5Z" stroke="currentColor" strokeWidth="1.7" />
          <path
            d="M19.4 13.5a7.8 7.8 0 0 0 0-3l2-1.55-2-3.46-2.47 1a8.2 8.2 0 0 0-2.6-1.5L14 2.35h-4l-.34 2.64a8.2 8.2 0 0 0-2.6 1.5l-2.46-1-2 3.46 2 1.55a7.8 7.8 0 0 0 0 3l-2 1.55 2 3.46 2.47-1a8.2 8.2 0 0 0 2.6 1.5l.33 2.64h4l.34-2.64a8.2 8.2 0 0 0 2.6-1.5l2.46 1 2-3.46-2-1.55Z"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <SettingsModal
        open={open}
        onClose={() => {
          setOpen(false);
          onClose?.();
        }}
      />
    </>
  );
}
