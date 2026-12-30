/** A day as the settings pages show it, e.g. "Dec 30, 2026". */
export const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
