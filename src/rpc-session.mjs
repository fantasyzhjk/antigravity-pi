import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { resolvePiCommand } from "./pi-launcher.mjs";
import { buildPiEnv, loadSettings } from "./settings.mjs";
import { getSessionDir, upsertSessionState } from "./state-store.mjs";

const UUID_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-|$)/i;

const READ_ONLY_TOOLS = "read,grep,find,ls";
const MAX_MESSAGES = 60;
const MAX_TEXT_LEN = 24000;
const MAX_THINKING_LEN = 6000;
const MAX_TOOLS_PER_TURN = 80;
const MAX_TOOL_OUTPUT_LEN = 4000;
const MAX_TIMELINE_ITEMS = 80;

function extractToolResultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result.slice(0, MAX_TOOL_OUTPUT_LEN);
  if (Array.isArray(result.content)) {
    const joined = result.content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    return joined.slice(0, MAX_TOOL_OUTPUT_LEN);
  }
  if (typeof result.text === "string") return result.text.slice(0, MAX_TOOL_OUTPUT_LEN);
  try {
    return JSON.stringify(result, null, 2).slice(0, MAX_TOOL_OUTPUT_LEN);
  } catch {
    return "";
  }
}

function formatToolArgsFull(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.command === "string" && args.command.trim()) return args.command.trim();
  try {
    return JSON.stringify(args, null, 2).slice(0, 1200);
  } catch {
    return "";
  }
}

function summarizeToolArgs(toolName, args) {
  if (!args || typeof args !== "object") return "";
  const rawPath = args.path || args.file || args.filePath || args.target || args.dir || args.directory;
  if (typeof rawPath === "string" && rawPath.trim()) {
    const clean = rawPath.trim().replace(/\\/g, "/");
    const parts = clean.split("/").filter(Boolean);
    const shortPath = parts.length > 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : clean;
    const rawStart = args.offset ?? args.startLine;
    const startNum = rawStart !== null && rawStart !== undefined && rawStart !== "" ? Number(rawStart) : NaN;
    if (Number.isFinite(startNum)) {
      const rawLimit = args.limit;
      const rawEnd = args.endLine;
      const endNum =
        rawLimit !== null && rawLimit !== undefined && rawLimit !== ""
          ? startNum + Number(rawLimit) - 1
          : rawEnd !== null && rawEnd !== undefined && rawEnd !== ""
            ? Number(rawEnd)
            : NaN;
      return Number.isFinite(endNum) ? `${shortPath} #L${startNum}-${endNum}` : `${shortPath} #L${startNum}`;
    }
    return shortPath;
  }
  const pattern = args.pattern || args.query || args.glob || args.regex;
  if (typeof pattern === "string" && pattern.trim()) {
    const scope = typeof args.path === "string" && args.path ? ` in ${path.basename(args.path)}` : "";
    return `${pattern.trim().slice(0, 60)}${scope}`;
  }
  if (typeof args.command === "string" && args.command.trim()) {
    const cmd = args.command.trim().replace(/\s+/g, " ");
    return cmd.length > 72 ? `${cmd.slice(0, 72)}...` : cmd;
  }
  for (const val of Object.values(args)) {
    if (typeof val === "string" && val.trim()) {
      const s = val.trim().replace(/\s+/g, " ");
      return s.length > 60 ? `${s.slice(0, 60)}...` : s;
    }
  }
  return "";
}

/**
 * Convert Pi RPC `get_messages` (`AgentMessage[]`) into UI turn timeline items.
 */
