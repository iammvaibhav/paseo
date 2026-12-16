const { getDefaultConfig } = require("expo/metro-config");
const fs = require("fs");
const path = require("path");

const projectRoot = __dirname;
const appNodeModulesRoot = path.resolve(projectRoot, "node_modules");
const appSrcRoot = path.resolve(projectRoot, "src");
const isWatchdogBuild = process.env.PASEO_WATCHDOG_BUILD === "1";
const isFdroidBuild = process.env.PASEO_FDROID_BUILD === "1";
const isWebProfilingBuild = process.env.PASEO_WEB_PROFILING === "1";
const fdroidModuleOverrides = {
  "expo-camera": path.resolve(appSrcRoot, "fdroid/expo-camera.tsx"),
  "expo-notifications": path.resolve(appSrcRoot, "fdroid/expo-notifications.ts"),
};
const customWebPlatform = (process.env.PASEO_WEB_PLATFORM ?? "")
  .trim()
  .replace(/^\./, "")
  .toLowerCase();

const config = getDefaultConfig(projectRoot);
if (!config.resolver.assetExts.includes("woff2")) {
  config.resolver.assetExts.push("woff2");
}
// The suffix invalidates transform caches written before inline requires.
config.cacheVersion = `${isWatchdogBuild ? "watchdog" : "standard"}-inline-requires`;

if (isWebProfilingBuild) {
  config.transformer.minifierConfig = {
    ...config.transformer.minifierConfig,
    keep_classnames: true,
    keep_fnames: true,
    mangle: {
      ...(typeof config.transformer.minifierConfig?.mangle === "object"
        ? config.transformer.minifierConfig.mangle
        : {}),
      keep_classnames: true,
      keep_fnames: true,
    },
  };
}

// Inline requires: a named, default or namespace import becomes a `require` at each use, so a
// module evaluates when the code that uses it first runs, not when the bundle loads. Cold start
// then evaluates what the first screen renders instead of the whole app. A bare `import "x"`
// stays eager and in source order; `index.ts` lists the startup side effects that way. A
// module whose only purpose is an import-time side effect stops running once nothing
// references it: start that work explicitly from `index.ts`.
const getDefaultTransformOptions = config.transformer.getTransformOptions;
config.transformer.getTransformOptions = async (...args) => {
  const options = await getDefaultTransformOptions(...args);
  return {
    ...options,
    transform: { ...options.transform, inlineRequires: true },
  };
};
const upstreamResolveRequest = config.resolver.resolveRequest;
// Inside a custom resolveRequest, Metro passes its default resolver as context.resolveRequest.
// Requiring metro-resolver directly only works when an old hoisted install happens to provide it;
// it is not a dependency of the app.
function defaultResolveRequest(context, moduleName, platform) {
  return (upstreamResolveRequest ?? context.resolveRequest)(context, moduleName, platform);
}

// Keep app exports deterministic across dev machines and CI. Metro's Watchman
// crawler behavior depends on the host Watchman build/capabilities, while the
// node crawler is the path used when Watchman is absent.
config.resolver.useWatchman = false;
const workspaceRoot = path.resolve(projectRoot, "../..");
const watchFolders = [projectRoot, workspaceRoot];
const nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];
// A git worktree symlinks packages/app/node_modules into the source checkout,
// so the real dependency tree sits outside projectRoot. Metro ignores files it
// does not watch, so add the symlink target and every ancestor node_modules.
function collectLinkedDependencyRoots(linkPath) {
  if (!fs.existsSync(linkPath)) return [];
  const real = fs.realpathSync(linkPath);
  if (real === linkPath) return [];
  const roots = [real, path.dirname(real)];
  let curr = path.dirname(real);
  while (curr && curr !== path.dirname(curr)) {
    const candidate = path.join(curr, "node_modules");
    if (candidate !== real && fs.existsSync(candidate)) roots.push(curr, candidate);
    curr = path.dirname(curr);
  }
  return roots;
}

