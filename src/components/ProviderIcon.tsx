import React from 'react';

import type { ProviderKind } from '../types/dodo';

type ProviderIconProps = {
  provider: ProviderKind;
  size?: number;
  /** `badge` wraps the glyph inside a tinted rounded square for high-contrast scanning. */
  variant?: 'icon' | 'badge';
  className?: string;
  label?: string;
};

const CLAUDE_BADGE_CLASSES = 'bg-[#D97757]/16 text-[#F29B7B] ring-1 ring-[#D97757]/35';
const CODEX_BADGE_CLASSES = 'bg-[#38BDF8]/16 text-[#7DD3FC] ring-1 ring-[#38BDF8]/35';

const CLAUDE_ICON_CLASSES = 'text-[#F29B7B]';
const CODEX_ICON_CLASSES = 'text-[#7DD3FC]';

/** Distinct geometric starburst emblem for Claude Code (offline inline SVG). */
const ClaudeGlyph: React.FC<{ size: number }> = ({ size }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <path
      d="M12 2.2L13.85 8.15L19.05 4.95L15.85 10.15L21.8 12L15.85 13.85L19.05 19.05L13.85 15.85L12 21.8L10.15 15.85L4.95 19.05L8.15 13.85L2.2 12L8.15 10.15L4.95 4.95L10.15 8.15L12 2.2Z"
      fill="currentColor"
    />
  </svg>
);

/** Distinct hexagonal terminal emblem for Codex (offline inline SVG). */
const CodexGlyph: React.FC<{ size: number }> = ({ size }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    className="shrink-0"
  >
    <path
      d="M12 2.5L20 7.1V16.9L12 21.5L4 16.9V7.1L12 2.5Z"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinejoin="round"
    />
    <path
      d="M8.7 9.6L11.5 12L8.7 14.4"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M12.8 14.4H15.6"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  </svg>
);

export const ProviderIcon: React.FC<ProviderIconProps> = ({
  provider,
  size = 18,
  variant = 'icon',
  className = '',
  label,
}) => {
  const glyph = provider === 'claude' ? <ClaudeGlyph size={size} /> : <CodexGlyph size={size} />;
  const a11yProps = label
    ? { role: 'img' as const, 'aria-label': label }
    : { 'aria-hidden': true as const };

  if (variant === 'badge') {
    const tone = provider === 'claude' ? CLAUDE_BADGE_CLASSES : CODEX_BADGE_CLASSES;
    return (
      <span
        {...a11yProps}
        className={`inline-flex shrink-0 items-center justify-center rounded-xl ${tone} ${className}`}
      >
        {glyph}
      </span>
    );
  }

  const tone = provider === 'claude' ? CLAUDE_ICON_CLASSES : CODEX_ICON_CLASSES;
  return (
    <span {...a11yProps} className={`inline-flex shrink-0 items-center justify-center ${tone} ${className}`}>
      {glyph}
    </span>
  );
};