export function mapAgentMessagesToUi(agentMessages) {
  if (!Array.isArray(agentMessages) || !agentMessages.length) {
    return { messages: [], turnCount: 0, toolCallCount: 0, lastText: "" };
  }
  const resultsById = new Map();
  for (const m of agentMessages) {
    if (m?.role === "toolResult" && m.toolCallId) {
      resultsById.set(m.toolCallId, {
        output: extractToolResultText(m),
        isError: Boolean(m.isError),
        durationMs: Number(m.durationMs || 0) || undefined,
      });
    }
  }

  const messages = [];
  let seq = 0;
  let turnCount = 0;
  let toolCallCount = 0;
  let lastText = "";
  let curAsst = null;

  const flushAsst = () => {
    if (!curAsst) return;
    if (curAsst.text || curAsst.timeline.length) {
      messages.push({
        role: "assistant",
        text: curAsst.text.slice(0, MAX_TEXT_LEN),
        timeline: curAsst.timeline.slice(-MAX_TIMELINE_ITEMS),
        model: curAsst.model,
        thinking: curAsst.thinking,
        elapsedMs: curAsst.elapsedMs || undefined,
        ts: curAsst.ts || undefined,
      });
    }
    curAsst = null;
  };

  for (const m of agentMessages) {
    if (!m || !m.role) continue;
    if (m.role === "user") {
      flushAsst();
      const text = extractAssistantText(m);
      if (text) {
        messages.push({ role: "user", text: text.slice(0, MAX_TEXT_LEN), ts: m.timestamp });
      }
    } else if (m.role === "assistant") {
      turnCount += 1;
      if (!curAsst) {
        curAsst = { text: "", timeline: [], model: "", thinking: "", elapsedMs: 0, ts: 0 };
      }
      if (m.provider && m.model) curAsst.model = `${m.provider}/${m.model}`;
      if (m.thinkingLevel) curAsst.thinking = m.thinkingLevel;
      if (m.durationMs) curAsst.elapsedMs += Number(m.durationMs) || 0;
      if (m.timestamp) curAsst.ts = m.timestamp;

      const blocks = Array.isArray(m.content)
        ? m.content
        : typeof m.content === "string"
          ? [{ type: "text", text: m.content }]
          : [];
      for (const b of blocks) {
        if (!b || !b.type) continue;
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          curAsst.timeline.push({
            type: "thinking",
            id: `rth-${++seq}`,
            text: b.thinking.slice(-MAX_THINKING_LEN),
            durationMs: 0,
            active: false,
          });
        } else if (b.type === "toolCall") {
          toolCallCount += 1;
          const tr = b.id ? resultsById.get(b.id) : null;
          const toolObj = {
            id: b.id || `rt-${++seq}`,
            name: b.name || "tool",
            detail: summarizeToolArgs(b.name || "tool", b.arguments),
            argsText: formatToolArgsFull(b.arguments),
            output: tr?.output || "",
            status: tr?.isError ? "error" : "done",
            durationMs: tr?.durationMs,
          };
          const prev = curAsst.timeline[curAsst.timeline.length - 1];
          if (prev && prev.type === "tools") prev.items.push(toolObj);
          else curAsst.timeline.push({ type: "tools", id: `rtg-${++seq}`, items: [toolObj] });
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          curAsst.timeline.push({ type: "text", id: `rtx-${++seq}`, text: b.text.slice(-MAX_TEXT_LEN) });
          curAsst.text = b.text.trim();
          lastText = curAsst.text;
        }
      }
      if (m.errorMessage) {
        curAsst.text = `[Error] ${m.errorMessage}\n${curAsst.text}`.trim();
      }
    }
  }
  flushAsst();
  return { messages: messages.slice(-MAX_MESSAGES), turnCount, toolCallCount, lastText };
}

