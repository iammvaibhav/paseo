import { describe, expect, it } from "vitest";
import {
  resolveSidebarFooterLayout,
  resolveSidebarFooterPadding,
  SIDEBAR_FOOTER_ACTIONS,
} from "@/components/sidebar-footer-layout";
import {
  iconSizeFor,
  TOOLBAR_CONTROL_SIZES,
  type ControlSizing,
} from "@/components/ui/control-geometry";
import {
  SIDEBAR_CONTENT_END_INSET,
  TRAILING_GLYPH_INSET,
} from "@/components/sidebar/sidebar-metrics";
import { DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";
import { SPACING } from "@/styles/theme";

const TOUCH = TOOLBAR_CONTROL_SIZES.touch;
const LEADING_GLYPH_START = SPACING[4];
const TRAILING_GLYPH_CENTER_INSET = SPACING[2] + SIDEBAR_CONTENT_END_INSET + TRAILING_GLYPH_INSET;

function footerPadding(sizing: ControlSizing) {
  return resolveSidebarFooterPadding({
    leadingGlyphStart: LEADING_GLYPH_START,
    trailingGlyphCenterInset: TRAILING_GLYPH_CENTER_INSET,
    glyphSize: iconSizeFor("md")[sizing],
    buttonSize: TOOLBAR_CONTROL_SIZES[sizing],
  });
}

const TOUCH_PADDING = footerPadding("touch").rowPadding;
const POINTER_PADDING = footerPadding("pointer").rowPadding;
const ARBITRARY_PADDING = 8;

function layout(rowWidth: number, sizing: ControlSizing) {
  return resolveSidebarFooterLayout({
    rowWidth,
    controlSize: TOOLBAR_CONTROL_SIZES[sizing],
    rowPadding: sizing === "touch" ? TOUCH_PADDING : POINTER_PADDING,
    actions: SIDEBAR_FOOTER_ACTIONS,
  });
}

describe("sidebar footer layout", () => {
  it("keeps all seven actions inline at the default width in both sizes", () => {
    expect(layout(DEFAULT_SIDEBAR_WIDTH - 1, "pointer")).toEqual({
      inline: ["add-project", "usage", "hosts", "archived", "plugins", "help", "settings"],
      overflow: [],
    });
    expect(layout(DEFAULT_SIDEBAR_WIDTH - 1, "touch")).toEqual({
      inline: ["add-project", "usage", "hosts", "archived", "plugins", "help", "settings"],
      overflow: [],
    });
  });

  it("moves Usage and Help behind the caret at the minimum width with pointer sizing", () => {
    expect(layout(MIN_SIDEBAR_WIDTH - 1, "pointer")).toEqual({
      inline: ["add-project", "hosts", "archived", "plugins", "settings"],
      overflow: ["usage", "help"],
    });
  });

  // The iPhone Duo report: the folded sidebar column is about the minimum width, and touch
  // sizing makes seven 44pt buttons plus padding exceed 200pt (only 4 slots fit: 3 inline + caret).
  it("moves Usage, Archived, Plugins, and Help behind the caret at the minimum width with touch sizing", () => {
    expect(layout(MIN_SIDEBAR_WIDTH - 1, "touch")).toEqual({
      inline: ["add-project", "hosts", "settings"],
      overflow: ["usage", "archived", "plugins", "help"],
    });
    // 268pt unfolded portrait (267pt inner) on touch keeps 4 core inline actions plus caret.
    expect(layout(267, "touch").inline).toEqual(["add-project", "hosts", "archived", "settings"]);
    expect(layout(317.67, "touch").overflow).toEqual([]);
    // 370pt (369pt inner) on touch fits all 7 actions inline without overflow.
    expect(layout(369, "touch").overflow).toEqual([]);
    // 248pt (247pt inner) on pointer (touchscreen laptop spec) fits all 7 actions inline.
    expect(layout(247, "pointer").overflow).toEqual([]);
  });

  it("keeps Settings and Add project inline longest", () => {
    // Three slots: two actions and the caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 3 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }),
    ).toEqual({
      inline: ["add-project", "settings"],
      overflow: ["usage", "hosts", "archived", "plugins", "help"],
    });
    // Two slots: Settings and the caret.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 2 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }),
    ).toEqual({
      inline: ["settings"],
      overflow: ["add-project", "usage", "hosts", "archived", "plugins", "help"],
    });
  });

  it("keeps core chrome inline before plugin actions and overflows plugin actions right-to-left", () => {
    const plugins = ["plugin:sample:inbox", "plugin:sample:environment"] as const;

    // 8 slots = 7 inline + caret: all 7 core icons stay inline while both plugin actions overflow.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 8 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
        pluginActions: plugins,
      }),
    ).toEqual({
      inline: ["add-project", "usage", "hosts", "archived", "plugins", "help", "settings"],
      overflow: ["plugin:sample:inbox", "plugin:sample:environment"],
    });

    // 9 slots with 3 plugins (10 total = 8 inline + caret): all 7 core icons + first plugin stay
    // inline before Help/Settings while the remaining plugin icons overflow right-to-left.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 9 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
        pluginActions: [...plugins, "plugin:sample:logs"],
      }),
    ).toEqual({
      inline: [
        "add-project",
        "usage",
        "hosts",
        "archived",
        "plugins",
        "plugin:sample:inbox",
        "help",
        "settings",
      ],
      overflow: ["plugin:sample:environment", "plugin:sample:logs"],
    });

    // 4 slots = 3 inline + caret: Settings, Add project, Hosts survive; Usage, Archived, Plugins,
    // Help, and plugin icons overflow.
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 4 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
        pluginActions: plugins,
      }),
    ).toEqual({
      inline: ["add-project", "hosts", "settings"],
      overflow: [
        "usage",
        "archived",
        "plugins",
        "plugin:sample:inbox",
        "plugin:sample:environment",
        "help",
      ],
    });
  });

  it("puts everything behind the caret when only the caret fits", () => {
    expect(
      resolveSidebarFooterLayout({
        rowWidth: TOUCH + 2 * ARBITRARY_PADDING - 10,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: SIDEBAR_FOOTER_ACTIONS,
      }),
    ).toEqual({
      inline: [],
      overflow: ["add-project", "usage", "hosts", "archived", "plugins", "help", "settings"],
    });
  });

  it("fits all seven actions exactly at their combined width", () => {
    const exact = 7 * TOUCH + 2 * TOUCH_PADDING;
    const atWidth = (width: number) => layout(width, "touch").overflow;
    expect(atWidth(exact)).toEqual([]);
    // Browser layout rounds a little below the exact width.
    expect(atWidth(exact - 0.4)).toEqual([]);
    expect(atWidth(exact - 1)).toEqual(["usage", "help"]);
  });

  it("only places the actions it is given", () => {
    expect(
      resolveSidebarFooterLayout({
        rowWidth: 3 * TOUCH + 2 * ARBITRARY_PADDING,
        controlSize: TOUCH,
        rowPadding: ARBITRARY_PADDING,
        actions: ["add-project", "hosts", "settings"],
      }),
    ).toEqual({ inline: ["add-project", "hosts", "settings"], overflow: [] });
  });

  // Laying out against a guessed width would paint a clipped row for a frame on narrow sidebars.
  it("places nothing before the row has been measured", () => {
    for (const sizing of ["touch", "pointer"] as const) {
      expect(layout(0, sizing)).toEqual({ inline: [], overflow: [] });
    }
  });
});
