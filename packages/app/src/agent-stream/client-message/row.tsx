import type { ReactNode } from "react";
import { View } from "react-native";
import Webhook from "lucide-react-native/icons/webhook";
import { useTranslation } from "react-i18next";
import { useFoldedRow } from "@/agent-stream/folded-rows";
import { ExpandableBadge } from "@/components/message";
import type { ClientMessageLine } from "./model";

/** A message a client sent: one line with who and what, which opens to the message as it is. */
export function ClientMessageRow({
  rowId,
  line,
  children,
}: {
  rowId: string;
  line: ClientMessageLine;
  /** The message, shown while the row is open. */
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { isExpanded, toggle } = useFoldedRow(rowId);
  const images =
    line.imageCount > 0 ? t("composer.attachments.kindImage", { count: line.imageCount }) : null;
  return (
    <View>
      <ExpandableBadge
        testID="client-message-row"
        icon={Webhook}
        label={line.source}
        secondaryLabel={[images, line.text].filter(Boolean).join(" · ")}
        isExpanded={isExpanded}
        onToggle={toggle}
      />
      {isExpanded ? children : null}
    </View>
  );
}
