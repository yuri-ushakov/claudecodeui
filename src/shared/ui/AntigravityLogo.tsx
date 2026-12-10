import React from 'react';

type AntigravityLogoProps = {
  className?: string;
};

/** Antigravity CLI (agy) provider mark. */
export default function AntigravityLogo({ className = 'w-5 h-5' }: AntigravityLogoProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M12 2.5L20.5 19.5H16.3L12 10.6L7.7 19.5H3.5L12 2.5Z"
        fill="currentColor"
        className="text-emerald-500"
      />
      <circle cx="12" cy="17.5" r="2.2" fill="currentColor" className="text-sky-500" />
    </svg>
  );
}
