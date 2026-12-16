import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const VALID_ACCESS = ["read-only", "workspace-write", "no-tools"];

export const DEFAULT_SETTINGS = {
  defaultModel: "openai-codex/gpt-6.2-sol",
  defaultThinking: "high",
  defaultAccess: "read-only",
  proxyEnabled: false,
  proxyUrl: "",
  noProxy: "localhost,127.0.0.1,::1",
  noExtensions: true,
  piBin: "",
};

export function getSettingsPath() {
  if (process.env.ANTIGRAVITY_PI_SETTINGS_PATH?.trim()) {
    return path.resolve(process.env.ANTIGRAVITY_PI_SETTINGS_PATH.trim());
  }
  return path.join(os.homedir(), ".gemini", "config", "antigravity-pi-settings.json");
}

export function sanitizeSettings(raw = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  return {
    defaultModel:
      typeof merged.defaultModel === "string" && merged.defaultModel.trim()
        ? merged.defaultModel.trim()
        : DEFAULT_SETTINGS.defaultModel,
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
  const filePath = getSettingsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.copyFileSync(tmpPath, filePath);
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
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