export function parseSessionJsonlToUi(content) {
  if (!content || typeof content !== "string") {
    return { messages: [], turnCount: 0, userTurns: 0, toolCallCount: 0, lastText: "", stats: null };
  }
  const lines = content.split(/\r?\n/);
  const entries = [];
  const byId = new Map();
  let lastLeaf = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    entries.push(obj);
    if (obj.id) {
      byId.set(obj.id, obj);
      if (obj.type !== "session") lastLeaf = obj;
    }
  }

  let chain = entries;
  if (lastLeaf && byId.size > 0) {
    const rev = [];
    const seen = new Set();
    let cur = lastLeaf;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      rev.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    rev.reverse();
    chain = rev;
  }

  const agentMessages = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let hasUsage = false;
  let hasCost = false;

  for (const entry of chain) {
    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message;
      agentMessages.push(msg);
      if (msg.role === "assistant" && msg.usage && typeof msg.usage === "object") {
        hasUsage = true;
        inputTokens += Number(msg.usage.input || 0);
        outputTokens += Number(msg.usage.output || 0);
        cacheReadTokens += Number(msg.usage.cacheRead || 0);
        totalTokens += Number(msg.usage.totalTokens ?? msg.usage.total ?? 0);
        const c = msg.usage.cost?.total;
        if (typeof c === "number" && Number.isFinite(c)) {
          hasCost = true;
          totalCost += c;
        }
      }
    }
  }

  const mapped = mapAgentMessagesToUi(agentMessages);
  const stats =
    hasUsage || hasCost
      ? {
          ...(hasUsage
            ? {
                tokens: {
                  input: inputTokens,
                  output: outputTokens,
                  cacheRead: cacheReadTokens,
                  total: totalTokens || inputTokens + outputTokens + cacheReadTokens,
                },
              }
            : {}),
          ...(hasCost ? { cost: totalCost } : {}),
        }
      : null;

  return {
    messages: mapped.messages,
    turnCount: mapped.turnCount,
    userTurns: mapped.messages.filter((m) => m.role === "user").length,
    toolCallCount: mapped.toolCallCount,
    lastText: mapped.lastText,
    stats,
  };
}

export async function loadSessionHistoryFromFile(sessionFile) {
  const content = await fs.promises.readFile(sessionFile, "utf8");
  return parseSessionJsonlToUi(content);
}

