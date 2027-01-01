"use client";

import { type ReactNode } from "react";
import Link from "next/link";
import {
  type LucideIcon,
  SlidersHorizontal,
  Puzzle,
  CreditCard,
  Key,
  ArrowLeftRight,
  Plug,
  Bell,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";

interface SettingsTab<Id extends string = string> {
  id: Id;
  label: string;
  icon: LucideIcon;
  href: string;
}

export type WorkspaceSettingsTab =
  | "general"
  | "members"
  | "model-providers"
  | "integrations"
  | "billing";
export type ProjectSettingsTab =
  | "general"
  | "accessKeys"
  | "detectors"
  | "notifications"
  | "labels";
export type AccountSettingsTab = "sessions" | "connections";

export const WORKSPACE_SETTINGS_TABS: SettingsTab<WorkspaceSettingsTab>[] = [
  { id: "general", label: "General", icon: SlidersHorizontal, href: "general" },
  { id: "members", label: "Members", icon: DOMAIN_ICONS.user, href: "members" },
  {
    id: "model-providers",
    label: "Model providers",
    // The model concept, not the agent one — DOMAIN_ICONS.agent is the Bot glyph.
    icon: DOMAIN_ICONS.model,
    href: "model-providers",
  },
  { id: "integrations", label: "Integrations", icon: Puzzle, href: "integrations" },
  { id: "billing", label: "Billing", icon: CreditCard, href: "billing" },
];

export const PROJECT_SETTINGS_TABS: SettingsTab<ProjectSettingsTab>[] = [
  { id: "general", label: "General", icon: SlidersHorizontal, href: "general" },
  { id: "accessKeys", label: "API keys", icon: Key, href: "accessKeys" },
  { id: "detectors", label: "Detectors", icon: DOMAIN_ICONS.detector, href: "detectors" },
  { id: "notifications", label: "Notifications", icon: Bell, href: "notifications" },
  { id: "labels", label: "Labels", icon: DOMAIN_ICONS.label, href: "labels" },
];

// User-level (not workspace/project scoped) settings — sessions are a
// per-account concept, so this tab set lives outside both of the above.
export const ACCOUNT_SETTINGS_TABS: SettingsTab<AccountSettingsTab>[] = [
  { id: "sessions", label: "Active sessions", icon: DOMAIN_ICONS.session, href: "sessions" },
  { id: "connections", label: "Connected assistants", icon: Plug, href: "connections" },
];

interface CrossLink {
  label: string;
  href: string;
}

interface SettingsLayoutProps<Id extends string> {
  tabs: SettingsTab<Id>[];
  activeTab: Id;
  basePath: string;
  children: ReactNode;
  /** Optional link to navigate to a related settings context (e.g. Org Settings from project). */
  crossLink?: CrossLink;
}

export function SettingsLayout<Id extends string>({
  tabs,
  activeTab,
  basePath,
  children,
  crossLink,
}: SettingsLayoutProps<Id>) {
  return (
    <>
      <nav className="flex w-12 shrink-0 flex-col border-r md:w-56">
        <ul className="flex-1">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <li key={tab.id}>
                <Link
                  href={`${basePath}/${tab.href}`}
                  className={cn(
                    "flex h-8 w-full items-center gap-2 px-4 text-[13px] transition-colors",
                    tab.id === activeTab ? "bg-accent" : "hover:bg-muted",
                  )}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden md:inline">{tab.label}</span>
                </Link>
              </li>
            );
          })}

          {crossLink && (
            <li>
              <Link
                href={crossLink.href}
                className="flex h-8 w-full items-center gap-2 px-4 text-[13px] transition-colors hover:bg-muted"
              >
                <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden truncate md:inline">{crossLink.label}</span>
              </Link>
            </li>
          )}
        </ul>
      </nav>

      <div className="flex-1 overflow-auto p-4">{children}</div>
    </>
  );
}
