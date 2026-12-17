import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { getIsElectron } from "@/constants/platform";
import { useAppSettings } from "@/hooks/use-settings";
import type { FileOpener } from "@/hooks/use-settings/storage";

export function EditorSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const handleVimChange = useCallback(
    (vimKeybindings: boolean) => void updateSettings({ vimKeybindings }),
    [updateSettings],
  );
  const handleFileOpenerChange = useCallback(
    (fileOpener: FileOpener) => void updateSettings({ fileOpener }),
    [updateSettings],
  );
  const fileOpenerOptions = useMemo<Array<SegmentedControlOption<FileOpener>>>(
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
        {/* VS Code Web runs only in the desktop app, so the choice exists only there. */}
        {getIsElectron() ? (
          <SettingsRow
            label={t("settings.editor.defaultFileOpener")}
            hint={t("settings.editor.defaultFileOpenerHint")}
          >
            <SegmentedControl
              options={fileOpenerOptions}
              value={settings.fileOpener}
              onValueChange={handleFileOpenerChange}
              size="sm"
              testID="default-file-opener"
            />
          </SettingsRow>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
