import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import Copy from "lucide-react-native/icons/copy";
import Eye from "lucide-react-native/icons/eye";
import EyeOff from "lucide-react-native/icons/eye-off";
import KeyRound from "lucide-react-native/icons/key-round";
import { useTranslation } from "react-i18next";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import type { SecretCardRow } from "@getpaseo/protocol/secret-card/rpc-schemas";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import type { Theme } from "@/styles/theme";
import { copySecret } from "./copy-secret";
import { formatRemaining, readSecretCardRow, type SecretCardView } from "./model";
import { useSecretCard, type SecretCardController } from "./use-secret-card";

const ThemedKeyIcon = withUnistyles(KeyRound);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** The same length for every value, so the mask says nothing about it. */
const MASK = "••••••••••••";
const COPIED_MS = 2000;

type EndedView = Exclude<SecretCardView, "live" | "checking" | "offline">;
const ENDED_NOTES = {
  expired: "message.secretCard.expired",
  dismissed: "message.secretCard.dismissed",
  revoked: "message.secretCard.revoked",
  gone: "message.secretCard.gone",
} as const satisfies Record<EndedView, string>;

function isEnded(view: SecretCardView): view is EndedView {
  return view in ENDED_NOTES;
}

/**
 * A secret an agent shows the user (`paseo secret show`, `show_secret`). The row holds the
 * title and the field names; each value is fetched when the user presses Reveal or Copy.
 */
export function SecretCard({ detail, serverId }: { detail: ToolCallDetail; serverId: string }) {
  const card = useMemo(() => readSecretCardRow(detail), [detail]);
  return card ? <SecretCardContent card={card} serverId={serverId} /> : null;
}

function SecretCardContent({ card, serverId }: { card: SecretCardRow; serverId: string }) {
  const { t } = useTranslation();
  const controller = useSecretCard(serverId, card);
  const { view, dismiss } = controller;
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setError(null);
      try {
        await action();
      } catch (actionError) {
        setError(
          actionError instanceof Error && actionError.message
            ? actionError.message
            : t("message.secretCard.failed"),
        );
      }
    },
    [t],
  );
  const handleDismiss = useCallback(() => void run(dismiss), [dismiss, run]);

  const header = (
    <View style={styles.header}>
      <ThemedKeyIcon size={16} uniProps={mutedColorMapping} />
      <Text style={styles.title}>{card.title}</Text>
      {view === "live" ? (
        <Text style={styles.remaining} testID="secret-card-remaining">
          {t("message.secretCard.expiresIn", { time: formatRemaining(controller.remainingMs) })}
        </Text>
      ) : null}
    </View>
  );

  if (isEnded(view)) {
    return (
      <View style={styles.spacing}>
        <View style={styles.card} testID="secret-card">
          {header}
          <Text style={styles.muted} testID="secret-card-ended">
            {t(ENDED_NOTES[view])}
          </Text>
          <AccessNote controller={controller} />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.spacing}>
      <View style={styles.card} testID="secret-card">
        {header}
        {card.description ? <Text style={styles.muted}>{card.description}</Text> : null}
        <View style={styles.fields}>
          {card.fields.map((label, index) => (
            <SecretFieldRow
              key={label}
              label={label}
              index={index}
              controller={controller}
              run={run}
            />
          ))}
        </View>
        {error ? <Alert variant="error" description={error} size="sm" /> : null}
        <View style={styles.footer}>
          <View style={styles.notes}>
            <Text style={styles.hint}>
              {view === "offline" ? t("message.secretCard.offline") : t("message.secretCard.hint")}
            </Text>
            <AccessNote controller={controller} />
          </View>
          <Button
            variant="ghost"
            size="sm"
            onPress={handleDismiss}
            disabled={view !== "live"}
            testID="secret-card-dismiss"
          >
            {t("message.secretCard.dismiss")}
          </Button>
        </View>
      </View>
    </View>
  );
}

/** Every read shows here, so one the user did not make stands out. */
function AccessNote({ controller }: { controller: SecretCardController }) {
  const { t } = useTranslation();
  const { access } = controller;
  if (!access) return null;
  return (
    <Text style={styles.hint} testID="secret-card-access">
      {t("message.secretCard.access", {
        count: access.count,
        time: new Date(access.lastAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
        client: access.lastClient,
      })}
    </Text>
  );
}

interface SecretFieldRowProps {
  label: string;
  index: number;
  controller: SecretCardController;
  run: (action: () => Promise<void>) => Promise<void>;
}

function SecretFieldRow({ label, index, controller, run }: SecretFieldRowProps) {
  const { t } = useTranslation();
  const hold = useDisclosureHold();
  const { view, revealed, reveal, hide, fetchValue } = controller;
  const value = revealed[index];
  const isShown = value !== undefined;
  const [copied, setCopied] = useState<{ clearsAfterMs: number | null } | null>(null);
  const [busy, setBusy] = useState<"reveal" | "copy" | null>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), copied.clearsAfterMs ?? COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const perform = useCallback(
    async (kind: "reveal" | "copy", action: () => Promise<void>) => {
      setBusy(kind);
      await run(action);
      setBusy(null);
    },
    [run],
  );
  const toggle = useCallback(() => {
    if (isShown) hold(() => hide(index));
    else void perform("reveal", () => reveal(index));
  }, [hide, hold, index, isShown, perform, reveal]);
  const copy = useCallback(
    () =>
      void perform("copy", async () => {
        setCopied(await copySecret(value ?? (await fetchValue(index))));
      }),
    [fetchValue, index, perform, value],
  );

  const disabled = view !== "live" || busy !== null;
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.valueRow}>
        <Text
          dataSet={CODE_SURFACE_DATASET}
          style={[styles.value, isShown ? null : styles.masked]}
          selectable={isShown}
          accessibilityLabel={isShown ? undefined : t("message.secretCard.hidden", { label })}
          testID={`secret-card-value-${index}`}
        >
          {value ?? MASK}
        </Text>
        <View style={styles.actions}>
          <Button
            variant="ghost"
            size="sm"
            leftIcon={isShown ? EyeOff : Eye}
            onPress={toggle}
            disabled={disabled}
            loading={busy === "reveal"}
            testID={`secret-card-reveal-${index}`}
          >
            {isShown ? t("message.secretCard.hide") : t("message.secretCard.reveal")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            leftIcon={copied ? Check : Copy}
            onPress={copy}
            disabled={disabled}
            loading={busy === "copy"}
            testID={`secret-card-copy-${index}`}
          >
            {copied ? t("message.secretCard.copied") : t("message.secretCard.copy")}
          </Button>
        </View>
      </View>
      {copied?.clearsAfterMs ? (
        <Text style={styles.hint}>
          {t("message.secretCard.clipboardClears", { seconds: copied.clearsAfterMs / 1000 })}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  spacing: {
    paddingVertical: theme.spacing[1],
  },
  card: {
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    gap: theme.spacing[3],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  remaining: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  fields: {
    gap: theme.spacing[3],
  },
  field: {
    gap: theme.spacing[1],
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  valueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  value: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.base,
    ...(isWeb ? { overflowWrap: "anywhere" as const } : null),
  },
  masked: {
    color: theme.colors.foregroundMuted,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  footer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: theme.spacing[2],
  },
  notes: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
