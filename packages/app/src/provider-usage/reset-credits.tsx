import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { providerUsageCopy } from "./copy";
import { formatExpiryLabel } from "./format";
import { providerUsageQueryKey } from "./query-key";
import type { ProviderUsage, ProviderUsageResetOption } from "./types";

const resetCopy = providerUsageCopy.resets;

function kindCopy(kind: string) {
  switch (kind) {
    case "fable":
    case "full":
    case "session":
    case "weekly":
      return resetCopy.kinds[kind];
    default:
      return resetCopy.otherKind;
  }
}

function ResetOptionRow({
  option,
  disabledReason,
  busy,
  pending,
  onRedeem,
}: {
  option: ProviderUsageResetOption;
  disabledReason: string | null;
  busy: boolean;
  pending: boolean;
  onRedeem: (option: ProviderUsageResetOption) => void;
}) {
  const copy = kindCopy(option.kind);
  const meta = [resetCopy.available(option.availableCount), formatExpiryLabel(option.expiresAt)]
    .filter((part): part is string => typeof part === "string")
    .join(" · ");
  const handlePress = useCallback(() => onRedeem(option), [onRedeem, option]);

  return (
    <View style={styles.row} testID={`provider-usage-reset-${option.kind}`}>
      <View style={styles.text}>
        <Text style={styles.label} numberOfLines={1}>
          {copy.label}
        </Text>
        <Text style={styles.meta} numberOfLines={1}>
          {meta}
        </Text>
        {disabledReason ? (
          <Text style={styles.meta} numberOfLines={2}>
            {disabledReason}
          </Text>
        ) : null}
      </View>
      <Button
        variant="outline"
        size="sm"
        disabled={disabledReason !== null || busy}
        loading={pending}
        onPress={handlePress}
        accessibilityLabel={copy.action}
      >
        {copy.action}
      </Button>
    </View>
  );
}

/**
 * Saved rate-limit resets on one account (Claude's "Reset limits" grants), each spent only
 * after a confirmation dialog. `serverId` is the host whose daemon reported the card; the
 * spend runs there. Renders nothing without a host or without resets.
 */
export function ProviderUsageResetCredits({
  usage,
  serverId,
}: {
  usage: ProviderUsage;
  serverId?: string | null;
}) {
  const options = usage.resetCredits?.options ?? [];
  if (!serverId || options.length === 0) return null;
  return <ResetCreditRows usage={usage} options={options} serverId={serverId} />;
}

function ResetCreditRows({
  usage,
  options,
  serverId,
}: {
  usage: ProviderUsage;
  options: ProviderUsageResetOption[];
  serverId: string;
}) {
  const client = useHostRuntimeClient(serverId);
  const supportsRedeem = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerUsageResetRedeem === true,
  );
  const queryClient = useQueryClient();
  const toast = useToast();
  const inFlightRef = useRef(false);
  const [pendingCreditId, setPendingCreditId] = useState<string | null>(null);

  const handleRedeem = useCallback(
    async (option: ProviderUsageResetOption) => {
      if (inFlightRef.current || !client) return;
      inFlightRef.current = true;
      const copy = kindCopy(option.kind);
      try {
        const confirmed = await confirmDialog({
          title: resetCopy.confirmTitle(copy.action),
          message: resetCopy.confirmMessage({
            description: copy.description,
            label: copy.label,
            count: option.availableCount,
            account: usage.accountEmail ?? usage.displayName,
          }),
          confirmLabel: resetCopy.confirmAction,
          cancelLabel: resetCopy.cancel,
          destructive: true,
        });
        if (!confirmed) return;
        setPendingCreditId(option.creditId);
        const result = await client.redeemProviderUsageReset({
          providerId: usage.providerId,
          accountEmail: usage.accountEmail,
          creditId: option.creditId,
        });
        if (result.redeemed) {
          toast.show(result.message ?? resetCopy.succeeded, { variant: "success" });
        } else {
          toast.error(result.error ?? resetCopy.failed);
        }
        void queryClient.invalidateQueries({ queryKey: providerUsageQueryKey(serverId) });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : resetCopy.failed);
      } finally {
        inFlightRef.current = false;
        setPendingCreditId(null);
      }
    },
    [client, queryClient, serverId, toast, usage.accountEmail, usage.displayName, usage.providerId],
  );
  const onRedeem = useCallback(
    (option: ProviderUsageResetOption) => void handleRedeem(option),
    [handleRedeem],
  );

  const nextInLine = options.find((option) => option.redeemable);

  return (
    <View style={styles.container}>
      {options.map((option) => {
        let disabledReason: string | null = null;
        if (!supportsRedeem) disabledReason = resetCopy.hostUpgradeRequired;
        else if (!option.redeemable)
          disabledReason = nextInLine
            ? resetCopy.notNextInLine(kindCopy(nextInLine.kind).label)
            : resetCopy.notUsableYet;
        return (
          <ResetOptionRow
            key={option.kind}
            option={option}
            disabledReason={disabledReason}
            busy={pendingCreditId !== null || !client}
            pending={pendingCreditId === option.creditId}
            onRedeem={onRedeem}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[3],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  text: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  meta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
