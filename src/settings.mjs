import fs from "node:fs";
import { atomicWriteFile, resolveConfigPath } from "./state-store.mjs";

export const VALID_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const VALID_ACCESS = ["read-only", "workspace-write", "no-tools"];
export const MODE_TO_ACCESS = {
  execute: "workspace-write",
  review: "read-only",
  chat: "no-tools",
};
export const ACCESS_TO_MODE = {
  "workspace-write": "execute",
  "read-only": "review",
  "no-tools": "chat",
};

export const DEFAULT_SETTINGS = {
  defaultModel: "",
  defaultThinking: "high",
  defaultAccess: "workspace-write",
  proxyEnabled: false,
  proxyUrl: "",
  noProxy: "localhost,127.0.0.1,::1",
  noExtensions: true,
  piBin: "",
};

export function getSettingsPath() {
  return resolveConfigPath("ANTIGRAVITY_PI_SETTINGS_PATH", "antigravity-pi-settings.json");
}

export function sanitizeSettings(raw = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  return {
    defaultModel: typeof merged.defaultModel === "string" ? merged.defaultModel.trim() : "",
    defaultThinking: VALID_THINKING.includes(merged.defaultThinking)
      ? merged.defaultThinking
      : DEFAULT_SETTINGS.defaultThinking,
    defaultAccess: VALID_ACCESS.includes(merged.defaultAccess)
      ? merged.defaultAccess
      : DEFAULT_SETTINGS.defaultAccess,
    proxyEnabled: Boolean(merged.proxyEnabled),
    proxyUrl: typeof merged.proxyUrl === "string" ? merged.proxyUrl.trim() : "",
    noProxy:
      typeof merged.noProxy === "string" && merged.noProxy.trim()
        ? merged.noProxy.trim()
        : DEFAULT_SETTINGS.noProxy,
    noExtensions: merged.noExtensions !== false,
    piBin: typeof merged.piBin === "string" ? merged.piBin.trim() : "",
  };
}

export function loadSettings() {
  const filePath = getSettingsPath();
  try {
    if (!fs.existsSync(filePath)) {
      return { ...DEFAULT_SETTINGS };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return sanitizeSettings(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch = {}) {
  const current = loadSettings();
  const next = sanitizeSettings({ ...current, ...patch });
  atomicWriteFile(getSettingsPath(), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function buildPiEnv(settings = loadSettings()) {
  const env = { ...process.env };
  if (settings.piBin) {
    env.ANTIGRAVITY_PI_BIN = settings.piBin;
  }
  if (settings.proxyEnabled && settings.proxyUrl) {
    const proxy = settings.proxyUrl;
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.ALL_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
    env.all_proxy = proxy;
    if (settings.noProxy) {
      env.NO_PROXY = settings.noProxy;
      env.no_proxy = settings.noProxy;
    }
  }
  return env;
}
