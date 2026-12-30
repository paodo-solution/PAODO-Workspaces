import type { ReactNode } from "react";
import TopBar from "@/components/layout/TopBar";

interface ItemsLayoutProps {
  sidebar: ReactNode;
  children: ReactNode;
  onSettingsClose?: () => void;
}

/** A main page that lists items on the left and shows the selected one's settings on the right. */
export default function ItemsLayout({ sidebar, children, onSettingsClose }: ItemsLayoutProps) {
  return (
    <div className="flex flex-col h-screen">
      <TopBar onSettingsClose={onSettingsClose} />
      <div className="flex flex-1 min-h-0 bg-bg">
        {sidebar}
        <main className="flex-1 min-w-0 overflow-auto">
          <div className="max-w-[760px] p-[48px_56px_64px]">{children}</div>
        </main>
      </div>
    </div>
  );
}

/** What the right side shows while nothing is selected. */
export function NoSelection({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="mt-20 text-center text-text-2">
      <div className="empty-illo" />
      <h2 className="m-0 mb-1.5 text-lg text-text font-semibold">{title}</h2>
      <p className="m-0">{hint}</p>
    </div>
  );
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <div className="mt-9 mb-2 text-xs font-semibold uppercase tracking-[.08em] text-text-3">{children}</div>;
}
