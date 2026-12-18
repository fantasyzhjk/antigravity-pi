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
  findSessionFile,
  flushStateSync,
  clearInactiveSessions,
  deleteSessionHistory,
  getRuntimePath,
  writeRuntimeInfo,
  removeRuntimeInfo,
} from "../../src/state-store.mjs";
import { resolvePiCommand } from "../../src/pi-launcher.mjs";
import {
  PiRpcSession,
  extractCompactStats,
  mapAgentMessagesToUi,
} from "../../src/rpc-session.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");
const VENDOR_DIR = path.join(__dirname, "vendor");
const VENDOR_FILES = new Set([
  "marked.umd.js",
  "purify.min.js",
  "highlight.min.js",
  "diff.min.js",
  "morphdom-umd.min.js",
]);
const BIND_HOST = "127.0.0.1";
const PORT =
  parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || "", 10) || 8096;
const IDLE_REAP_MS =
  parseInt(process.env.ANTIGRAVITY_PI_IDLE_REAP_MS || "", 10) || 15 * 60 * 1000;
const UTILITY_IDLE_REAP_MS = 5 * 60 * 1000;
const MAX_HISTORY_CACHE = 10;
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
const historyCache = new Map(); // sessionKey -> { updatedAt: number, fileMtimeMs: number, fileSize: number, session: object }
let utilitySess = null;
let utilityLastUsedAt = 0;
let utilityBusy = 0;
let utilityQueue = Promise.resolve();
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

