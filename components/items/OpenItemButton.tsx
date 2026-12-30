import { Spinner } from "@/components/shared/Spinner";

interface OpenItemButtonProps {
  label: string;
  /** The item's page is loading: the arrow turns into a spinner. */
  opening: boolean;
  onClick(): void;
}

/** Main action of an item's settings: goes to the item's own page. */
export default function OpenItemButton({ label, opening, onClick }: OpenItemButtonProps) {
  return (
    <button
      className="btn btn-primary btn-lg disabled:opacity-100 disabled:bg-primary disabled:border-primary disabled:cursor-wait"
      disabled={opening}
      aria-busy={opening}
      onClick={onClick}
    >
      {label}
      <span className="inline-flex w-3.5 h-3.5 items-center justify-center font-semibold">
        {opening ? <Spinner /> : "→"}
      </span>
    </button>
  );
}
