import SettingsButton from "@/components/settings/SettingsButton";
import Brand from "./Brand";
import MainNav from "./MainNav";
import type { Navigate } from "./NavLink";

interface TopBarProps {
  error?: string | null;
  /** Takes over the header's links, for a page that must check something before leaving. */
  navigate?: Navigate;
  /** Called when the settings dialog closes, for a page that shows data the settings can change. */
  onSettingsClose?: () => void;
}

/** The same header on every page. A page puts its own controls in its content or in a ContextBar. */
export default function TopBar({ error, navigate, onSettingsClose }: TopBarProps) {
  return (
    <div className="flex items-center gap-2.5 px-4 h-12 flex-shrink-0 bg-bg border-b border-border">
      <div className="flex items-center gap-2 flex-1 min-w-0">
        <Brand navigate={navigate} />
      </div>
      {error && <span className="text-xs text-danger font-medium mr-1">{error}</span>}
      <div className="flex items-center gap-2 ml-auto flex-shrink-0">
        <MainNav navigate={navigate} />
        <SettingsButton onClose={onSettingsClose} />
      </div>
    </div>
  );
}
