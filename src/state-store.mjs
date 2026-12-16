import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SESSIONS = 30;

export function getSessionDir() {
  if (process.env.ANTIGRAVITY_PI_SESSION_DIR?.trim()) {
    return path.resolve(process.env.ANTIGRAVITY_PI_SESSION_DIR.trim());
  }
  return path.join(os.homedir(), ".gemini", "config", "antigravity-pi-sessions");
}

export function getRuntimePath() {
  if (process.env.ANTIGRAVITY_PI_RUNTIME_PATH?.trim()) {
    return path.resolve(process.env.ANTIGRAVITY_PI_RUNTIME_PATH.trim());
  }
  return path.join(os.homedir(), ".gemini", "config", "antigravity-pi-runtime.json");
}

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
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

export function getStatePath() {
  if (process.env.ANTIGRAVITY_PI_STATE_PATH?.trim()) {
    return path.resolve(process.env.ANTIGRAVITY_PI_STATE_PATH.trim());
  }
  return path.join(os.homedir(), ".gemini", "config", "antigravity-pi-state.json");
}

export function readState() {
  const filePath = getStatePath();
  try {
    if (!fs.existsSync(filePath)) {
      return { updatedAt: 0, sessions: {} };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      updatedAt: Number(raw?.updatedAt || 0),
      sessions: raw?.sessions && typeof raw.sessions === "object" ? raw.sessions : {},
    };
  } catch {
    return { updatedAt: 0, sessions: {} };
  }
}

function writeStateAtomic(state) {
  atomicWriteFile(getStatePath(), JSON.stringify(state));
}

export function upsertSessionState(snapshot) {
  if (!snapshot || !snapshot.session) return;
  try {
    const state = readState();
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
    writeStateAtomic(state);
  } catch {
    // non-fatal telemetry write
  }
}

export function getSessionState(sessionKey) {
  if (!sessionKey) return null;
  const state = readState();
  return state.sessions[sessionKey] || null;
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
  try {
    const state = readState();
    if (state.sessions[sessionKey]) {
      delete state.sessions[sessionKey];
      state.updatedAt = Date.now();
      writeStateAtomic(state);
    }
  } catch {}
}

export function clearInactiveSessions() {
  const state = readState();
  const kept = {};
  for (const [k, s] of Object.entries(state.sessions)) {
    if (s && s.state === "working") {
      kept[k] = s;
    }
  }
  const next = { updatedAt: Date.now(), sessions: kept };
  writeStateAtomic(next);
  return next;
}
