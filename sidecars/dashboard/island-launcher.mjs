import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDataDir } from "../../src/core/config.mjs";
import { logDiag, logDiagError } from "../../src/core/diag-log.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_STDERR_BYTES = 2048;
// Windows console/session shutdown exit codes (DBG_TERMINATE_PROCESS, STATUS_CONTROL_C_EXIT)
const WIN_BENIGN_EXIT_CODES = new Set([1073807364, 3221225786]);

export class IslandLauncher {
  constructor({ dataDir = null, env = process.env } = {}) {
    this.dataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
    this.env = env;
    this.child = null;
    this.dismissed = false;
  }

  get platform() {
    return process.platform;
  }

  get supported() {
    return process.platform === "darwin" || process.platform === "win32";
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  _cleanMacLock(expectedPid = 0) {
    if (process.platform !== "darwin") return;
    if (!(expectedPid > 0)) {
      logDiag("island", "mac_lock_skip", { expectedPid: 0, reason: "no_expected_pid" }, { dataDir: this.dataDir, env: this.env });
      return;
    }
    try {
      const lockPath = path.join(this.dataDir, "island-mac.lock");
      if (!fs.existsSync(lockPath)) return;
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      } catch (err) {
        logDiag(
          "island",
          "mac_lock_skip",
          { expectedPid, reason: "invalid_lock_json", err: err?.message || "parse_failed" },
          { level: "warn", dataDir: this.dataDir, env: this.env }
        );
        return;
      }
      const lockPid = Number(parsed?.pid || 0);
      if (lockPid !== expectedPid) {
        logDiag("island", "mac_lock_skip", { expectedPid, lockPid, reason: "pid_mismatch" }, { dataDir: this.dataDir, env: this.env });
        return;
      }
      fs.unlinkSync(lockPath);
      logDiag("island", "mac_lock_cleaned", { expectedPid, lockPid }, { dataDir: this.dataDir, env: this.env });
    } catch {}
  }

  launch({ bridgeUrl, token, hostOnly = true, themeMode = "dark", locale = "en" } = {}) {
    if (!this.supported) return { ok: false, reason: "unsupported_platform" };
    if (this.isRunning()) {
      this.dismissed = false;
      return { ok: true, alreadyRunning: true };
    }
    this.dismissed = false;

    const childEnv = {
      ...this.env,
      AGY_PULSE_ISLAND_URL: String(bridgeUrl || ""),
      AGY_PULSE_ISLAND_TOKEN: String(token || ""),
      AGY_PULSE_ISLAND_PARENT_PID: String(process.pid),
      AGY_PULSE_DATA_DIR: this.dataDir,
      AGY_PULSE_ISLAND_HOST_ONLY: hostOnly ? "1" : "0",
      AGY_PULSE_THEME_MODE: String(themeMode || "dark"),
      AGY_PULSE_LOCALE: String(locale || "en")
    };

    let cmd;
    let args;
    if (process.platform === "darwin") {
      cmd = "/usr/bin/osascript";
      args = ["-l", "JavaScript", path.join(THIS_DIR, "island-mac.js")];
    } else {
      cmd = "powershell.exe";
      args = [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-STA",
        "-WindowStyle",
        "Hidden",
        "-File",
        path.join(THIS_DIR, "island-win.ps1")
      ];
    }

    try {
      const child = spawn(cmd, args, {
        cwd: THIS_DIR,
        env: childEnv,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true
      });
      this.child = child;
      let errText = "";
      if (child.stderr) {
        child.stderr.on("data", (buf) => {
          if (errText.length < MAX_STDERR_BYTES) {
            errText += buf.toString("utf8").slice(0, MAX_STDERR_BYTES - errText.length);
          }
        });
      }
      child.on("error", (err) => {
        logDiagError("island", "spawn_error", err, { platform: process.platform }, { dataDir: this.dataDir, env: this.env });
        if (this.child === child) this.child = null;
      });
      child.on("exit", (code, signal) => {
        if (this.child === child) this.child = null;
        if (code && code !== 0) {
          const stderrTrimmed = errText.trim();
          if (process.platform === "win32" && WIN_BENIGN_EXIT_CODES.has(code) && !stderrTrimmed) {
            logDiag("island", "stopped", { childPid: Number(child.pid || 0), code, reason: "host_shutdown" }, { dataDir: this.dataDir, env: this.env });
            return;
          }
          logDiag(
            "island",
            "nonzero_exit",
            { code, signal: signal || "", stderr: stderrTrimmed },
            { level: "warn", dataDir: this.dataDir, env: this.env }
          );
        }
      });
      logDiag("island", "launched", { platform: process.platform, childPid: child.pid }, { dataDir: this.dataDir, env: this.env });
      return { ok: true, pid: child.pid };
    } catch (err) {
      logDiagError("island", "launch_exception", err, {}, { dataDir: this.dataDir, env: this.env });
      return { ok: false, reason: err?.message || "spawn_failed" };
    }
  }

  stop({ markDismissed = false } = {}) {
    if (markDismissed) this.dismissed = true;
    const child = this.child;
    if (!child) {
      return { ok: true, alreadyStopped: true };
    }
    const pid = Number(child.pid || 0);
    this.child = null;
    if (child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    logDiag("island", "stopped", { childPid: pid, markDismissed }, { dataDir: this.dataDir, env: this.env });
    this._cleanMacLock(pid);
    return { ok: true };
  }
}
