"use client";

import { usePathname } from "next/navigation";
import PaodoLogo from "@/components/shared/PaodoLogo";
import NavLink, { type Navigate } from "./NavLink";

const TILE =
  "w-[34px] h-[34px] rounded-[10px] overflow-hidden flex-shrink-0 inline-flex items-center justify-center bg-gradient-to-br from-primary to-primary-2";

/** Logo and product name of every page header. The logo leads home, except on the home page itself. */
export default function Brand({ navigate }: { navigate?: Navigate }) {
  const isHome = usePathname() === "/";
  const logo = <PaodoLogo className="block w-full h-full pointer-events-none" />;

  return (
    <div className="flex items-center gap-2">
      {isHome ? (
        <div className={TILE}>{logo}</div>
      ) : (
        <NavLink href="/" className={TILE} navigate={navigate}>
          {logo}
        </NavLink>
      )}
      <span className="font-semibold tracking-[-0.01em] text-lg leading-none inline-flex items-center">
        PAODO Workspace agents
      </span>
    </div>
  );
}
