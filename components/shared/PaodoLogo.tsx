// public/paodo-logo.svg drawn inline, so the header logo paints with the page instead of popping in
// over its tile once a separate image request lands.
export default function PaodoLogo({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 400 400" role="img" aria-label="Paodo logo" className={className}>
      <rect width="400" height="400" rx="50" ry="50" fill="#3b1f6e" />
      <g stroke="#ffffff" strokeWidth="10">
        <line x1="305.54" y1="216.26" x2="94.46" y2="320.86" />
        <line x1="305.54" y1="216.26" x2="230.74" y2="79.14" />
        <line x1="94.46" y1="320.86" x2="230.74" y2="79.14" />
      </g>
      <g fill="#ffffff">
        <circle cx="305.54" cy="216.26" r="24" />
        <circle cx="94.46" cy="320.86" r="24" />
        <circle cx="230.74" cy="79.14" r="24" />
      </g>
    </svg>
  );
}
