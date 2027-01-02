import SquareTerminal from "lucide-react-native/icons/square-terminal";
import { useMemo } from "react";
import { Image, type ImageSourcePropType } from "react-native";
import { isKnownEditorTargetId, type EditorTargetId } from "@/workspace/editor-targets";

interface EditorAppIconProps {
  editorId: EditorTargetId;
  size?: number;
  color?: string;
}

/* eslint-disable @typescript-eslint/no-require-imports */
// Loaded when drawn: a module that only reaches an icon through its menu imports without `require`.
function editorAppImages(): Record<string, ImageSourcePropType> {
  return {
    cursor: require("../../../assets/images/editor-apps/cursor.png"),
    vscode: require("../../../assets/images/editor-apps/vscode.png"),
    webstorm: require("../../../assets/images/editor-apps/webstorm.png"),
    zed: require("../../../assets/images/editor-apps/zed.png"),
    antigravity: require("../../../assets/images/editor-apps/antigravity.png"),
    finder: require("../../../assets/images/editor-apps/finder.png"),
    explorer: require("../../../assets/images/editor-apps/file-explorer.png"),
    "file-manager": require("../../../assets/images/editor-apps/file-explorer.png"),
    "vscode-web": require("../../../assets/images/editor-apps/vscode.png"),
  };
}
/* eslint-enable @typescript-eslint/no-require-imports */

export function hasBundledEditorAppIcon(editorId: EditorTargetId): boolean {
  return isKnownEditorTargetId(editorId) && editorAppImages()[editorId] !== undefined;
}

export function EditorAppIcon({ editorId, size = 16, color }: EditorAppIconProps) {
  const imageStyle = useMemo(() => ({ width: size, height: size }), [size]);
  const source = useMemo(() => editorAppImages()[editorId], [editorId]);
  if (!source) {
    return <SquareTerminal size={size} color={color} />;
  }

  return <Image source={source} style={imageStyle} resizeMode="contain" />;
}