try {
  for (const root of collectLinkedDependencyRoots(appNodeModulesRoot)) {
    watchFolders.push(root);
    if (path.basename(root) === "node_modules") nodeModulesPaths.push(root);
  }
} catch {}
config.watchFolders = Array.from(new Set(watchFolders));
config.resolver.nodeModulesPaths = Array.from(new Set(nodeModulesPaths));

const escapedAppSrcRoot = appSrcRoot
  .split(path.sep)
  .map((segment) => segment.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&"))
  .join("[\\\\/]");
const pathSeparatorPattern = "[\\\\/]";

config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  react: path.join(appNodeModulesRoot, "react"),
  "react-dom": path.join(appNodeModulesRoot, "react-dom"),
  "react/jsx-runtime": path.join(appNodeModulesRoot, "react/jsx-runtime"),
  "react/jsx-dev-runtime": path.join(appNodeModulesRoot, "react/jsx-dev-runtime"),
};
config.resolver.blockList = new RegExp(
  `(^${escapedAppSrcRoot}${pathSeparatorPattern}.*\\.(test|spec)\\.(ts|tsx)$|${pathSeparatorPattern}__tests__${pathSeparatorPattern}.*)$`,
);

function isLocalModuleImport(moduleName) {
  return (
    moduleName.startsWith("./") ||
    moduleName.startsWith("../") ||
    moduleName.startsWith("@/") ||
    path.isAbsolute(moduleName)
  );
}

function resolveWithCustomWebOverlay(context, moduleName, platform) {
  const shouldResolveCustomWebVariant =
    platform === "web" &&
    customWebPlatform.length > 0 &&
    customWebPlatform !== "web" &&
    isLocalModuleImport(moduleName);

  if (shouldResolveCustomWebVariant) {
    const overlayContext = {
      ...context,
      // Resolve only "<custom-platform>.<ext>" variants in overlay mode.
      sourceExts: context.sourceExts.map((ext) => `${customWebPlatform}.${ext}`),
      preferNativePlatform: false,
    };

    try {
      return defaultResolveRequest(overlayContext, moduleName, null);
    } catch {
      // Ignore overlay misses and continue with normal web resolution.
    }
  }

  return defaultResolveRequest(context, moduleName, platform);
}

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (
    isWatchdogBuild &&
    platform === "android" &&
    /[/\\]Renderer[/\\]shims[/\\]/.test(context.originModulePath) &&
    /implementations\/(ReactFabric|ReactNativeRenderer)-prod$/.test(moduleName)
  ) {
    return defaultResolveRequest(context, moduleName.replace(/-prod$/, "-profiling"), platform);
  }
  if (isWebProfilingBuild && platform === "web" && moduleName === "react-dom/client") {
    return defaultResolveRequest(context, "react-dom/profiling", platform);
  }
  if (isFdroidBuild && platform === "android" && fdroidModuleOverrides[moduleName]) {
    return resolveWithCustomWebOverlay(context, fdroidModuleOverrides[moduleName], platform);
  }

  return resolveWithCustomWebOverlay(context, moduleName, platform);
};

if (process.env.PASEO_SERVE_SIM_PREVIEW === "1") {
  const { simMiddleware } = require("serve-sim/middleware");
  const originalEnhanceMiddleware = config.server?.enhanceMiddleware;
  config.server = config.server ?? {};
  config.server.enhanceMiddleware = (metroMiddleware, server) => {
    const middleware = originalEnhanceMiddleware
      ? originalEnhanceMiddleware(metroMiddleware, server)
      : metroMiddleware;
    const serveSimulator = simMiddleware({
      basePath: "/.sim",
      device: process.env.PASEO_SERVE_SIM_DEVICE_UDID,
    });
    return (req, res, next) => {
      serveSimulator(req, res, (error) => {
        if (error) {
          if (next) {
            next(error);
            return;
          }
          throw error;
        }
        middleware(req, res, next);
      });
    };
  };
}

module.exports = config;
