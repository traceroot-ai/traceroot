"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";

interface ExpandableSectionProps {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
  onCopy?: () => void;
  /** Optional controls shown after the disclosure button, before Copy. */
  headerAction?: React.ReactNode;
}

/**
 * Expandable/collapsible section component with optional copy button
 */
export function ExpandableSection({
  title,
  children,
  defaultOpen = true,
  onCopy,
  headerAction,
}: ExpandableSectionProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center border-b border-border transition-colors hover:bg-muted">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setIsOpen((open) => !open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1.5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {isOpen ? (
            <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
          )}
          <span className="text-xs font-medium text-foreground">{title}</span>
        </button>
        {(headerAction || onCopy) && (
          <div className="flex shrink-0 items-center gap-1 pr-2.5">
            {headerAction}
            {onCopy && (
              <button
                type="button"
                onClick={onCopy}
                aria-label={`Copy ${title}`}
                title="Copy"
                className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Copy aria-hidden="true" className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>
      {isOpen && <div className="bg-background px-2.5 py-2">{children}</div>}
    </div>
  );
}
