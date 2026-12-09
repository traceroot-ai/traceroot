import { ConnectedAssistants } from "@/features/settings/account";
import { AccountSettingsLayout } from "@/features/settings/scoped-settings-layout";

export default function AccountConnectionsSettingsPage() {
  return (
    <AccountSettingsLayout tab="connections">
      <ConnectedAssistants />
    </AccountSettingsLayout>
  );
}
