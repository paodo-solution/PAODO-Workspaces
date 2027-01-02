"use client";

import type { ComponentProps } from "react";
import Link from "next/link";

/** Replaces the default navigation, for a page that must check something (unsaved edits) before leaving. */
export type Navigate = (href: string) => void;

interface NavLinkProps extends Omit<ComponentProps<typeof Link>, "href" | "onNavigate"> {
  href: string;
  navigate?: Navigate;
}

// `onNavigate` only fires for in-app navigation, so opening in a new tab always works and never asks.
export default function NavLink({ navigate, ...props }: NavLinkProps) {
  return (
    <Link
      {...props}
      onNavigate={
        navigate &&
        ((event) => {
          event.preventDefault();
          navigate(props.href);
        })
      }
    />
  );
}
