import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useResourceSaver } from "@/hooks/use-resource-saver";

/** Keep downloads and WebViews outside the tree until the reader asks for them. */
export function DeferredMedia({ children, title }: { children: ReactNode; title?: string }) {
  const resourceSaver = useResourceSaver();
  const [opened, setOpened] = useState(false);
  const open = useCallback(() => setOpened(true), []);
  if (!resourceSaver || opened) return children;
  return <LoadMediaButton title={title} onPress={open} />;
}

export function LoadMediaButton({ title, onPress }: { title?: string; onPress: () => void }) {
  const { t } = useTranslation();
  const label = t("message.loadMedia");
  return (
    <Button size="sm" variant="outline" onPress={onPress} numberOfLines={1}>
      {title ? `${label}: ${title}` : label}
    </Button>
  );
}
