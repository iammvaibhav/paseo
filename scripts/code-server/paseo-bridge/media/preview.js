// Runs in VS Code's Markdown preview. Before the context menu opens, it says which source lines
// the selection covers, or the block under the pointer without one (docs/file-threads.md).
(() => {
  const LINES = "[data-paseo-lines]";
  const MAX_TEXT = 2000;

  function selectedRange(target) {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.containsNode(target, true)) {
      return null;
    }
    return selection.getRangeAt(0);
  }

  /** The innermost blocks in the range: a list is not selected because one item is. */
  function blocksIn(range) {
    const blocks = [...document.querySelectorAll(LINES)].filter((block) =>
      range.intersectsNode(block),
    );
    return blocks.filter(
      (block) => !blocks.some((other) => other !== block && block.contains(other)),
    );
  }

  function describe(target) {
    const file = document.querySelector("[data-paseo-file]")?.dataset.paseoFile;
    const range = selectedRange(target);
    const blocks = range ? blocksIn(range) : [target.closest(LINES)].filter(Boolean);
    if (!file || blocks.length === 0 || target.closest(".paseo-thread")) {
      return {};
    }
    const lines = blocks.flatMap((block) => block.dataset.paseoLines.split("-").map(Number));
    return {
      paseoFile: file,
      paseoStartLine: Math.min(...lines),
      paseoEndLine: Math.max(...lines),
      paseoText: range ? range.toString().slice(0, MAX_TEXT) : "",
    };
  }

  window.addEventListener(
    "contextmenu",
    (event) => {
      const element = event.target instanceof Element ? event.target : event.target?.parentElement;
      if (!element) {
        return;
      }
      const kept = Object.entries(JSON.parse(document.body.dataset.vscodeContext ?? "{}")).filter(
        ([key]) => !key.startsWith("paseo"),
      );
      document.body.dataset.vscodeContext = JSON.stringify({
        ...Object.fromEntries(kept),
        ...describe(element),
      });
    },
    true,
  );
})();
