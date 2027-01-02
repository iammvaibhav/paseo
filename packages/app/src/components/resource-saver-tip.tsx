import AsyncStorage from "@react-native-async-storage/async-storage";
import { totalMemory } from "expo-device";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { useAppSettings } from "@/hooks/use-settings";
import { claimResourceSaverTip } from "@/hooks/use-settings/resource-saver";

export function ResourceSaverTip() {
  const { settings, isLoading, error } = useAppSettings();
  const { t } = useTranslation();
  const toast = useToast();
  useEffect(() => {
    if (isLoading || error || settings.resourceSaver) return;
    let active = true;
    void claimResourceSaverTip(AsyncStorage, totalMemory).then(
      (claimed) => {
        if (active && claimed) {
          return toast.show(t("settings.general.resourceSaver.tip"), {
            durationMs: 8000,
            variant: "info",
          });
        }
        return undefined;
      },
      (cause) => console.warn("Failed to save Resource Saver tip", cause),
    );
    return () => {
      active = false;
    };
  }, [isLoading, error, settings.resourceSaver, t, toast]);
  return null;
}
