#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { readRuntimeInfo } from "./state-store.mjs";

function parseArgs(argv) {
  const out = { command: "run", reset: false, positional: [] };
  const subcmds = new Set(["run", "config", "models", "status", "reset", "steer", "follow-up", "abort"]);
  let start = 0;
  if (argv.length > 0 && subcmds.has(argv[0])) {
    out.command = argv[0];
    start = 1;
  }
  for (let i = start; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--conversation" || a === "--conversation-id") out.conversationId = argv[++i];
    else if (a === "--session") out.session = argv[++i];
    else if (a === "--cwd") out.cwd = argv[++i];
    else if (a === "--mode") out.mode = argv[++i];
    else if (a === "--model") out.model = argv[++i];
    else if (a === "--thinking") out.thinking = argv[++i];
    else if (a === "--message" || a === "-m") out.message = argv[++i];
    else if (a === "--message-file" || a === "-f") out.messageFile = argv[++i];
    else if (a === "--provider") out.provider = argv[++i];
    else if (a === "--filter") out.filter = argv[++i];
    else if (a === "--reset") out.reset = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (!a.startsWith("-")) out.positional.push(a);
  }
  return out;
}

function getEndpoint() {
  const info = readRuntimeInfo();
  if (!info || !info.port) {
    throw new Error(
      "Pi Console sidecar is not running (no runtime file found). Please enable or reload the antigravity-pi plugin in Antigravity."
    );
  }
  return { host: info.host || "127.0.0.1", port: Number(info.port) };
}

function requestSidecar(method, urlPath, bodyObj = null, { noTimeout = false } = {}) {
  const { host, port } = getEndpoint();
  const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), "utf8") : null;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method,
        path: urlPath,
        headers: payload
          ? {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Length": payload.length,
            }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          if (res.statusCode >= 400) {
            reject(new Error(parsed?.error || `Sidecar HTTP ${res.statusCode}: ${text}`));
          } else {
            resolve(parsed);
          }
        });
      }
    );

    if (noTimeout) {
      req.setTimeout(0);
    } else {
      req.setTimeout(20000, () => {
        req.destroy(new Error(`Sidecar request timed out (${method} ${urlPath})`));
      });
    }

    req.on("error", (err) => {
      reject(
        new Error(
          `Failed to connect to Pi Console sidecar at http://${host}:${port} (${err.code || err.message}). Please reload or restart Antigravity.`
        )
      );
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function resolveMessage(args) {
  let msg = args.message || "";
  if (!msg && args.messageFile) {
    msg = fs.readFileSync(path.resolve(args.messageFile), "utf8");
  }
  return msg.trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        "Usage (connects to warm Pi Console sidecar):",
        "  node cli.mjs [run] --conversation <uuid> --cwd <dir> [--mode review|execute|chat] [--model <provider/id>] [--thinking <lvl>] [--session <suffix>] [--reset] (--message <text> | --message-file <path>)",
        "  node cli.mjs config",
        "  node cli.mjs models [--provider <p>] [--filter <text>]",
        "  node cli.mjs status --conversation <uuid>",
        "  node cli.mjs steer --conversation <uuid> [--session <suffix>] --message <text>",
        "  node cli.mjs follow-up --conversation <uuid> [--session <suffix>] --message <text>",
        "  node cli.mjs abort --conversation <uuid> [--session <suffix>]",
        "  node cli.mjs reset --conversation <uuid> [--session <suffix>]",
      ].join("\n")
    );
    return;
  }

  if (args.command === "config") {
    const res = await requestSidecar("GET", "/api/settings");
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (args.command === "models") {
    const q = new URLSearchParams();
    if (args.provider) q.set("provider", args.provider);
    const filter = args.filter || args.positional[0];
    if (filter) q.set("filter", filter);
    const qs = q.toString() ? `?${q.toString()}` : "";
    const res = await requestSidecar("GET", `/api/models${qs}`);
    console.log(JSON.stringify(res.models || [], null, 2));
    return;
  }

  if (args.command === "status") {
    const q = args.conversationId ? `?conversationId=${encodeURIComponent(args.conversationId)}` : "";
    const res = await requestSidecar("GET", `/api/status${q}`);
    console.log(JSON.stringify(res.sessions || [], null, 2));
    return;
  }

  if (args.command === "reset") {
    const res = await requestSidecar("POST", "/api/reset", {
      conversationId: args.conversationId,
      session: args.session,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (args.command === "abort") {
    const res = await requestSidecar("POST", "/api/abort", {
      conversationId: args.conversationId,
      session: args.session,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (args.command === "steer" || args.command === "follow-up") {
    const message = resolveMessage(args);
    if (!message) {
      console.error(`Error: --message or --message-file is required for ${args.command}.`);
      process.exit(2);
    }
    const res = await requestSidecar("POST", `/api/${args.command}`, {
      conversationId: args.conversationId,
      session: args.session,
      message,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  // Default: run
  const message = resolveMessage(args);
  if (!message) {
    console.error("Error: --message or --message-file is required.");
    process.exit(2);
  }

  const res = await requestSidecar(
    "POST",
    "/api/run",
    {
      conversationId: args.conversationId,
      session: args.session,
      cwd: args.cwd ? path.resolve(args.cwd) : process.cwd(),
      mode: args.mode,
      model: args.model,
      thinking: args.thinking,
      reset: args.reset,
      message,
    },
    { noTimeout: true }
  );

  const elapsedSec = ((res.elapsedMs || 0) / 1000).toFixed(1);
  const tag = res.reused ? "warm" : "cold";
  console.log(
    `[pi] session=${res.session} (${tag}) model=${res.model} thinking=${res.thinking} access=${res.access} elapsed=${elapsedSec}s`
  );
  console.log("---");
  if (res.error) console.error(`[pi error] ${res.error}`);
  if (res.reply) console.log(res.reply);
  process.exit(res.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`[pi fatal] ${err?.message || String(err)}`);
  process.exit(1);
});
