#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  loadSettings,
  saveSettings,
  getSettingsPath,
  sanitizeSettings,
} from "../../src/settings.mjs";
import {
  readState,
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
const IDLE_REAP_MS = 15 * 60 * 1000;

const MODE_TO_ACCESS = {
  review: "read-only",
  execute: "workspace-write",
  chat: "no-tools",
};

const warmSessions = new Map(); // sessionKey -> { sess: PiRpcSession, lastUsedAt: number }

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

async function handleApiRun(body) {
  const message = String(body.message || "").trim();
  if (!message) throw new Error("message is required");

  const key = resolveScopedKey(body.session, body.conversationId);
  const settings = loadSettings();
  const desiredAccess = body.mode ? MODE_TO_ACCESS[body.mode] : null;
  if (body.mode && !desiredAccess) {
    throw new Error(`Invalid mode "${body.mode}". Use review, execute, or chat.`);
  }

  const started = Date.now();
  const entry = warmSessions.get(key);
  let sess = entry?.sess || null;

  const resolvedCwd = body.cwd
    ? path.resolve(String(body.cwd))
    : sess?.cwd || process.cwd();
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${resolvedCwd}`);
  }

  const needRestart =
    Boolean(body.reset) ||
    !sess ||
    sess.state === "exited" ||
    sess.state === "error" ||
    (desiredAccess && sess.access !== desiredAccess) ||
    resolvedCwd !== sess.cwd;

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
      access: desiredAccess || settings.defaultAccess,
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
  const wr = await sess.waitForSettled(3600);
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

    if (req.method === "GET" && pathname === "/api/state") {
      const disk = readState();
      const merged = { ...disk.sessions };
      let maxUpdated = disk.updatedAt || 0;
      for (const [k, entry] of warmSessions.entries()) {
        const snap = entry.sess.getLiveSnapshot();
        const ts = Math.max(entry.lastUsedAt, snap.turnStartedAt || 0, disk.sessions[k]?.updatedAt || 0);
        merged[k] = { ...snap, updatedAt: ts };
        if (ts > maxUpdated) maxUpdated = ts;
      }
      const sessions = Object.values(merged).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      sendJson(res, 200, { updatedAt: maxUpdated || Date.now(), sessions });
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
      const disk = readState();
      const merged = new Map();
      for (const s of Object.values(disk.sessions)) {
        if (belongsToConv(s, conv)) merged.set(s.session, s);
      }
      for (const [k, entry] of warmSessions.entries()) {
        const sum = entry.sess.getSummary();
        if (belongsToConv(sum, conv)) merged.set(k, sum);
      }
      sendJson(res, 200, {
        ok: true,
        sessions: [...merged.values()].map((s) => ({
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
      sendJson(res, 200, {
        settings: loadSettings(),
        settingsPath: getSettingsPath(),
        runtimePath: getRuntimePath(),
        piCommand: resolvePiCommand().label,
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
      sendJson(res, 200, { ok: true, models: await listPiModels({ provider, filter }) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/test") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await runConnectivityTest(body));
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || String(err) });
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
  removeRuntimeInfo(process.pid);
  const all = [...warmSessions.values()];
  warmSessions.clear();
  await Promise.all(all.map((e) => e.sess.close().catch(() => {})));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