export function extractCompactStats(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  if (raw.tokens && typeof raw.tokens === "object") {
    out.tokens = {
      input: Number(raw.tokens.input || 0),
      output: Number(raw.tokens.output || 0),
      cacheRead: Number(raw.tokens.cacheRead || 0),
      total: Number(raw.tokens.total || 0),
    };
  }
  if (typeof raw.cost === "number" && Number.isFinite(raw.cost)) out.cost = raw.cost;
  if (raw.contextUsage && typeof raw.contextUsage === "object") {
    out.contextUsage = {
      tokens: Number(raw.contextUsage.tokens || 0),
      contextWindow: Number(raw.contextUsage.contextWindow || 0),
      percent:
        typeof raw.contextUsage.percent === "number" && Number.isFinite(raw.contextUsage.percent)
          ? raw.contextUsage.percent
          : null,
    };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Long-lived `pi --mode rpc` subprocess with strict LF JSONL framing
 * and live state/transcript/thinking/tool sync for the Pi Console sidecar UI.
 */
export class PiRpcSession {
  constructor(options) {
    const settings = options.settings || loadSettings();
    this.settings = settings;
    this.sessionKey = options.sessionKey || "default";
    this.cwd = options.cwd;
    this.model = options.model || settings.defaultModel;
    this.thinking = options.thinking || settings.defaultThinking;
    this.access = options.access || settings.defaultAccess; // read-only | workspace-write | no-tools
    this.noExtensions =
      options.noExtensions !== undefined
        ? Boolean(options.noExtensions)
        : settings.noExtensions !== false;
    this.publishState = options.publishState !== false;
    this.persistSession = options.persistSession !== false;
    const convMatch = String(this.sessionKey).match(UUID_PREFIX_RE);
    this.conversationId = convMatch ? convMatch[1].toLowerCase() : null;

    this.state = "starting"; // starting | idle | working | aborted | exited | error
    this.startedAt = Date.now();
    this.turnStartedAt = 0;
    this.currentTask = "";
    this.currentTool = null;
    this.activityNote = null;
    this.turnCount = 0;
    this.toolCallCount = 0;
    this.lastText = "";
    this.streamingText = "";
    this.lastError = null;
    this.usage = null;
    this.sessionFile = options.sessionFile || null;
    this.stats = null;
    this.messages = [];
    this._timeline = []; // ordered chronological steps: thinking | tools | text
    this._activeThinkingItem = null;
    this._activeTextItem = null;
    this._timelineSeq = 0;

    this._child = null;
    this._reqSeq = 0;
    this._pending = new Map();
    this._settleWaiters = [];
    this._stdoutChunks = [];
    this._stderrTail = "";
    this._closing = false;
    this._closed = false;
    this._syncTimer = null;
  }

  _syncNow(persist = false) {
    if (!this.publishState) return;
    if (this._syncTimer) {
      clearTimeout(this._syncTimer);
      this._syncTimer = null;
    }
    upsertSessionState(this.getLiveSnapshot(), { persist });
  }

  _syncThrottled() {
    if (!this.publishState || this._syncTimer) return;
    this._syncTimer = setTimeout(() => {
      this._syncTimer = null;
      upsertSessionState(this.getLiveSnapshot(), { persist: false });
    }, 200);
    this._syncTimer.unref?.();
  }

  _pushMessage(msg) {
    this.messages.push({
      ...msg,
      text: String(msg.text || "").slice(0, MAX_TEXT_LEN),
    });
    if (this.messages.length > MAX_MESSAGES) {
      this.messages.splice(0, this.messages.length - MAX_MESSAGES);
    }
  }

  async start() {
    const { command, baseArgs } = resolvePiCommand(this.settings.piBin);
    const args = [...baseArgs, "--mode", "rpc", "--name", `agy-pi:${this.sessionKey}`];

    if (this.persistSession) {
      const sessDir = getSessionDir();
      fs.mkdirSync(sessDir, { recursive: true });
      args.push("--session-dir", sessDir, "--session-id", this.sessionKey);
    } else {
      args.push("--no-session");
    }

    if (this.model) args.push("--model", this.model);
    if (this.thinking) args.push("--thinking", this.thinking);
    if (this.access === "no-tools") {
      args.push("--no-tools");
    } else if (this.access === "read-only") {
      args.push("--tools", READ_ONLY_TOOLS);
    }
    if (this.noExtensions) args.push("--no-extensions");

    this._child = spawn(command, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: buildPiEnv(this.settings),
    });

    this._child.stdout.on("data", (chunk) => this._onStdoutData(chunk));
    this._child.stderr.on("data", (chunk) => {
      this._stderrTail = (this._stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    this._child.on("error", (err) => {
      this.state = "error";
      this.lastError = err.message;
      this._syncNow(true);
      this._rejectAllPending(err);
      this._notifySettleWaiters();
    });
    this._child.on("exit", (code, signal) => {
      this._closed = true;
      if (this.state !== "error") this.state = "exited";
      this.currentTool = null;
      this.activityNote = null;
      const tail = this._stderrTail.trim();
      const exitMsg = `Pi session "${this.sessionKey}" exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`;
      if (!this._closing && code && code !== 0 && !this.lastError) {
        this.lastError = exitMsg;
      }
      this._syncNow(true);
      this._rejectAllPending(new Error(exitMsg));
      this._notifySettleWaiters();
    });

    const stateRes = await this.sendCommand("get_state", {}, 20000);
    this.state = stateRes?.isStreaming ? "working" : "idle";
    if (stateRes?.sessionFile) this.sessionFile = stateRes.sessionFile;
    if (stateRes?.model?.provider && stateRes?.model?.id) {
      this.model = `${stateRes.model.provider}/${stateRes.model.id}`;
    }
    if (stateRes?.thinkingLevel) {
      this.thinking = stateRes.thinkingLevel;
    }
    if (this.persistSession && this.publishState && Number(stateRes?.messageCount || 0) > 0) {
      await this._hydrateFromPi();
    }
    this._syncNow(true);
    return stateRes;
  }

  async _hydrateFromPi() {
    const [msgRes, statsRes] = await Promise.all([
      this.sendCommand("get_messages", {}, 15000).catch(() => null),
      this.sendCommand("get_session_stats", {}, 10000).catch(() => null),
    ]);
    if (msgRes?.messages) {
      const mapped = mapAgentMessagesToUi(msgRes.messages);
      this.messages = mapped.messages;
      this.turnCount = mapped.turnCount;
      this.toolCallCount = mapped.toolCallCount;
      if (mapped.lastText) this.lastText = mapped.lastText;
    }
    if (statsRes) {
      if (statsRes.sessionFile) this.sessionFile = statsRes.sessionFile;
      this.stats = extractCompactStats(statsRes);
    }
  }

  async _refreshStats() {
    if (!this.publishState || this._closed) return;
    const statsRes = await this.sendCommand("get_session_stats", {}, 10000).catch(() => null);
    if (!statsRes || this._closed) return;
    if (statsRes.sessionFile) this.sessionFile = statsRes.sessionFile;
    const next = extractCompactStats(statsRes);
    if (next) {
      this.stats = next;
      this._syncNow(true);
    }
  }

  _onStdoutData(chunk) {
    if (!chunk || chunk.length === 0) return;
    if (chunk.indexOf(0x0a) === -1) {
      this._stdoutChunks.push(chunk);
      return;
    }
    let buf =
      this._stdoutChunks.length > 0
        ? Buffer.concat([...this._stdoutChunks, chunk])
        : chunk;
    this._stdoutChunks = [];
    let start = 0;
    while (start < buf.length) {
      const nlIndex = buf.indexOf(0x0a, start); // LF only
      if (nlIndex === -1) break;
      let end = nlIndex;
      if (end > start && buf[end - 1] === 0x0d) end -= 1;
      const line = buf.toString("utf8", start, end).trim();
      start = nlIndex + 1;
      if (line) this._handleRecord(line);
    }
    if (start < buf.length) {
      this._stdoutChunks.push(buf.subarray(start));
    }
  }

  _pushTimelineItem(item) {
    this._timeline.push(item);
    if (this._timeline.length > MAX_TIMELINE_ITEMS) {
      this._timeline.shift();
    }
    return item;
  }

  _ensureActiveThinking() {
    if (this._activeThinkingItem) return this._activeThinkingItem;
    this._activeTextItem = null;
    const item = this._pushTimelineItem({
      type: "thinking",
      id: `th-${++this._timelineSeq}`,
      text: "",
      startedAt: Date.now(),
      durationMs: 0,
      active: true,
    });
    this._activeThinkingItem = item;
    return item;
  }

  _finishActiveThinking(finalContent) {
    if (!this._activeThinkingItem) return;
    const item = this._activeThinkingItem;
    item.active = false;
    item.durationMs = Date.now() - item.startedAt;
    if (typeof finalContent === "string" && finalContent) {
      item.text = finalContent.slice(-MAX_THINKING_LEN);
    }
    this._activeThinkingItem = null;
  }

  _ensureActiveText() {
    if (this._activeTextItem) return this._activeTextItem;
    this._finishActiveThinking();
    const item = this._pushTimelineItem({
      type: "text",
      id: `tx-${++this._timelineSeq}`,
      text: "",
    });
    this._activeTextItem = item;
    return item;
  }

  _appendToolCall(toolObj) {
    this._finishActiveThinking();
    this._activeTextItem = null;
    const last = this._timeline[this._timeline.length - 1];
    if (last && last.type === "tools") {
      last.items.push(toolObj);
      if (last.items.length > MAX_TOOLS_PER_TURN) last.items.shift();
      return;
    }
    this._pushTimelineItem({
      type: "tools",
      id: `tg-${++this._timelineSeq}`,
      items: [toolObj],
    });
  }

  _findToolCall(callId, name) {
    for (let i = this._timeline.length - 1; i >= 0; i--) {
      const step = this._timeline[i];
      if (step.type !== "tools") continue;
      if (callId) {
        const byId = step.items.find((t) => t.id === callId);
        if (byId) return byId;
      }
      for (let j = step.items.length - 1; j >= 0; j--) {
        if (step.items[j].name === name && step.items[j].status === "running") {
          return step.items[j];
        }
      }
    }
    return null;
  }

  _handleRecord(line) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }

    if (record.type === "response") {
      const id = record.id;
      if (id && this._pending.has(id)) {
        const entry = this._pending.get(id);
        this._pending.delete(id);
        clearTimeout(entry.timer);
        if (record.success) entry.resolve(record.data ?? {});
        else entry.reject(new Error(record.error || `RPC command "${record.command}" failed`));
      }
      return;
    }

    if (record.type === "extension_ui_request" && record.id) {
      this._writeRaw({ type: "extension_ui_response", id: record.id, cancelled: true });
      return;
    }

    switch (record.type) {
      case "agent_start":
        this.state = "working";
        this.activityNote = null;
        this.streamingText = "";
        this.lastError = null;
        this._timeline = [];
        this._activeThinkingItem = null;
        this._activeTextItem = null;
        this._syncNow(false);
        break;
      case "turn_start":
        this.turnCount += 1;
        this._activeThinkingItem = null;
        this._activeTextItem = null;
        this._syncThrottled();
        break;
      case "message_update": {
        if (record.usage) this.usage = record.usage;
        const ev = record.assistantMessageEvent;
        if (ev?.type === "text_start") {
          this._ensureActiveText();
          this._syncThrottled();
        } else if (ev?.type === "text_delta" && typeof ev.delta === "string") {
          const item = this._ensureActiveText();
          item.text = (item.text + ev.delta).slice(-MAX_TEXT_LEN);
          this.streamingText = item.text;
          this._syncThrottled();
        } else if (ev?.type === "text_end") {
          const item = this._ensureActiveText();
          if (typeof ev.content === "string" && ev.content) {
            item.text = ev.content.slice(-MAX_TEXT_LEN);
            this.streamingText = item.text;
          }
          this._activeTextItem = null;
          this._syncThrottled();
        } else if (ev?.type === "thinking_start") {
          this._ensureActiveThinking();
          this._syncThrottled();
        } else if (ev?.type === "thinking_delta" && typeof ev.delta === "string") {
          const item = this._ensureActiveThinking();
          item.text = (item.text + ev.delta).slice(-MAX_THINKING_LEN);
          this._syncThrottled();
        } else if (ev?.type === "thinking_end") {
          this._finishActiveThinking(ev.content);
          this._syncThrottled();
        }
        break;
      }
      case "message_end": {
        const msg = record.message;
        if (msg?.role === "assistant") {
          this._finishActiveThinking();
          const text = extractAssistantText(msg);
          if (text) {
            this.lastText = text;
            this.streamingText = text;
            if (this._activeTextItem) {
              this._activeTextItem.text = text.slice(-MAX_TEXT_LEN);
              this._activeTextItem = null;
            }
          }
          if (msg.errorMessage) this.lastError = msg.errorMessage;
        }
        break;
      }
      case "tool_execution_start": {
        this.toolCallCount += 1;
        const toolName = record.toolName || "tool";
        const detail = summarizeToolArgs(toolName, record.args);
        this.currentTool = detail ? `${toolName} ${detail}` : toolName;
        this._appendToolCall({
          id: record.toolCallId || `t-${this.toolCallCount}`,
          name: toolName,
          detail,
          argsText: formatToolArgsFull(record.args),
          output: "",
          status: "running",
          startedAt: Date.now(),
        });
        this._syncNow();
        break;
      }
      case "tool_execution_update": {
        const match = this._findToolCall(record.toolCallId, record.toolName || "tool");
        if (match && record.partialResult) {
          const text = extractToolResultText(record.partialResult);
          if (text) {
            match.output = text;
            this._syncThrottled();
          }
        }
        break;
      }
      case "tool_execution_end": {
        const match = this._findToolCall(record.toolCallId, record.toolName || "tool");
        if (match) {
          match.status = record.isError ? "error" : "done";
          match.durationMs = record.durationMs ?? Date.now() - match.startedAt;
          const text = extractToolResultText(record.result);
          if (text) match.output = text;
        }
        this.currentTool = null;
        this._syncNow();
        break;
      }
      case "compaction_start":
        this.activityNote = "正在压缩上下文...";
        this._syncNow(false);
        break;
      case "compaction_end":
        this.activityNote = null;
        this._syncNow(false);
        break;
      case "auto_retry_start": {
        const attempt = record.attempt ? ` (${record.attempt}/${record.maxAttempts || "?"})` : "";
        this.activityNote = `自动重试中${attempt}...`;
        this._syncNow(false);
        break;
      }
      case "auto_retry_end":
        this.activityNote = null;
        this._syncNow(false);
        break;
      case "agent_settled": {
        this.currentTool = null;
        this.activityNote = null;
        this._finishActiveThinking();
        this._activeTextItem = null;
        this.state = record.aborted ? "aborted" : "idle";
        const finalText = this.lastText || this.streamingText || "";
        this.lastText = finalText;
        const elapsedMs = this.turnStartedAt ? Date.now() - this.turnStartedAt : 0;
        const timelineCopy = this._timeline.filter((s) =>
          s.type === "tools" ? s.items.length > 0 : Boolean(s.text && s.text.trim())
        );
        if (finalText || this.lastError || timelineCopy.length > 0) {
          this._pushMessage({
            role: "assistant",
            text: this.lastError ? `[Error] ${this.lastError}\n${finalText}`.trim() : finalText,
            timeline: timelineCopy,
            model: this.model,
            thinking: this.thinking,
            elapsedMs,
            aborted: Boolean(record.aborted),
            ts: Date.now(),
          });
        }
        this.streamingText = "";
        this._timeline = [];
        this._syncNow(true);
        void this._refreshStats();
        this._notifySettleWaiters();
        break;
      }
      default:
        break;
    }
  }

  _writeRaw(obj) {
    if (!this._child || this._closed || !this._child.stdin.writable) {
      throw new Error(`Pi session "${this.sessionKey}" stdin is not writable`);
    }
    this._child.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
  }

  sendCommand(type, payload = {}, timeoutMs = 30000) {
    if (this._closed || !this._child) {
      return Promise.reject(new Error(`Pi session "${this.sessionKey}" is not running`));
    }
    const id = `req-${++this._reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`RPC command "${type}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._writeRaw({ id, type, ...payload });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async send(message, delivery = "auto") {
    const isWorking = this.state === "working";
    this.currentTask = String(message || "").trim().slice(0, 200);
    this.turnStartedAt = Date.now();
    this._pushMessage({
      role: "user",
      text: message,
      delivery: isWorking && delivery === "auto" ? "steer" : delivery,
      ts: Date.now(),
    });

    if (delivery === "steer" || (delivery === "auto" && isWorking)) {
      this._syncNow();
      return this.sendCommand("steer", { message });
    }
    if (delivery === "follow_up") {
      this._syncNow();
      return this.sendCommand("follow_up", { message });
    }
    this.state = "working";
    this.streamingText = "";
    this.lastText = "";
    this.lastError = null;
    this._timeline = [];
    this._activeThinkingItem = null;
    this._activeTextItem = null;
    this._syncNow();
    try {
      const data = await this.sendCommand("prompt", { message });
      if (data?.disposition === "handled") {
        this.state = "idle";
        this._syncNow(true);
        this._notifySettleWaiters();
      }
      return data;
    } catch (err) {
      this.state = "idle";
      this.lastError = err.message;
      this._syncNow(true);
      this._notifySettleWaiters();
      throw err;
    }
  }

  async abort() {
    await this.sendCommand("clear_queue", {}).catch(() => {});
    const res = await this.sendCommand("abort", {}, 20000);
    if (this.state === "working") {
      this.state = "aborted";
      this.currentTool = null;
      this.activityNote = null;
      this._syncNow(true);
      this._notifySettleWaiters();
    }
    return res;
  }

  async setModel(modelSpec) {
    const slash = modelSpec.indexOf("/");
    if (slash === -1) {
      throw new Error(`Model must be in "provider/modelId" format, got: ${modelSpec}`);
    }
    const provider = modelSpec.slice(0, slash);
    const modelId = modelSpec.slice(slash + 1);
    const data = await this.sendCommand("set_model", { provider, modelId });
    this.model = `${provider}/${modelId}`;
    this._syncNow(true);
    return data;
  }

  async setThinking(level) {
    const data = await this.sendCommand("set_thinking_level", { level });
    this.thinking = level;
    this._syncNow(true);
    return data;
  }

  waitForSettled(timeoutSec = 120) {
    if (this.state !== "working" && this.state !== "starting") {
      return Promise.resolve({
        settled: true,
        state: this.state,
        text: this.lastText,
        error: this.lastError,
      });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._settleWaiters = this._settleWaiters.filter((w) => w !== waiter);
        resolve({
          settled: false,
          state: this.state,
          text: this.streamingText || this.lastText,
          error: this.lastError,
        });
      }, Math.max(1, timeoutSec) * 1000);

      const waiter = () => {
        clearTimeout(timer);
        resolve({
          settled: true,
          state: this.state,
          text: this.lastText || this.streamingText,
          error: this.lastError,
        });
      };
      this._settleWaiters.push(waiter);
    });
  }

  async close() {
    if (this._closed || !this._child) return;
    this._closing = true;
    const child = this._child;
    const exitP = new Promise((r) => child.once("exit", r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exitP, new Promise((r) => setTimeout(r, 2000))]);
    if (!this._closed) {
      try { child.kill("SIGTERM"); } catch {}
      await Promise.race([exitP, new Promise((r) => setTimeout(r, 1200))]);
    }
    if (!this._closed) {
      try { child.kill("SIGKILL"); } catch {}
    }
    this._syncNow(true);
  }

  _compactRecentSteps(limit = 10) {
    const source =
      this.state === "working" && this._timeline.length
        ? this._timeline
        : this.messages.length
          ? (() => {
              const lastAsst = [...this.messages].reverse().find((m) => m.role === "assistant");
              return Array.isArray(lastAsst?.timeline) ? lastAsst.timeline : [];
            })()
          : [];

    const flat = [];
    for (const step of source) {
      if (step.type === "thinking") {
        const ms = step.active ? Date.now() - step.startedAt : step.durationMs;
        const sec = ms ? `${Math.max(1, Math.round(ms / 1000))}s` : "";
        const snippet = (step.text || "").replace(/\s+/g, " ").trim().slice(0, 80);
        flat.push(`thought(${sec}): ${snippet || "..."}`);
      } else if (step.type === "tools" && Array.isArray(step.items)) {
        for (const t of step.items) {
          const dur = t.status === "running" ? "running" : t.durationMs ? `${t.durationMs}ms` : "";
          const err = t.status === "error" ? " [ERR]" : "";
          const target = t.detail ? ` ${t.detail}` : "";
          flat.push(`${t.name}${target}${dur ? ` (${dur})` : ""}${err}`);
        }
      } else if (step.type === "text" && step.text && step.text.trim()) {
        const snippet = step.text.replace(/\s+/g, " ").trim().slice(0, 120);
        flat.push(`text: ${snippet}`);
      }
    }
    return flat.slice(-limit);
  }

  getSummary() {
    const raw = this.state === "working" ? this.streamingText || this.lastText : this.lastText;
    const outputPreview = raw.length > 220 ? `${raw.slice(0, 220)}...` : raw;
    return {
      session: this.sessionKey,
      conversationId: this.conversationId,
      sessionFile: this.sessionFile,
      state: this.state,
      model: this.model,
      thinking: this.thinking,
      access: this.access,
      cwd: this.cwd,
      currentTask: this.currentTask,
      currentTool: this.currentTool,
      activityNote: this.activityNote,
      turnCount: this.turnCount,
      userTurns: this.messages.filter((m) => m.role === "user").length,
      toolCallCount: this.toolCallCount,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      lastError: this.lastError,
      stats: this.stats,
      recentSteps: this._compactRecentSteps(10),
      outputPreview,
    };
  }

  getLiveSnapshot() {
    const liveTimeline =
      this.state === "working"
        ? this._timeline.map((step) =>
            step.type === "thinking" && step.active
              ? { ...step, durationMs: Date.now() - step.startedAt }
              : step
          )
        : [];
    return {
      ...this.getSummary(),
      startedAt: this.startedAt,
      turnStartedAt: this.turnStartedAt,
      usage: this.usage,
      liveTimeline,
      messages: this.messages,
    };
  }

  _notifySettleWaiters() {
    const waiters = this._settleWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  _rejectAllPending(err) {
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this._pending.clear();
  }
}

function extractAssistantText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}
