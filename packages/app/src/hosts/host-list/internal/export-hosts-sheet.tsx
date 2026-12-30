import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import Copy from "lucide-react-native/icons/copy";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PairingQrTile } from "@/devices/pairing-qr-tile";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import {
  exportHosts,
  EXPORTED_INVITE_EXPIRES_IN_MS,
  type ExportedLogin,
  type HostExport,
} from "./export-hosts";
import type { ListedHost } from "./format";

/** Past this the code's dots get too small for a phone to read off a screen. */
const MAX_QR_CHARACTERS = 800;
const SNAP_POINTS = ["80%", "92%"];
const FOOTER_END_ALIGNED = { justifyContent: "flex-end" } as const;
const LOGIN_KEYS: Record<ExportedLogin, string> = {
  password: "pairing.hostExport.login.password",
  invite: "pairing.hostExport.login.invite",
  none: "pairing.hostExport.login.none",
};

/** Hands the saved hosts to another device. Nothing is put together before the user asks for it. */
export function ExportHostsSheet({
  waiting,
  onClose,
}: {
  waiting: readonly ListedHost[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState(false);
  const [exported, setExported] = useState<HostExport | null>(null);
  const [copied, setCopied] = useState(false);
  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.hostExport.title") }), [t]);

  const create = useCallback(() => {
    const runtime = getHostRuntimeStore();
    setCreating(true);
    void exportHosts({
      hosts: runtime.getHosts(),
      waiting,
      getClient: (serverId) => {
        const client = runtime.getClient(serverId);
        return client?.isConnected ? client : null;
      },
    }).then(setExported);
  }, [waiting]);
  const text = exported?.text ?? "";
  const copy = useCallback(() => {
    void copyToClipboard(text).then(() => setCopied(true));
  }, [text]);

  const isEmpty = exported?.hosts.length === 0;
  const footer = useMemo(
    () =>
      exported ? (
        <Button
          variant="default"
          leftIcon={copied ? Check : Copy}
          onPress={copy}
          disabled={isEmpty}
          testID="export-hosts-copy"
        >
          {copied ? t("pairing.device.copied") : t("pairing.hostExport.copy")}
        </Button>
      ) : (
        <Button variant="default" onPress={create} loading={creating} testID="export-hosts-show">
          {t("pairing.hostExport.show")}
        </Button>
      ),
    [exported, copied, copy, isEmpty, create, creating, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onClose}
      footer={footer}
      footerContainerStyle={FOOTER_END_ALIGNED}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={480}
      testID="export-hosts-sheet"
    >
      <Alert size="sm" variant="warning" description={t("pairing.hostExport.warning")} />
      {exported ? <ExportedHosts exported={exported} /> : null}
    </AdaptiveModalSheet>
  );
}

function ExportedHosts({ exported }: { exported: HostExport }) {
  const { t } = useTranslation();
  const { text, hosts, leftOut } = exported;
  const invited = hosts.some(({ login }) => login === "invite");
  return (
    <>
      {text && text.length <= MAX_QR_CHARACTERS ? <PairingQrTile value={text} dense /> : null}
      {text.length > MAX_QR_CHARACTERS ? (
        <Text style={styles.note}>{t("pairing.hostExport.tooLongForQr")}</Text>
      ) : null}
      {invited ? (
        <Text style={styles.note} testID="export-hosts-expiry">
          {t("devices.invite.expiresMinutes", { count: EXPORTED_INVITE_EXPIRES_IN_MS / 60_000 })}
        </Text>
      ) : null}
      <SettingsCard testID="export-hosts-list">
        {hosts.map(({ name, address, login }) => (
          <SettingsRow
            key={address}
            label={name}
            hint={`${address} · ${t(LOGIN_KEYS[login])}`}
            testID={`export-host-${address}`}
          />
        ))}
      </SettingsCard>
      {leftOut.length > 0 ? (
        <Text style={styles.note} testID="export-hosts-left-out">
          {t("pairing.hostExport.leftOut", { hosts: leftOut.join(", ") })}
        </Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  note: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
}));
