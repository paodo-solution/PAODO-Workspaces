"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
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
    label: "MCP servers",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M15.688 2.343a2.588 2.588 0 00-3.61 0l-9.626 9.44a.863.863 0 01-1.203 0 .823.823 0 010-1.18l9.626-9.44a4.313 4.313 0 016.016 0 4.116 4.116 0 011.204 3.54 4.3 4.3 0 013.609 1.18l.05.05a4.115 4.115 0 010 5.9l-8.706 8.537a.274.274 0 000 .393l1.788 1.754a.823.823 0 010 1.18.863.863 0 01-1.203 0l-1.788-1.753a1.92 1.92 0 010-2.754l8.706-8.538a2.47 2.47 0 000-3.54l-.05-.049a2.588 2.588 0 00-3.607-.003l-7.172 7.034-.002.002-.098.097a.863.863 0 01-1.204 0 .823.823 0 010-1.18l7.273-7.133a2.47 2.47 0 00-.003-3.537z" />
        <path d="M14.485 4.703a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a4.115 4.115 0 000 5.9 4.314 4.314 0 006.016 0l7.12-6.982a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a2.588 2.588 0 01-3.61 0 2.47 2.47 0 010-3.54l7.12-6.982z" />
      </svg>
    ),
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