function formatTokenCount(n) {
  const num = Number(n || 0);
  if (!num) return "";
  if (num >= 1_000_000) return `${+(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return String(num);
}

function computeSupportedThinking(model) {
  if (model?.reasoning === false) return ["off"];
  if (model?.thinkingLevelMap && typeof model.thinkingLevelMap === "object") {
    const levels = VALID_THINKING.filter((lvl) => model.thinkingLevelMap[lvl] != null);
    if (levels.length) return levels;
  }
  return [...VALID_THINKING];
}

async function closeUtilitySessionNow() {
  const s = utilitySess;
  utilitySess = null;
  if (s) await s.close().catch(() => {});
}

function closeUtilitySession() {
  const next = utilityQueue.then(closeUtilitySessionNow, closeUtilitySessionNow);
  utilityQueue = next.catch(() => {});
  return next;
}

function runWithUtility(fn) {
  const run = async () => {
    utilityBusy += 1;
    try {
      if (!utilitySess || utilitySess.state !== "idle") {
        await closeUtilitySessionNow();
        const fresh = new PiRpcSession({
          sessionKey: "console-utility",
          cwd: os.homedir(),
          model: "",
          thinking: "",
          access: "no-tools",
          noExtensions: true,
          publishState: false,
          persistSession: false,
          settings: loadSettings(),
        });
        utilitySess = fresh;
        try {
          await fresh.start();
        } catch (err) {
          if (utilitySess === fresh) utilitySess = null;
          await fresh.close().catch(() => {});
          throw err;
        }
      }
      utilityLastUsedAt = Date.now();
      try {
        return await fn(utilitySess);
      } catch (err) {
        if (utilitySess && utilitySess.state !== "idle") {
          await closeUtilitySessionNow();
        }
        throw err;
      } finally {
        utilityLastUsedAt = Date.now();
      }
    } finally {
      utilityBusy -= 1;
    }
  };
  const next = utilityQueue.then(run, run);
  utilityQueue = next.catch(() => {});
  return next;
}

function setHistoryCache(key, entry) {
  historyCache.delete(key);
  historyCache.set(key, entry);
  while (historyCache.size > MAX_HISTORY_CACHE) {
    const oldest = historyCache.keys().next().value;
    historyCache.delete(oldest);
  }
}

async function loadSessionDetail(key) {
  if (!key) throw new HttpError(400, "key is required");
  const warm = warmSessions.get(key);
  if (warm) return warm.sess.getLiveSnapshot();

  const meta = getSessionState(key);
  if (!meta) throw new HttpError(404, `Session "${key}" not found.`);

  const sessionFile =
    meta.sessionFile && fs.existsSync(meta.sessionFile) ? meta.sessionFile : findSessionFile(key);
  if (!sessionFile) {
    return { ...meta, messages: [], liveTimeline: [] };
  }

  let fileStat = null;
  try {
    fileStat = await fs.promises.stat(sessionFile);
  } catch {
    return { ...meta, messages: [], liveTimeline: [] };
  }

  const cached = historyCache.get(key);
  if (
    cached &&
    cached.updatedAt >= (meta.updatedAt || 0) &&
    cached.fileMtimeMs === fileStat.mtimeMs &&
    cached.fileSize === fileStat.size
  ) {
    return { ...meta, ...cached.session };
  }

  const loaded = await runWithUtility(async (util) => {
    const sw = await util.sendCommand("switch_session", { sessionPath: sessionFile }, 20000);
    if (sw?.cancelled) {
      return {
        messages: [],
        stats: meta.stats || null,
        turnCount: meta.turnCount || 0,
        userTurns: meta.userTurns || 0,
        toolCallCount: meta.toolCallCount || 0,
      };
    }
    const [msgRes, statsRes] = await Promise.all([
      util.sendCommand("get_messages", {}, 25000).catch(() => ({ messages: [] })),
      util.sendCommand("get_session_stats", {}, 15000).catch(() => null),
    ]);
    const mapped = mapAgentMessagesToUi(msgRes?.messages);
    const stats = extractCompactStats(statsRes) || meta.stats || null;
    return {
      messages: mapped.messages,
      turnCount: mapped.turnCount || meta.turnCount || 0,
      userTurns: mapped.messages.filter((m) => m.role === "user").length,
      toolCallCount: mapped.toolCallCount || meta.toolCallCount || 0,
      stats,
    };
  });

  const detail = {
    ...meta,
    sessionFile,
    stats: loaded.stats,
    turnCount: loaded.turnCount,
    userTurns: loaded.userTurns,
    toolCallCount: loaded.toolCallCount,
    messages: loaded.messages,
    liveTimeline: [],
  };
  setHistoryCache(key, {
    updatedAt: meta.updatedAt || 0,
    fileMtimeMs: fileStat.mtimeMs,
    fileSize: fileStat.size,
    session: detail,
  });
  return detail;
}

async function fetchAvailableModels({ provider, filter } = {}) {
  const { modelsRes, levelsRes } = await runWithUtility(async (util) => {
    const [mRes, lRes] = await Promise.all([
      util.sendCommand("get_available_models", {}, 15000),
      util.sendCommand("get_available_thinking_levels", {}, 10000).catch(() => null),
    ]);
    return { modelsRes: mRes, levelsRes: lRes };
  });
  const raw = Array.isArray(modelsRes?.models) ? modelsRes.models : [];
  const models = [];
  for (const m of raw) {
    if (!m?.provider || !m?.id) continue;
    const fullId = `${m.provider}/${m.id}`;
    if (provider && m.provider.toLowerCase() !== provider.toLowerCase()) continue;
    if (filter && !fullId.toLowerCase().includes(filter.toLowerCase())) continue;
    models.push({
      provider: m.provider,
      model: m.id,
      name: m.name || m.id,
      fullId,
      context: formatTokenCount(m.contextWindow),
      contextWindow: Number(m.contextWindow || 0),
      maxOut: formatTokenCount(m.maxTokens),
      reasoning: m.reasoning !== false,
      thinkingLevels: computeSupportedThinking(m),
    });
  }
  const defaultThinkingLevels =
    Array.isArray(levelsRes?.levels) && levelsRes.levels.length ? levelsRes.levels : [...VALID_THINKING];
  return { models, defaultThinkingLevels };
}

function getMergedSessions({ conv = "" } = {}) {
  const stored = readState();
  const merged = new Map();
  let maxUpdated = stored.updatedAt || 0;
  for (const [k, s] of Object.entries(stored.sessions)) {
    if (!belongsToConv(s, conv)) continue;
    const isAlive = warmSessions.has(k);
    if (!isAlive && s.state !== "exited" && s.state !== "error") {
      merged.set(k, { ...s, state: "exited", currentTool: null });
    } else {
      merged.set(k, s);
    }
  }
  for (const [k, entry] of warmSessions.entries()) {
    const data = entry.sess.getSummary();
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

async function handleApiRun(body, { signal } = {}) {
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

  historyCache.delete(key);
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
    if (signal?.aborted) {
      await sess.close().catch(() => {});
      return { ok: false, session: key, reused: false, state: "exited", elapsedMs: Date.now() - started, reply: "", error: "Client disconnected" };
    }
    warmSessions.set(key, { sess, lastUsedAt: Date.now() });
  } else {
    if (sess.state === "working") {
      throw new HttpError(
        409,
        `Session "${key}" is currently working. Use steer/follow-up, abort, or pass --session <role> to run in parallel.`
      );
    }
    reused = true;
    entry.lastUsedAt = Date.now();
    if (body.model && body.model !== sess.model) {
      await sess.setModel(body.model);
    }
    if (body.thinking && body.thinking !== sess.thinking) {
      await sess.setThinking(body.thinking);
    }
  }

  const onClientAbort = () => {
    if (sess && sess.state === "working") {
      void sess.abort().catch(() => {});
    }
  };
  signal?.addEventListener("abort", onClientAbort, { once: true });
  let wr;
  try {
    if (signal?.aborted) {
      return { ok: false, session: key, reused, state: sess.state, elapsedMs: Date.now() - started, reply: "", error: "Client disconnected" };
    }
    await sess.send(message, "prompt");
    wr = await sess.waitForSettled(RUN_TIMEOUT_SEC);
  } finally {
    signal?.removeEventListener("abort", onClientAbort);
  }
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
  if (utilitySess && utilityBusy === 0 && now - utilityLastUsedAt > UTILITY_IDLE_REAP_MS) {
    await closeUtilitySession();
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

    if (req.method === "GET" && pathname.startsWith("/vendor/")) {
      const file = pathname.slice("/vendor/".length);
      if (VENDOR_FILES.has(file)) {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(fs.readFileSync(path.join(VENDOR_DIR, file)));
        return;
      }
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
      sendJson(res, 200, getMergedSessions());
      return;
    }

    if (req.method === "GET" && pathname === "/api/session") {
      const key = url.searchParams.get("key") || "";
      sendJson(res, 200, { ok: true, session: await loadSessionDetail(key) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/state/clear") {
      historyCache.clear();
      const toClose = [];
      for (const [k, entry] of warmSessions.entries()) {
        if (entry.sess.state !== "working") {
          warmSessions.delete(k);
          toClose.push(entry.sess.close().catch(() => {}));
        }
      }
      await Promise.all(toClose);
      const next = clearInactiveSessions();
      sendJson(res, 200, { ok: true, updatedAt: next.updatedAt });
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      const conv = url.searchParams.get("conversationId") || "";
      const { sessions } = getMergedSessions({ conv });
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
      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });
      const result = await handleApiRun(body, { signal: ac.signal });
      if (!res.writableEnded) sendJson(res, 200, result);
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
      historyCache.delete(key);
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
      const saved = saveSettings(body);
      await closeUtilitySession();
      sendJson(res, 200, {
        ok: true,
        settings: saved,
        settingsPath: getSettingsPath(),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/models") {
      const provider = url.searchParams.get("provider") || undefined;
      const filter = url.searchParams.get("filter") || undefined;
      const { models, defaultThinkingLevels } = await fetchAvailableModels({ provider, filter });
      sendJson(res, 200, { ok: true, models, defaultThinkingLevels });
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
  await Promise.all([
    ...all.map((e) => e.sess.close().catch(() => {})),
    closeUtilitySessionNow(),
  ]);
  flushStateSync();
  server.close(() => process.exit(0));
  setTimeout(() => {
    flushStateSync();
    process.exit(0);
  }, 3500).unref();
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
