import { useCallback, useMemo, useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import { useStore } from "zustand";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import ClipboardPaste from "lucide-react-native/icons/clipboard-paste";
import QrCode from "lucide-react-native/icons/qr-code";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow, type SettingsRowHintStatus } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { StatusBadge } from "@/components/ui/status-badge";
import { isNative } from "@/constants/platform";
import { connectListedHost, waitingHosts, type ListedHost } from "@/hosts/host-list";
import { resolveHostRefusal } from "@/hosts/host-refusal";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { registryHasConnection } from "@/types/host-connection";
import { getAddHostCapabilities } from "./capabilities";
import {
  needsCorrection,
  openHostImport,
  type HostImportForm,
  type HostImportProblem,
  type HostImportRow,
  type HostImportState,
} from "./import-form-model";
import type { AddHostSession } from "./model";

const FLEX_ONE_STYLE = { flex: 1 } as const;
const SNAP_POINTS = ["80%", "92%"];
const PLACEHOLDER = "tcp://10.0.0.5:6767?password=...#Laptop\ntcp://10.0.0.6:6767?password=...";

function isSaved({ target }: ListedHost): boolean {
  if (target.kind === "relay") return false;
  const { endpoint, useTls } = target;
  return registryHasConnection(getHostRuntimeStore().getHosts(), {
    id: `direct:${endpoint}`,
    type: "directTcp",
    endpoint,
    useTls,
  });
}

/** Adds every host of a pasted or scanned list. */
export function ImportHostsModal({
  scannedText,
  attempt,
  onScan,
  onCancel,
  onClose,
}: {
  scannedText: string | undefined;
  attempt: AddHostSession["attempt"];
  onScan: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [form] = useState(() =>
    openHostImport(
      { scannedText },
      {
        connect: (host, options) => connectListedHost(getHostRuntimeStore(), host, options),
        attempt,
        isSaved,
        waiting: waitingHosts,
      },
    ),
  );
  const state = useStore(form.state);
  const header = useMemo<SheetHeader>(() => ({ title: t("pairing.hostList.title") }), [t]);
  const footer = useMemo(
    () => <ImportFooter form={form} state={state} onCancel={onCancel} onClose={onClose} />,
    [form, state, onCancel, onClose],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onClose}
      footer={footer}
      snapPoints={SNAP_POINTS}
      testID="import-hosts-modal"
    >
      {state.step === "edit" ? (
        <EditStep form={form} text={state.text} problem={state.problem} onScan={onScan} />
      ) : (
        <SettingsCard testID="import-hosts-list">
          {state.rows.map((row) => (
            <ImportRow key={row.host.line} row={row} />
          ))}
        </SettingsCard>
      )}
    </AdaptiveModalSheet>
  );
}

