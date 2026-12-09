import { ActiveSessions } from "@/features/settings/account";
import { AccountSettingsLayout } from "@/features/settings/scoped-settings-layout";

export default function AccountSessionsSettingsPage() {
  return (
    <AccountSettingsLayout tab="sessions">
      <ActiveSessions />
    </AccountSettingsLayout>
  );
}
