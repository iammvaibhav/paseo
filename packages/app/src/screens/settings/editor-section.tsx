import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { useAppSettings } from "@/hooks/use-settings";
import type { DefaultFileOpener } from "@/hooks/use-settings/storage";

export function EditorSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const handleVimChange = useCallback(
    (vimKeybindings: boolean) => void updateSettings({ vimKeybindings }),
    [updateSettings],
  );
  const handleDefaultFileOpenerChange = useCallback(
    (defaultFileOpener: DefaultFileOpener) => void updateSettings({ defaultFileOpener }),
    [updateSettings],
  );
  const defaultFileOpenerOptions = useMemo<Array<SegmentedControlOption<DefaultFileOpener>>>(
    () => [
      { value: "paseo", label: t("settings.editor.defaultFileOpenerPaseo") },
      { value: "vscode-web", label: t("settings.editor.defaultFileOpenerVsCodeWeb") },
    ],
    [t],
  );

  return (
    <SettingsSection title={t("settings.editor.title")}>
      <SettingsCard>
        <SettingsRow
          label={t("settings.editor.vimKeybindings")}
          hint={t("settings.editor.vimHint")}
        >
          <Switch
            value={settings.vimKeybindings}
            onValueChange={handleVimChange}
            accessibilityLabel={t("settings.editor.vimKeybindings")}
            testID="vim-keybindings-toggle"
          />
        </SettingsRow>
        <SettingsRow
          label={t("settings.editor.defaultFileOpener")}
          hint={t("settings.editor.defaultFileOpenerHint")}
        >
          <SegmentedControl
            options={defaultFileOpenerOptions}
            value={settings.defaultFileOpener}
            onValueChange={handleDefaultFileOpenerChange}
            size="sm"
            testID="default-file-opener"
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