function EditStep({
  form,
  text,
  problem,
  onScan,
}: {
  form: HostImportForm;
  text: string;
  problem: HostImportProblem | null;
  onScan: () => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<EditingTextInputHandle>(null);
  const paste = useCallback(async () => {
    // A refused or empty clipboard reads as no text, which the form reports like any other.
    const pasted = await Clipboard.getStringAsync().catch(() => "");
    inputRef.current?.replaceText(pasted);
    form.review(pasted);
  }, [form]);
  return (
    <>
      <Field
        label={t("pairing.hostList.label")}
        hint={t("pairing.hostList.hint")}
        error={problem ? problemMessage(problem, t) : null}
        testID="import-hosts-field"
      >
        <FormTextInput
          ref={inputRef}
          testID="import-hosts-input"
          accessibilityLabel={t("pairing.hostList.label")}
          initialValue={text}
          onChangeText={form.setText}
          placeholder={PLACEHOLDER}
          multiline
          numberOfLines={6}
          monospace
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          invalid={problem !== null}
        />
      </Field>
      {isNative ? (
        <View style={styles.sources}>
          <Button
            style={FLEX_ONE_STYLE}
            variant="secondary"
            leftIcon={ClipboardPaste}
            onPress={paste}
            testID="import-hosts-paste"
          >
            {t("pairing.hostList.paste")}
          </Button>
          {getAddHostCapabilities().scan ? (
            <Button
              style={FLEX_ONE_STYLE}
              variant="secondary"
              leftIcon={QrCode}
              onPress={onScan}
              testID="import-hosts-scan"
            >
              {t("pairing.connectionMethods.scanQr.title")}
            </Button>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function problemMessage(problem: HostImportProblem, t: TFunction): string {
  if (problem.kind === "noHosts") return t("pairing.hostList.errors.noHosts");
  return t("pairing.hostList.errors.unreadable", { lines: problem.lines.join(", ") });
}

function ImportRow({ row }: { row: HostImportRow }) {
  const { t } = useTranslation();
  const { host, result } = row;
  const name = host.name ?? host.address;
  const { text, status } = describeRow(row, t);
  const details = [host.name ? host.address : null, text].filter(Boolean).join(" · ");
  return (
    <SettingsRow
      label={name}
      hint={details || undefined}
      hintStatus={status}
      testID={`import-host-${host.address}`}
    >
      {result?.status === "connected" ? (
        <StatusBadge label={t("pairing.hostList.results.connected")} variant="success" />
      ) : null}
    </SettingsRow>
  );
}

function describeRow(
  { host, result }: HostImportRow,
  t: TFunction,
): { text: string | null; status?: SettingsRowHintStatus } {
  switch (result?.status) {
    case undefined:
    case "connected":
      return { text: null };
    case "connecting":
      return { text: t("pairing.direct.actions.connecting"), status: "busy" };
    case "unreachable":
      return result.kept
        ? { text: t("pairing.hostList.results.kept") }
        : { text: t("pairing.hostList.results.unreachable"), status: "error" };
    case "rejected": {
      const hostName = host.name ?? host.address;
      const { title } = resolveHostRefusal({ rejection: result.rejection, hostName, t });
      return { text: title, status: "error" };
    }
    case "notAdded":
      return { text: t("pairing.hostList.results.notAdded"), status: "error" };
  }
}

function ImportFooter({
  form,
  state,
  onCancel,
  onClose,
}: {
  form: HostImportForm;
  state: HostImportState;
  onCancel: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const review = useCallback(() => form.review(), [form]);
  const add = useCallback(() => void form.add(), [form]);
  switch (state.step) {
    case "edit":
      return (
        <View style={styles.footer}>
          <Button style={FLEX_ONE_STYLE} variant="secondary" onPress={onCancel}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            style={FLEX_ONE_STYLE}
            variant="default"
            onPress={review}
            testID="import-hosts-review"
          >
            {t("pairing.hostList.review")}
          </Button>
        </View>
      );
    case "review":
    case "adding": {
      const adding = state.step === "adding";
      return (
        <View style={styles.footer}>
          <Button
            style={FLEX_ONE_STYLE}
            variant="secondary"
            onPress={adding ? form.stop : form.edit}
            testID="import-hosts-back"
          >
            {adding ? t("common.actions.cancel") : t("common.actions.back")}
          </Button>
          <Button
            style={FLEX_ONE_STYLE}
            variant="default"
            onPress={add}
            disabled={adding}
            testID="import-hosts-add"
          >
            {adding ? t("pairing.hostList.adding") : t("pairing.hostList.add")}
          </Button>
        </View>
      );
    }
    case "done":
      return (
        <View style={styles.footer}>
          {state.rows.some(({ result }) => needsCorrection(result)) ? (
            <Button
              style={FLEX_ONE_STYLE}
              variant="secondary"
              onPress={form.edit}
              testID="import-hosts-correct"
            >
              {t("pairing.hostList.correct")}
            </Button>
          ) : null}
          <Button
            style={FLEX_ONE_STYLE}
            variant="default"
            onPress={onClose}
            testID="import-hosts-done"
          >
            {t("devices.invite.done")}
          </Button>
        </View>
      );
  }
}

const styles = StyleSheet.create((theme) => ({
  sources: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[3],
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
}));
