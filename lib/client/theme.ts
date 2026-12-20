// Light/dark theme, a per-browser preference kept in localStorage and applied as <html data-theme>.
const THEME_STORAGE_KEY = "paodo-theme";

/** Runs inline in <head> before first paint, so a dark page never flashes white on load. */
export const THEME_BOOT_SCRIPT = `try{if(localStorage.getItem("${THEME_STORAGE_KEY}")==="dark")document.documentElement.dataset.theme="dark"}catch(e){}`;

export function isDarkTheme(): boolean {
  return document.documentElement.dataset.theme === "dark";
}

export function setDarkTheme(dark: boolean): void {
  const root = document.documentElement;
  if (dark) root.dataset.theme = "dark";
  else delete root.dataset.theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, dark ? "dark" : "light");
  } catch {
    // Storage blocked (private mode): the theme still applies until the page reloads.
  }
}
