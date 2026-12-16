import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function resolvePiCommand(customBinOverride = "") {
  const customBin = (customBinOverride || process.env.ANTIGRAVITY_PI_BIN || "").trim();
  if (customBin) {
    return { command: customBin, baseArgs: [], label: customBin };
  }

  const home = os.homedir();
  const managedLauncher = path.join(home, ".pi", "agent", "bin", "pi-launcher.js");
  if (fs.existsSync(managedLauncher)) {
    return {
      command: process.execPath,
      baseArgs: [managedLauncher],
      label: `${process.execPath} ${managedLauncher}`,
    };
  }

  if (process.platform === "win32") {
    const piCmd = path.join(home, ".pi", "agent", "bin", "pi.cmd");
    if (fs.existsSync(piCmd)) {
      return { command: piCmd, baseArgs: [], label: piCmd };
    }
  } else {
    const piBin = path.join(home, ".pi", "agent", "bin", "pi");
    if (fs.existsSync(piBin)) {
      return { command: piBin, baseArgs: [], label: piBin };
    }
  }

  return { command: "pi", baseArgs: [], label: "pi" };
}

export async function listPiModels({ provider, filter } = {}) {
  const { command, baseArgs } = resolvePiCommand();
  const { stdout } = await execFileAsync(command, [...baseArgs, "--list-models"], {
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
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
