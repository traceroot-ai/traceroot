"use client";

import { Button } from "@/components/ui/button";

/** The "Repair" button on a finding; shown only when the member can start one. */
export function RepairAction({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <Button variant="outline" size="sm" onClick={onClick} aria-label={label} title={label}>
      Repair
    </Button>
  );
}
