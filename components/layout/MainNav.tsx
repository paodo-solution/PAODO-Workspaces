"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { McpIcon } from "@/components/shared/McpIcon";
import NavLink, { type Navigate } from "./NavLink";

interface NavItem {
  href: string;
  /** Path prefix of the pages that open one item of this section. */
  itemPrefix?: string;
  label: string;
  icon: ReactNode;
}

const ITEMS: NavItem[] = [
  {
    href: "/",
    itemPrefix: "/workspace/",
    label: "Workspaces",
    icon: (
      <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
        <rect x="1" y="1.75" width="13" height="11.5" rx="2" stroke="currentColor" strokeWidth="1.3" />
        <line x1="5.5" y1="1.75" x2="5.5" y2="13.25" stroke="currentColor" strokeWidth="1.3" />
      </svg>
    ),
  },
  {
    href: "/mcp-servers",
    itemPrefix: "/mcp-servers/",
    label: "MCP servers",
    icon: <McpIcon size={15} />,
  },
  {
    href: "/dashboard",
    label: "Dashboard",
    icon: (
      <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
        <rect x="1" y="9" width="3" height="5" rx="0.5" fill="currentColor" />
        <rect x="6" y="5" width="3" height="9" rx="0.5" fill="currentColor" />
        <rect x="11" y="2" width="3" height="12" rx="0.5" fill="currentColor" />
      </svg>
    ),
  },
  {
    href: "/graph",
    itemPrefix: "/drive/",
    label: "Graph",
    icon: (
      <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
        <circle cx="2.5" cy="7.5" r="2" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12.5" cy="3" r="2" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="12.5" cy="12" r="2" stroke="currentColor" strokeWidth="1.3" />
        <line x1="4.4" y1="6.5" x2="10.6" y2="3.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        <line x1="4.4" y1="8.5" x2="10.6" y2="11.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    ),
  },
];

const stayHere: Navigate = () => {};

/** Links between the main pages. Narrow windows keep only the icons. */
export default function MainNav({ navigate }: { navigate?: Navigate }) {
  const pathname = usePathname();

  return (
    <nav className="flex items-center gap-1" aria-label="Main">
      {ITEMS.map(({ href, itemPrefix, label, icon }) => {
        const isPage = pathname === href;
        const active = isPage || (itemPrefix !== undefined && pathname.startsWith(itemPrefix));
        return (
          <NavLink
            key={href}
            href={href}
            className={`btn btn-ghost text-ms gap-1.5 ${active ? "bg-primary-tint text-primary-ink" : "text-text-2 hover:text-primary-ink"}`}
            aria-label={label}
            aria-current={isPage ? "page" : active ? "true" : undefined}
            navigate={isPage ? stayHere : navigate}
          >
            {icon}
            <span className="max-[860px]:hidden">{label}</span>
          </NavLink>
        );
      })}
    </nav>
  );
}
