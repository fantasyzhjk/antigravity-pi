import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SESSIONS = 30;
const DEFAULT_PERSIST_DELAY_MS = 300;
const stateEvents = new EventEmitter();
stateEvents.setMaxListeners(50);

let stateCache = null;
let stateCachePath = null;
let persistTimer = null;
let persistDirty = false;

export function onStateChange(listener) {
  stateEvents.on("change", listener);
  return () => stateEvents.off("change", listener);
}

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

export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    // Windows NTFS fallback when another reader momentarily holds the target file
    fs.copyFileSync(tmp, filePath);
    try { fs.rmSync(tmp, { force: true }); } catch {}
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
    return data && data.port ? data : null;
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

function toMetaEntry(snapshot, updatedAt) {
  return {
    session: snapshot.session,
    conversationId: snapshot.conversationId || null,
    sessionFile: snapshot.sessionFile || null,
    state: snapshot.state || "exited",
    model: snapshot.model || "",
    thinking: snapshot.thinking || "",
    access: snapshot.access || "",
    cwd: snapshot.cwd || "",
    currentTask: String(snapshot.currentTask || "").slice(0, 200),
    currentTool: snapshot.currentTool || null,
    turnCount: Number(snapshot.turnCount || 0),
    userTurns: Number(snapshot.userTurns || 0),
    toolCallCount: Number(snapshot.toolCallCount || 0),
    startedAt: Number(snapshot.startedAt || 0),
    turnStartedAt: Number(snapshot.turnStartedAt || 0),
    lastError: snapshot.lastError || null,
    stats: snapshot.stats || null,
    recentSteps: Array.isArray(snapshot.recentSteps) ? snapshot.recentSteps.slice(-10) : [],
    outputPreview: String(snapshot.outputPreview || "").slice(0, 240),
    updatedAt,
  };
}

function schedulePersist(delayMs = DEFAULT_PERSIST_DELAY_MS) {
  persistDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(flushStateSync, delayMs);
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
    // non-fatal persist failure
  }
}

function ensureStateLoaded() {
  const filePath = getStatePath();
  if (stateCache && stateCachePath === filePath) return stateCache;

  let updatedAt = 0;
  const sessions = {};
  let migrated = false;
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      updatedAt = Number(raw?.updatedAt || 0);
      const rawSessions = raw?.sessions && typeof raw.sessions === "object" ? raw.sessions : {};
      for (const [k, s] of Object.entries(rawSessions)) {
        if (!s || typeof s !== "object") continue;
        if (Array.isArray(s.messages) || Array.isArray(s.liveTimeline)) migrated = true;
        const normalized = toMetaEntry({ ...s, session: s.session || k }, Number(s.updatedAt || updatedAt));
        // On fresh load, no child processes are alive yet; normalize stale active states.
        if (normalized.state === "working" || normalized.state === "starting") {
          normalized.state = "exited";
          normalized.currentTool = null;
          migrated = true;
        }
        sessions[k] = normalized;
      }
    }
  } catch {
    updatedAt = 0;
  }
  stateCache = { updatedAt, sessions };
  stateCachePath = filePath;
  if (migrated) schedulePersist(100);
  return stateCache;
}

export function readState() {
  return ensureStateLoaded();
}

export function upsertSessionState(snapshot, { persist = false } = {}) {
  if (!snapshot || !snapshot.session) return;
  const state = ensureStateLoaded();
  state.updatedAt = Date.now();
  state.sessions[snapshot.session] = toMetaEntry(snapshot, state.updatedAt);

  const keys = Object.keys(state.sessions);
  if (keys.length > MAX_SESSIONS) {
    keys
      .sort((a, b) => (state.sessions[b].updatedAt || 0) - (state.sessions[a].updatedAt || 0))
      .slice(MAX_SESSIONS)
      .forEach((k) => delete state.sessions[k]);
  }
  stateEvents.emit("change", state.updatedAt);
  if (persist) schedulePersist();
}

export function getSessionState(sessionKey) {
  if (!sessionKey) return null;
  return ensureStateLoaded().sessions[sessionKey] || null;
}

export function findSessionFile(sessionKey) {
  if (!sessionKey) return null;
  try {
    const dir = getSessionDir();
    if (!fs.existsSync(dir)) return null;
    const suffix = `_${sessionKey}.jsonl`;
    const matches = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && (d.name === `${sessionKey}.jsonl` || d.name.endsWith(suffix)))
      .map((d) => path.join(dir, d.name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return matches[0] || null;
  } catch {
    return null;
  }
}

export function deleteSessionHistory(sessionKey) {
  if (!sessionKey) return;
  const state = ensureStateLoaded();
  const recordedFile = state.sessions[sessionKey]?.sessionFile;
  if (recordedFile) {
    try { fs.rmSync(recordedFile, { force: true }); } catch {}
  }
  try {
    const dir = getSessionDir();
    if (fs.existsSync(dir)) {
      const suffix = `_${sessionKey}.jsonl`;
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (d.isFile() && (d.name === `${sessionKey}.jsonl` || d.name.endsWith(suffix))) {
          fs.rmSync(path.join(dir, d.name), { force: true });
        }
      }
    }
  } catch {}
  if (state.sessions[sessionKey]) {
    delete state.sessions[sessionKey];
    state.updatedAt = Date.now();
    stateEvents.emit("change", state.updatedAt);
    schedulePersist(50);
  }
}

export function clearInactiveSessions() {
  const state = ensureStateLoaded();
  const kept = {};
  for (const [k, s] of Object.entries(state.sessions)) {
    if (s && s.state === "working") kept[k] = s;
  }
  state.sessions = kept;
  state.updatedAt = Date.now();
  stateEvents.emit("change", state.updatedAt);
  schedulePersist(50);
  return state;
}
