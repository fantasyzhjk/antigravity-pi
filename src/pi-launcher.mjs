import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  if (customBin) return wrapCommand(customBin);

  const home = os.homedir();
  const managedLauncher = path.join(home, ".pi", "agent", "bin", "pi-launcher.js");
  if (fs.existsSync(managedLauncher)) return wrapCommand(managedLauncher);

  const fallback =
    process.platform === "win32"
      ? path.join(home, ".pi", "agent", "bin", "pi.cmd")
      : path.join(home, ".pi", "agent", "bin", "pi");
  if (fs.existsSync(fallback)) return wrapCommand(fallback);

  return { command: "pi", baseArgs: [], label: "pi" };
}
