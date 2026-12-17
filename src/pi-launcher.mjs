import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildPiEnv } from "./settings.mjs";

const execFileAsync = promisify(execFile);

function wrapCommand(bin) {
  if (/\.(m?js|cjs)$/i.test(bin)) {
    return { command: process.execPath, baseArgs: [bin], label: `${process.execPath} ${bin}` };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    return { command: process.env.ComSpec || "cmd.exe", baseArgs: ["/d", "/s", "/c", bin], label: bin };
  }
  return { command: bin, baseArgs: [], label: bin };
}

export function resolvePiCommand(customBinOverride = "") {
  const customBin = (customBinOverride || process.env.ANTIGRAVITY_PI_BIN || "").trim();
  if (customBin) {
    return wrapCommand(customBin);
  }

  const home = os.homedir();
  const managedLauncher = path.join(home, ".pi", "agent", "bin", "pi-launcher.js");
  if (fs.existsSync(managedLauncher)) {
    return wrapCommand(managedLauncher);
  }

  if (process.platform === "win32") {
    const piCmd = path.join(home, ".pi", "agent", "bin", "pi.cmd");
    if (fs.existsSync(piCmd)) {
      return wrapCommand(piCmd);
    }
  } else {
    const piBin = path.join(home, ".pi", "agent", "bin", "pi");
    if (fs.existsSync(piBin)) {
      return wrapCommand(piBin);
    }
  }

  return { command: "pi", baseArgs: [], label: "pi" };
}

export async function listPiModels({ provider, filter, settings } = {}) {
  const { command, baseArgs } = resolvePiCommand(settings?.piBin || "");
  const { stdout } = await execFileAsync(command, [...baseArgs, "--list-models"], {
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: settings ? buildPiEnv(settings) : process.env,
  });

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  const models = [];
  for (const line of lines) {
    if (/^provider\s+model\s+/i.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const item = {
      provider: parts[0],
      model: parts[1],
      fullId: `${parts[0]}/${parts[1]}`,
      context: parts[2] ?? "",
      maxOut: parts[3] ?? "",
      thinking: parts[4] ?? "",
      images: parts[5] ?? "",
    };
    if (provider && item.provider.toLowerCase() !== provider.toLowerCase()) continue;
    if (filter && !item.fullId.toLowerCase().includes(filter.toLowerCase())) continue;
    models.push(item);
  }
  return models;
}
