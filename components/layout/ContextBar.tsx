import type { ReactNode } from "react";

interface ContextBarProps {
  /** The main page this item belongs to. Plain text: the header above already links there. */
  section: string;
  /** The open item. Empty while it loads. */
  name: string;
  /** Controls for the open item, on the right. */
  children?: ReactNode;
}

/** Second header line of a page that shows one item: where you are, and what you can do with it. */
export default function ContextBar({ section, name, children }: ContextBarProps) {
  return (
    <div className="flex items-center gap-3 pl-4 pr-3.5 h-10 flex-shrink-0 bg-bg border-b border-border">
      <div className="flex items-center gap-1.5 flex-1 min-w-0 text-ms cursor-default">
        <span className="flex-shrink-0 text-text-2">{section}</span>
        <span className="text-text-3" aria-hidden="true">
          /
        </span>
        <span className="font-semibold text-text truncate" title={name}>
          {name}
        </span>
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">{children}</div>
    </div>
  );
}
