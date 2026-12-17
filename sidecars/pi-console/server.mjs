#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  ACCESS_TO_MODE,
  MODE_TO_ACCESS,
  VALID_ACCESS,
  VALID_THINKING,
  loadSettings,
  saveSettings,
  getSettingsPath,
  sanitizeSettings,
} from "../../src/settings.mjs";
import {
  readState,
  onStateChange,
  getSessionState,
  flushStateSync,
  clearInactiveSessions,
  deleteSessionHistory,
  getRuntimePath,
  writeRuntimeInfo,
  removeRuntimeInfo,
} from "../../src/state-store.mjs";
import { listPiModels, resolvePiCommand } from "../../src/pi-launcher.mjs";
import { PiRpcSession } from "../../src/rpc-session.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");
const BIND_HOST = "127.0.0.1";
const PORT =
  parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || "", 10) || 8096;
const IDLE_REAP_MS =
  parseInt(process.env.ANTIGRAVITY_PI_IDLE_REAP_MS || "", 10) || 15 * 60 * 1000;
const RUN_TIMEOUT_SEC =
  parseInt(process.env.ANTIGRAVITY_PI_RUN_TIMEOUT_SEC || "", 10) || 3600;
const SSE_COALESCE_MS = 100;
const SSE_KEEPALIVE_MS = 25 * 1000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const warmSessions = new Map(); // sessionKey -> { sess: PiRpcSession, lastUsedAt: number }
const sseClients = new Set(); // Set<http.ServerResponse>
let sseBroadcastTimer = null;
let ssePendingUpdatedAt = 0;

