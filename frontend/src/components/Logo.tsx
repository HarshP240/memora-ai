export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label="Memora AI logo">
      <rect x="3" y="3" width="26" height="26" rx="6" fill="var(--card)" stroke="var(--primary)" strokeWidth="2" />
      <path d="M8 23V10l8 8 8-8v13" fill="none" stroke="var(--cyan)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M0 11h3M0 16h3M0 21h3M29 11h3M29 16h3M29 21h3" stroke="var(--primary)" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}
