// Opens one blank Electron window with a remote debugging port, so a verify check can attach
// with Playwright's connectOverCDP and run the real web UI on Electron's Chromium.
//   xvfb-run -a <repo electron> --no-sandbox --disable-gpu scripts/verify/electron-cdp-launch.cjs &
//   ELECTRON_CDP=http://127.0.0.1:9333 node scripts/verify/run.mjs show-page-hidden-tab-scroll --up
// The repo's Electron binary needs `node install.js` in its package once on a fresh checkout.
const { app, BrowserWindow } = require("electron");
app.commandLine.appendSwitch("remote-debugging-port", "9333");
app.disableHardwareAcceleration();
app.on("ready", () => {
  const w = new BrowserWindow({ width: 1280, height: 900, show: true });
  w.loadURL("about:blank");
});
