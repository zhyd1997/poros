import type { FC, SVGProps } from "react";

type PorosLogoProps = SVGProps<SVGSVGElement> & {
  variant?: "color" | "mono";
};

export const PorosLogo: FC<PorosLogoProps> = (props) => {
  const { variant = "color", className, ...rest } = props;

  if (variant === "mono") {
    return (
      <svg
        viewBox="0 0 48 40"
        fill="none"
        aria-hidden
        className={className}
        {...rest}
      >
        <path
          d="M6 34V8a12 12 0 0 1 24 0v20"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        <path
          d="M14 34V12a8 8 0 0 1 16 0v16"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          opacity="0.72"
        />
        <path
          d="M22 34V16a4 4 0 0 1 8 0v12"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          opacity="0.48"
        />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 48 40"
      fill="none"
      aria-hidden
      className={className}
      {...rest}
    >
      <path
        d="M6 34V8a12 12 0 0 1 24 0v20"
        stroke="#FF4D00"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <path
        d="M14 34V12a8 8 0 0 1 16 0v16"
        stroke="#FF9A66"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <path
        d="M22 34V16a4 4 0 0 1 8 0v12"
        stroke="#FFC6A8"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
};
