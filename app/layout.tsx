// Root layout applied to every page — sets the HTML metadata and imports global styles.
import type { Metadata } from "next";
import "./globals.css";
import SessionGuard from "@/components/shared/SessionGuard";
import { THEME_BOOT_SCRIPT } from "@/lib/client/theme";

export const metadata: Metadata = {
  title: "Workspace Agent",
  description: "Multi-workspace AI coding assistant",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The boot script may set data-theme before hydration, hence suppressHydrationWarning.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body>
        <SessionGuard />
        {children}
      </body>
    </html>
  );
}
