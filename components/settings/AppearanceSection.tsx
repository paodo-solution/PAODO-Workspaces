// Dark mode switch. A browser preference, not an instance setting: nothing is sent to the server.
"use client";

import { useState } from "react";
import { Switch } from "@/components/shared/Switch";
import { isDarkTheme, setDarkTheme } from "@/lib/client/theme";

export default function AppearanceSection() {
  // Mounted only once the settings modal opens on the client, so the document is always there.
  const [dark, setDark] = useState(isDarkTheme);

  const toggle = (next: boolean) => {
    setDarkTheme(next);
    setDark(next);
  };

  return (
    <section>
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm font-semibold">Dark mode</span>
        <Switch checked={dark} onChange={toggle} ariaLabel="Dark mode" />
      </div>
      <p className="mb-0 mt-1 text-xs text-text-3">Saved in this browser only.</p>
    </section>
  );
}
