import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";

const ALLOWED_POSIX_SHELLS = new Set([
  "/bin/zsh",
  "/bin/bash",
  "/usr/bin/zsh",
  "/usr/bin/bash",
  "/opt/homebrew/bin/zsh",
  "/opt/homebrew/bin/bash",
  "/usr/local/bin/zsh",
  "/usr/local/bin/bash",
  "/bin/sh"
]);

let cachedPosixShell;

export function resolvePosixShell(env = process.env) {
  const candidate = String(env?.SHELL || "").trim();
  if (candidate && ALLOWED_POSIX_SHELLS.has(candidate)) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  if (cachedPosixShell !== undefined) return cachedPosixShell;
  for (const fallback of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    try {
      fs.accessSync(fallback, fs.constants.X_OK);
      cachedPosixShell = fallback;
      return fallback;
    } catch {}
  }
  cachedPosixShell = "/bin/sh";
  return cachedPosixShell;
}

export function buildShellCommand(cmd, env = process.env) {
  if (process.platform === "win32") {
    const wrapped = [
      "$ErrorActionPreference = 'Continue'",
      "[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      "$script:agyPulseError = $false",
      // Out-Default flushes formatted tables but masks the upstream success flag.
      // Native stderr is also wrapped as ErrorRecord in Windows PowerShell 5.
      `& { ${cmd}\n} 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord] -and $_.FullyQualifiedErrorId -notlike 'NativeCommandError*') { $script:agyPulseError = $true }; $_ } | Out-Default`,
      "$code = if ($LASTEXITCODE) { [int]$LASTEXITCODE } elseif ($script:agyPulseError) { 1 } else { 0 }",
      "exit $code"
    ].join("; ");
    return {
      bin: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", wrapped],
      detached: false
    };
  }
  return {
    bin: resolvePosixShell(env),
    args: ["-c", cmd],
    detached: true
  };
}

export function terminateChildTree(child, { signal = "SIGTERM", sync = false } = {}) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    const args = ["/PID", String(child.pid), "/T", "/F"];
    try {
      if (sync) {
        execFileSync("taskkill", args, { stdio: "ignore", windowsHide: true, timeout: 3000 });
      } else {
        execFile("taskkill", args, { windowsHide: true }, () => {});
      }
    } catch {}
    try {
      child.kill(signal);
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}
