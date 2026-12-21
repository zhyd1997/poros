import Image from "next/image";

export function PorosLogo({ monochrome = false }: { monochrome?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 40 36"
      width="40"
      height="36"
      fill="none"
      stroke={monochrome ? "currentColor" : "var(--orange)"}
      strokeWidth="3"
    >
      <path d="M2 35V19a18 18 0 0 1 36 0v16M8 35V19a12 12 0 0 1 24 0v16M14 35V19a6 6 0 0 1 12 0v16" />
    </svg>
  );
}

export function Wordmark({ onClick }: { onClick?: () => void }) {
  return (
    <a
      onClick={onClick}
      href="#top"
      aria-label="Poros home"
      className="wordmark inline-flex items-center"
    >
      <PorosLogo />
      Poros
    </a>
  );
}

export function Mark({ icon }: { icon: string | null }) {
  return icon ? (
    <Image
      src={`/logos/${icon}`}
      alt=""
      width={32}
      height={32}
      unoptimized
      className="brand-mark"
    />
  ) : null;
}
