import { mkdirSync } from "node:fs";
import path from "node:path";
import pino from "pino";
import pretty from "pino-pretty";
import { createStream as createRotatingFileStream } from "rotating-file-stream";
import { resolveDaemonVersion } from "./daemon-version.js";
import type { PersistedConfig } from "./persisted-config.js";
import { resolvePaseoHome } from "./paseo-home.js";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type LogFormat = "pretty" | "json";

export interface ResolvedLogConfig {
  level: LogLevel;
  console: {
    level: LogLevel;
    format: LogFormat;
  };
  file?: {
    level: LogLevel;
    path: string;
    rotate: LogFileRotation;
  };
}

export interface LogFileRotation {
  /** A size such as `10m`; a bare number means megabytes. */
  maxSize: string;
  maxFiles: number;
}

interface LegacyLogConfig {
  level?: LogLevel;
  format?: LogFormat;
}

type LoggerConfigInput = PersistedConfig | LegacyLogConfig | undefined;

interface ResolveLogConfigOptions {
  paseoHome?: string;
  file?: boolean;
}

const LOG_LEVEL_PRIORITIES: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

const DEFAULT_CONSOLE_LEVEL: LogLevel = "info";
const DEFAULT_CONSOLE_FORMAT: LogFormat = "json";
const DEFAULT_FILE_LEVEL: LogLevel = "info";
const DEFAULT_DAEMON_LOG_FILENAME = "daemon.log";
export const DEFAULT_LOG_ROTATE_SIZE = "10m";
export const DEFAULT_LOG_ROTATE_MAX_FILES = 3;
const REDACT_PATHS = [
  "authorization",
  "Authorization",
  "headers.authorization",
  "headers.Authorization",
  "req.headers.authorization",
  "req.headers.Authorization",
  '["sec-websocket-protocol"]',
  "Sec-WebSocket-Protocol",
  'headers["sec-websocket-protocol"]',
  "headers.Sec-WebSocket-Protocol",
  'req.headers["sec-websocket-protocol"]',
  "req.headers.Sec-WebSocket-Protocol",
];

function resolveFilePath(paseoHome: string, configuredPath: string | undefined): string {
  const fallback = path.join(paseoHome, DEFAULT_DAEMON_LOG_FILENAME);
  if (!configuredPath) {
    return fallback;
  }

  if (path.isAbsolute(configuredPath)) {
    return configuredPath;
  }

  return path.resolve(paseoHome, configuredPath);
}

function minLogLevel(levels: LogLevel[]): LogLevel {
  let minLevel = levels[0];

  for (const level of levels) {
    if (LOG_LEVEL_PRIORITIES[level] < LOG_LEVEL_PRIORITIES[minLevel]) {
      minLevel = level;
    }
  }

  return minLevel;
}

function resolveConfiguredPaseoHome(options: ResolveLogConfigOptions | undefined): string {
  if (options?.paseoHome) {
    return options.paseoHome;
  }
  return resolvePaseoHome();
}

function normalizeLoggerConfigInput(config: LoggerConfigInput): PersistedConfig | undefined {
  if (!config) {
    return undefined;
  }

  if ("log" in config) {
    return config;
  }

  if ("level" in config || "format" in config) {
    const legacy = config;
    return {
      log: {
        ...(legacy.level ? { level: legacy.level } : {}),
        ...(legacy.format ? { format: legacy.format } : {}),
      },
    };
  }

  return config as PersistedConfig;
}

interface LogLevelResolution {
  consoleLevel: LogLevel;
  fileLevel?: LogLevel;
  consoleFormat: LogFormat;
}

function resolveLogLevelsAndFormat(
  persistedLog: NonNullable<ReturnType<typeof normalizeLoggerConfigInput>>["log"] | undefined,
): LogLevelResolution {
  const persistedGlobalLevel = persistedLog?.level;
  const consoleLevel: LogLevel =
    persistedLog?.console?.level ?? persistedGlobalLevel ?? DEFAULT_CONSOLE_LEVEL;
  const fileLevel = persistedLog?.file
    ? (persistedLog.file.level ?? persistedGlobalLevel ?? DEFAULT_FILE_LEVEL)
    : undefined;
  const consoleFormat: LogFormat =
    persistedLog?.console?.format ?? persistedLog?.format ?? DEFAULT_CONSOLE_FORMAT;
  return { consoleLevel, fileLevel, consoleFormat };
}

export function resolveLogConfig(
  configInput: LoggerConfigInput,
  options?: ResolveLogConfigOptions,
): ResolvedLogConfig {
  const persistedConfig = normalizeLoggerConfigInput(configInput);
  const paseoHome = resolveConfiguredPaseoHome(options);
  const persistedLog = persistedConfig?.log;

  const { consoleLevel, fileLevel, consoleFormat } = resolveLogLevelsAndFormat(persistedLog);
  const file =
    options?.file !== false && persistedLog?.file
      ? {
          level: fileLevel ?? DEFAULT_FILE_LEVEL,
          path: resolveFilePath(paseoHome, persistedLog.file.path),
          rotate: {
            maxSize: persistedLog.file.rotate?.maxSize ?? DEFAULT_LOG_ROTATE_SIZE,
            maxFiles: persistedLog.file.rotate?.maxFiles ?? DEFAULT_LOG_ROTATE_MAX_FILES,
          },
        }
      : undefined;

  return {
    level: minLogLevel(file ? [consoleLevel, file.level] : [consoleLevel]),
    console: {
      level: consoleLevel,
      format: consoleFormat,
    },
    ...(file ? { file } : {}),
  };
}

export function createRootLogger(
  configInput: LoggerConfigInput,
  options?: ResolveLogConfigOptions,
): pino.Logger {
  const config = resolveLogConfig(configInput, options);
  const fileStream = config.file ? openRotatingLogFile(config.file) : null;

  let stream: pino.DestinationStream;
  if (config.console.format === "pretty") {
    stream = pretty({
      colorize: true,
      singleLine: true,
      ignore: "pid,hostname",
      destination: fileStream ?? 1,
    });
  } else {
    stream = fileStream ?? pino.destination({ dest: 1, sync: false });
  }

  const logger = pino(
    {
      level: config.file?.level ?? config.console.level,
      redact: { paths: REDACT_PATHS, remove: true },
    },
    stream,
  );

  return logger.child({ daemonVersion: resolveDaemonVersion() });
}

/**
 * The daemon worker writes daemon.log itself, so the size cap has to live in this stream: the
 * supervisor's rotating stream only counts the supervisor's own lines and rotated daemon.log
 * only when it restarted (77 MB on a Mac after a week).
 */
function openRotatingLogFile(file: { path: string; rotate: LogFileRotation }) {
  mkdirSync(path.dirname(file.path), { recursive: true });
  return createRotatingFileStream(path.basename(file.path), {
    path: path.dirname(file.path),
    size: toRotatingFileStreamSize(file.rotate.maxSize),
    maxFiles: file.rotate.maxFiles,
  });
}

/** `rotating-file-stream` wants an upper-case unit; a bare number means megabytes. */
export function toRotatingFileStreamSize(size: string): string {
  const trimmed = size.trim();
  const match = trimmed.match(/^(\d+)\s*([bBkKmMgG])?$/);
  if (!match) {
    return trimmed;
  }
  const value = match[1];
  const unit = (match[2] ?? "M").toUpperCase();
  return `${value}${unit}`;
}

export function createChildLogger(parent: pino.Logger, name: string): pino.Logger {
  return parent.child({ name });
}