function flushSseBroadcast() {
  sseBroadcastTimer = null;
  if (sseClients.size === 0) return;
  const payload = `event: state\ndata: ${JSON.stringify({ updatedAt: ssePendingUpdatedAt || Date.now() })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

onStateChange((updatedAt) => {
  ssePendingUpdatedAt = Math.max(ssePendingUpdatedAt, updatedAt || Date.now());
  if (sseClients.size === 0 || sseBroadcastTimer) return;
  sseBroadcastTimer = setTimeout(flushSseBroadcast, SSE_COALESCE_MS);
  sseBroadcastTimer.unref?.();
});

const sseKeepaliveTimer = setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(": keepalive\n\n");
    } catch {
      sseClients.delete(client);
    }
  }
}, SSE_KEEPALIVE_MS);
sseKeepaliveTimer.unref?.();

function normalizeKey(raw) {
  return (
    String(raw || "default")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-") || "default"
  );
}

function resolveScopedKey(sessionArg, convArg) {
  const conv = convArg ? normalizeKey(convArg) : "";
  const rawSess = sessionArg ? normalizeKey(sessionArg) : "";
  if (!conv) return rawSess || "default";
  if (!rawSess || rawSess === "default" || rawSess === conv) return conv;
  if (rawSess.startsWith(`${conv}-`)) return rawSess;
  return `${conv}-${rawSess}`;
}

function belongsToConv(item, convArg) {
  if (!convArg) return true;
  const conv = normalizeKey(convArg);
  const sid = String(item.session || item.sessionKey || "").toLowerCase();
  const cid = String(item.conversationId || "").toLowerCase();
  return cid === conv || sid === conv || sid.startsWith(`${conv}-`);
}

function sendJson(res, status, data) {
  if (res.headersSent) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function getMergedSessions({ conv = "", live = false } = {}) {
  const stored = readState();
  const merged = new Map();
  let maxUpdated = stored.updatedAt || 0;
  for (const [k, s] of Object.entries(stored.sessions)) {
    if (belongsToConv(s, conv)) merged.set(k, s);
  }
  for (const [k, entry] of warmSessions.entries()) {
    const data = live ? entry.sess.getLiveSnapshot() : entry.sess.getSummary();
    if (!belongsToConv(data, conv)) continue;
    const ts = Math.max(
      entry.lastUsedAt,
      entry.sess.turnStartedAt || 0,
      stored.sessions[k]?.updatedAt || 0
    );
    merged.set(k, { ...data, updatedAt: ts });
    if (ts > maxUpdated) maxUpdated = ts;
  }
  const sessions = [...merged.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { updatedAt: maxUpdated || Date.now(), sessions };
}

async function handleApiRun(body) {
  const message = String(body.message || "").trim();
  if (!message) throw new HttpError(400, "message is required");

  const key = resolveScopedKey(body.session, body.conversationId);
  const settings = loadSettings();
  const desiredAccess = body.mode ? MODE_TO_ACCESS[body.mode] : null;
  if (body.mode && !desiredAccess) {
    throw new HttpError(400, `Invalid mode "${body.mode}". Use execute, review, or chat.`);
  }

  const started = Date.now();
  const entry = warmSessions.get(key);
  let sess = entry?.sess || null;

  const prior = body.reset ? null : getSessionState(key);
  const lockedAccess = !body.reset ? (sess?.access || prior?.access || null) : null;
  if (lockedAccess && desiredAccess && lockedAccess !== desiredAccess) {
    const lockedMode = ACCESS_TO_MODE[lockedAccess] || lockedAccess;
    throw new HttpError(
      409,
      `Session "${key}" is locked to "${lockedAccess}" (mode: ${lockedMode}) and cannot switch to "${desiredAccess}" (mode: ${body.mode}). Omit --mode to keep "${lockedAccess}", pass --session <role> to open a separate "${desiredAccess}" session, or pass --reset to recreate.`
    );
  }
  const effectiveAccess = lockedAccess || desiredAccess || settings.defaultAccess;

  const resolvedCwd = body.cwd
    ? path.resolve(String(body.cwd))
    : sess?.cwd || prior?.cwd || process.cwd();
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new HttpError(400, `Workspace directory does not exist: ${resolvedCwd}`);
  }

  const needRestart =
    Boolean(body.reset) ||
    !sess ||
    sess.state === "exited" ||
    sess.state === "error" ||
    !samePath(resolvedCwd, sess.cwd);

  let reused = false;
  if (needRestart) {
    if (sess) {
      await sess.close().catch(() => {});
      warmSessions.delete(key);
    }
    if (body.reset) {
      deleteSessionHistory(key);
    }
    sess = new PiRpcSession({
      sessionKey: key,
      cwd: resolvedCwd,
      model: body.model || settings.defaultModel,
      thinking: body.thinking || settings.defaultThinking,
      access: effectiveAccess,
      noExtensions: settings.noExtensions,
      settings,
      publishState: true,
      persistSession: true,
    });
    await sess.start();
    warmSessions.set(key, { sess, lastUsedAt: Date.now() });
  } else {
    reused = true;
    entry.lastUsedAt = Date.now();
    if (body.model && body.model !== sess.model) {
      await sess.setModel(body.model);
    }
    if (body.thinking && body.thinking !== sess.thinking) {
      await sess.setThinking(body.thinking);
    }
  }

  await sess.send(message, "prompt");
  const wr = await sess.waitForSettled(RUN_TIMEOUT_SEC);
  const curEntry = warmSessions.get(key);
  if (curEntry) curEntry.lastUsedAt = Date.now();

  return {
    ok: !wr.error,
    session: key,
    reused,
    model: sess.model,
    thinking: sess.thinking,
    access: sess.access,
    cwd: sess.cwd,
    state: wr.state,
    elapsedMs: Date.now() - started,
    reply: wr.text || "",
    error: wr.error || null,
  };
}

async function runConnectivityTest(rawConfig) {
  const settings = sanitizeSettings(rawConfig || loadSettings());
  const started = Date.now();
  const sess = new PiRpcSession({
    sessionKey: "console-test",
    cwd: os.homedir(),
    model: settings.defaultModel,
    thinking: settings.defaultThinking,
    access: "no-tools",
    noExtensions: true,
    publishState: false,
    persistSession: false,
    settings,
  });

  try {
    await sess.start();
    await sess.send("Reply with exact text: PI_OK", "prompt");
    const res = await sess.waitForSettled(35);
    const elapsedMs = Date.now() - started;
    if (!res.settled) {
      return {
        ok: false,
        elapsedMs,
        model: sess.model,
        proxy: settings.proxyEnabled ? settings.proxyUrl : "(disabled)",
        error: "Timed out after 35s. Please check proxy URL or provider auth.",
      };
    }
    if (res.error) {
      return {
        ok: false,
        elapsedMs,
        model: sess.model,
        proxy: settings.proxyEnabled ? settings.proxyUrl : "(disabled)",
        error: res.error,
      };
    }
    return {
      ok: true,
      elapsedMs,
      model: sess.model,
      thinking: sess.thinking,
      proxy: settings.proxyEnabled ? settings.proxyUrl : "(disabled)",
      reply: res.text,
    };
  } finally {
    await sess.close().catch(() => {});
  }
}

// Reap idle Pi child processes after 15 minutes (disk memory stays intact)
const reapTimer = setInterval(async () => {
  const now = Date.now();
  for (const [key, entry] of warmSessions.entries()) {
    if (entry.sess.state !== "working" && now - entry.lastUsedAt > IDLE_REAP_MS) {
      warmSessions.delete(key);
      await entry.sess.close().catch(() => {});
    }
  }
}, 60 * 1000);
reapTimer.unref?.();

const server = http.createServer(async (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);
  try {
    const url = new URL(req.url || "/", `http://${BIND_HOST}:${PORT}`);
    const pathname = url.pathname;

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(fs.readFileSync(HTML_PATH, "utf8"));
      return;
    }

    if (req.method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true, pid: process.pid, warmSessions: warmSessions.size });
      return;
    }

    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      sseClients.add(res);
      const initialUpdatedAt = readState().updatedAt || Date.now();
      res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify({ updatedAt: initialUpdatedAt })}\n\n`);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "GET" && pathname === "/api/state") {
      sendJson(res, 200, getMergedSessions({ live: true }));
      return;
    }

    if (req.method === "POST" && pathname === "/api/state/clear") {
      const next = clearInactiveSessions();
      for (const [k, entry] of warmSessions.entries()) {
        if (entry.sess.state !== "working") {
          warmSessions.delete(k);
          await entry.sess.close().catch(() => {});
        }
      }
      sendJson(res, 200, { ok: true, updatedAt: next.updatedAt });
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      const conv = url.searchParams.get("conversationId") || "";
      const { sessions } = getMergedSessions({ conv, live: false });
      sendJson(res, 200, {
        ok: true,
        sessions: sessions.map((s) => ({
          session: s.session,
          state: s.state,
          model: s.model,
          thinking: s.thinking,
          access: s.access,
          turnCount: s.turnCount,
          toolCallCount: s.toolCallCount,
          currentTool: s.currentTool,
          recentSteps: s.recentSteps || [],
        })),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/run") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await handleApiRun(body));
      return;
    }

    if (req.method === "POST" && (pathname === "/api/steer" || pathname === "/api/follow-up")) {
      const body = await readJsonBody(req);
      const key = resolveScopedKey(body.session, body.conversationId);
      const entry = warmSessions.get(key);
      if (!entry || entry.sess.state === "exited") {
        sendJson(res, 404, { ok: false, error: `Session "${key}" is not running in memory.` });
        return;
      }
      const msg = String(body.message || "").trim();
      if (!msg) {
        sendJson(res, 400, { ok: false, error: "message is required" });
        return;
      }
      const delivery = pathname === "/api/steer" ? "steer" : "follow_up";
      entry.lastUsedAt = Date.now();
      await entry.sess.send(msg, delivery);
      sendJson(res, 200, { ok: true, delivered: delivery, session: key });
      return;
    }

    if (req.method === "POST" && pathname === "/api/abort") {
      const body = await readJsonBody(req);
      const key = resolveScopedKey(body.session, body.conversationId);
      const entry = warmSessions.get(key);
      if (!entry) {
        sendJson(res, 404, { ok: false, error: `Session "${key}" is not active.` });
        return;
      }
      await entry.sess.abort();
      sendJson(res, 200, { ok: true, session: key, state: entry.sess.state });
      return;
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      const body = await readJsonBody(req);
      const key = resolveScopedKey(body.session, body.conversationId);
      const entry = warmSessions.get(key);
      if (entry) {
        warmSessions.delete(key);
        await entry.sess.close().catch(() => {});
      }
      deleteSessionHistory(key);
      sendJson(res, 200, { ok: true, reset: true, session: key });
      return;
    }

    if (req.method === "GET" && pathname === "/api/settings") {
      const settings = loadSettings();
      sendJson(res, 200, {
        settings,
        validThinking: VALID_THINKING,
        validAccess: VALID_ACCESS,
        settingsPath: getSettingsPath(),
        runtimePath: getRuntimePath(),
        piCommand: resolvePiCommand(settings.piBin).label,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      const body = await readJsonBody(req);
      sendJson(res, 200, {
        ok: true,
        settings: saveSettings(body),
        settingsPath: getSettingsPath(),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/models") {
      const provider = url.searchParams.get("provider") || undefined;
      const filter = url.searchParams.get("filter") || undefined;
      const settings = loadSettings();
      sendJson(res, 200, { ok: true, models: await listPiModels({ provider, filter, settings }) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/test") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await runConnectivityTest(body));
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  } catch (err) {
    sendJson(res, err?.status || 500, { ok: false, error: err?.message || String(err) });
  }
});

server.listen(PORT, BIND_HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  writeRuntimeInfo({ host: BIND_HOST, port: actualPort, pid: process.pid, startedAt: Date.now() });
  console.error(`[pi-console] listening on http://${BIND_HOST}:${actualPort}`);
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(reapTimer);
  clearInterval(sseKeepaliveTimer);
  if (sseBroadcastTimer) {
    clearTimeout(sseBroadcastTimer);
    sseBroadcastTimer = null;
  }
  for (const client of sseClients) {
    try { client.end(); } catch {}
  }
  sseClients.clear();
  removeRuntimeInfo(process.pid);
  const all = [...warmSessions.values()];
  warmSessions.clear();
  await Promise.all(all.map((e) => e.sess.close().catch(() => {})));
  flushStateSync();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
