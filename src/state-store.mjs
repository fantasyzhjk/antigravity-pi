import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_SESSIONS = 30;
const DEFAULT_PERSIST_DELAY_MS = 300;
const stateEvents = new EventEmitter();
stateEvents.setMaxListeners(50);

export function onStateChange(listener) {
  stateEvents.on("change", listener);
  return () => stateEvents.off("change", listener);
}

function notifyStateChange(updatedAt) {
  stateEvents.emit("change", updatedAt);
}

let stateCache = null;
let stateCachePath = null;
let persistTimer = null;
let persistInFlight = null;
let persistDirty = false;

export function resolveConfigPath(envVar, defaultName) {
  const override = process.env[envVar]?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".gemini", "config", defaultName);
}

export function getSessionDir() {
  return resolveConfigPath("ANTIGRAVITY_PI_SESSION_DIR", "antigravity-pi-sessions");
}

export function getRuntimePath() {
  return resolveConfigPath("ANTIGRAVITY_PI_RUNTIME_PATH", "antigravity-pi-runtime.json");
}

export function getStatePath() {
  return resolveConfigPath("ANTIGRAVITY_PI_STATE_PATH", "antigravity-pi-state.json");
}

function makeTempPath(filePath) {
  return `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
}

export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = makeTempPath(filePath);
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    // Windows NTFS fallback when another reader momentarily holds the target file
    fs.copyFileSync(tmp, filePath);
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

async function atomicWriteFileAsync(filePath, content) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = makeTempPath(filePath);
  await fsp.writeFile(tmp, content, "utf8");
  try {
    await fsp.rename(tmp, filePath);
  } catch {
    try {
      await fsp.copyFile(tmp, filePath);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }
}

export function writeRuntimeInfo(info) {
  atomicWriteFile(getRuntimePath(), `${JSON.stringify(info, null, 2)}\n`);
}

export function readRuntimeInfo() {
  const filePath = getRuntimePath();
  try {
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!data || !data.port) return null;
    return data;
  } catch {
    return null;
  }
}

export function removeRuntimeInfo(expectedPid) {
  const filePath = getRuntimePath();
  try {
    if (!fs.existsSync(filePath)) return;
    if (expectedPid !== undefined) {
      const cur = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (cur && cur.pid !== expectedPid) return;
    }
    fs.rmSync(filePath, { force: true });
  } catch {}
}

function ensureStateLoaded() {
  const filePath = getStatePath();
  if (stateCache && stateCachePath === filePath) {
    return stateCache;
  }
  let loaded = { updatedAt: 0, sessions: {} };
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const sessions = raw?.sessions && typeof raw.sessions === "object" ? raw.sessions : {};
      // On fresh load, no child processes are alive yet; normalize stale active states.
      for (const s of Object.values(sessions)) {
        if (s && (s.state === "working" || s.state === "starting")) {
          s.state = "exited";
          s.currentTool = null;
          s.liveTimeline = [];
        }
      }
      loaded = { updatedAt: Number(raw?.updatedAt || 0), sessions };
    }
  } catch {
    loaded = { updatedAt: 0, sessions: {} };
  }
  stateCache = loaded;
  stateCachePath = filePath;
  return stateCache;
}

function drainPersist() {
  if (persistInFlight) return persistInFlight;
  persistInFlight = (async () => {
    while (persistDirty) {
      persistDirty = false;
      const targetPath = getStatePath();
      const payload = JSON.stringify(ensureStateLoaded());
      await atomicWriteFileAsync(targetPath, payload).catch(() => {});
    }
  })().finally(() => {
    persistInFlight = null;
    if (persistDirty) schedulePersist(50);
  });
  return persistInFlight;
}

function schedulePersist(delayMs = DEFAULT_PERSIST_DELAY_MS) {
  persistDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void drainPersist();
  }, delayMs);
  persistTimer.unref?.();
}

export function flushStateSync() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!stateCache || !persistDirty) return;
  persistDirty = false;
  try {
    atomicWriteFile(stateCachePath || getStatePath(), JSON.stringify(stateCache));
  } catch {
    // non-fatal shutdown flush
  }
}

export function readState() {
  return ensureStateLoaded();
}

export function upsertSessionState(snapshot, { persist = false } = {}) {
  if (!snapshot || !snapshot.session) return;
  const state = ensureStateLoaded();
  state.updatedAt = Date.now();
  state.sessions[snapshot.session] = {
    ...snapshot,
    updatedAt: state.updatedAt,
  };

  const keys = Object.keys(state.sessions);
  if (keys.length > MAX_SESSIONS) {
    keys
      .sort((a, b) => (state.sessions[b].updatedAt || 0) - (state.sessions[a].updatedAt || 0))
      .slice(MAX_SESSIONS)
      .forEach((k) => delete state.sessions[k]);
  }
  notifyStateChange(state.updatedAt);
  if (persist) {
    schedulePersist();
  }
}

export function getSessionState(sessionKey) {
  if (!sessionKey) return null;
  return ensureStateLoaded().sessions[sessionKey] || null;
}

export function deleteSessionHistory(sessionKey) {
  if (!sessionKey) return;
  try {
    const dir = getSessionDir();
    if (fs.existsSync(dir)) {
      const suffix = `_${sessionKey}.jsonl`;
      for (const f of fs.readdirSync(dir)) {
        if (f === `${sessionKey}.jsonl` || f.endsWith(suffix)) {
          fs.rmSync(path.join(dir, f), { force: true });
        }
      }
    }
  } catch {}
  const state = ensureStateLoaded();
  if (state.sessions[sessionKey]) {
    delete state.sessions[sessionKey];
    state.updatedAt = Date.now();
    notifyStateChange(state.updatedAt);
    schedulePersist(50);
  }
}

export function clearInactiveSessions() {
  const state = ensureStateLoaded();
  const kept = {};
  for (const [k, s] of Object.entries(state.sessions)) {
    if (s && s.state === "working") {
      kept[k] = s;
    }
  }
  state.sessions = kept;
  state.updatedAt = Date.now();
  notifyStateChange(state.updatedAt);
  schedulePersist(50);
  return state;
}
