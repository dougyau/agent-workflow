// Run a command without blocking the T3 server's event loop.
// Workflow files run inside the server process, so never use execSync here.
import { cpus, homedir, tmpdir } from "node:os";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawn } from "node:child_process";

export interface ExecResult {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
  readonly cpuMs?: number;
  readonly quiet?: { retryable?: boolean; before: number; during: number | null; limit: number; waitedMs: number };
}

export interface ExecOptions {
  readonly cwd: string;
  readonly checkout?: string;
  readonly timeoutMs?: number;
  /** Keep only the tail of each stream so step results stay small. */
  readonly maxOutput?: number;
}

const tail = (text: string, max: number) =>
  text.length <= max ? text : `…(${text.length - max} chars cut)\n${text.slice(-max)}`;

export const runCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options: ExecOptions,
): Promise<ExecResult> =>
  new Promise((resolve) => {
    const started = Date.now();
    const max = options.maxOutput ?? 8000;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // Its own process group, so a timeout also ends what it started in the background.
    const child = spawn(command, args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const kill = (signal: "SIGTERM" | "SIGKILL") => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        child.kill(signal);
      }
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            kill("SIGTERM");
            setTimeout(() => kill("SIGKILL"), 5000).unref();
          }, options.timeoutMs);
    child.stdout.on("data", (chunk) => (stdout = tail(stdout + chunk, max * 2)));
    child.stderr.on("data", (chunk) => (stderr = tail(stderr + chunk, max * 2)));
    const finish = (code: number | null, extra = "") => {
      if (timer) clearTimeout(timer);
      // Nothing the command started may go on writing once it has timed out.
      if (timedOut) kill("SIGKILL");
      resolve({
        code,
        timedOut,
        stdout: tail(stdout, max),
        stderr: tail(stderr + extra, max),
        ms: Date.now() - started,
      });
    };
    child.on("error", (error) => finish(null, String(error)));
    child.on("close", (code) => finish(code));
  });

/** A shell command line, as gate commands are written. */
export const runShell = async (line: string, options: ExecOptions, measureCpu = false): Promise<ExecResult> => {
  // Login profiles can put rustup ahead of the mbx shim inherited from T3.
  const args = ["-lc", `if [[ -x "$HOME/.local/share/mbx/bin/cargo" ]]; then
  export PATH="$HOME/.local/share/mbx/bin:$PATH"
fi
${line}`];
  // Agent runtime settings do not apply to workflow-owned gates, probes or metrics.
  const root = options.checkout ?? options.cwd;
  const shell = measureCpu ? ["bash", "-c", 'TIMEFORMAT="RALPH_CPU %3U %3S"; time "$@"', "time", "bash", ...args]
    : ["bash", ...args];
  const mbx = join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "mbx");
  let result: ExecResult;
  if (process.platform === "darwin") {
    const temp = await mkdtemp(join(tmpdir(), "ralph-"));
    try {
      result = await runCommand("/usr/bin/sandbox-exec", ["-D", "MBX=" + mbx, "-D", "ROOT=" + await realpath(root), "-D", "TEMP=" + await realpath(temp),
        "-p", '(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "ROOT")) (subpath (param "TEMP")) (subpath (param "MBX")) (literal "/dev/null"))(deny file-write* (subpath (string-append (param "ROOT") "/.git")))', "/usr/bin/env", "TMPDIR=" + temp, ...shell], options);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  } else {
    result = await runCommand("bwrap", ["--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc",
        "--dev", "/dev", "--tmpfs", "/var/tmp", "--setenv", "TMPDIR", "/var/tmp",
        ...(root.startsWith("/tmp/") ? [] : ["--tmpfs", "/tmp"]),
        "--bind-try", mbx, mbx, "--bind", root, root,
        "--ro-bind-try", root + "/.git", root + "/.git", "--chdir", options.cwd, ...shell], options);
  }
  if (!measureCpu) return result;
  const time = /RALPH_CPU (\d+[.,]\d+) (\d+[.,]\d+)\n$/.exec(result.stderr);
  if (!time) return result;
  const cpuMs = Math.round((Number(time[1].replace(",", ".")) + Number(time[2].replace(",", "."))) * 1000);
  return { ...result, stderr: result.stderr.slice(0, time.index), cpuMs };
};

/** Fails (and so pauses the step) when the command does not exit 0. */
export const mustRun = async (
  command: string,
  args: ReadonlyArray<string>,
  options: ExecOptions,
): Promise<string> => {
  const result = await runCommand(command, args, options);
  if (result.code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${result.code}${result.timedOut ? " (timed out)" : ""}: ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.endsWith("\0") ? result.stdout : result.stdout.trim();
};

// Compare host CPU time with the whole shell process tree, not just the shell PID.
function activity() {
  const cores = cpus();
  const busy = cores.reduce((sum, { times: t }) => sum + t.user + t.nice + t.sys + t.irq, 0);
  return { busy, at: performance.now(), count: cores.length };
}

export async function quietShell(command: string, options: ExecOptions): Promise<ExecResult> {
  let start = activity();
  const since = start.at;
  const configured = Number(process.env.RALPH_QUIET_CORES);
  const limit = Number.isFinite(configured) && configured > 0 ? configured : Math.max(0.5, start.count / 5);
  let before: number;
  let stable = 0;
  do {
    await delay(500);
    const next = activity();
    before = (next.busy - start.busy) / (next.at - start.at);
    start = next;
    if (!next.count || !Number.isFinite(before) || before < 0) break;
    stable = before <= limit ? stable + 1 : 0;
  } while (stable < 3 && start.at - since < 5000);
  const waitedMs = Math.round(start.at - since);
  if (stable < 3) return { code: null, timedOut: false, stdout: "", ms: 0,
    stderr: "Host not quiet or CPU counters unavailable. Measurement skipped.", quiet: { retryable: true, before, during: null, limit, waitedMs } };
  const result = await runShell(command, options, true);
  const end = activity();
  const during = result.cpuMs === undefined || !(end.at > start.at) || !Number.isFinite(end.busy) || end.busy < start.busy || start.count !== end.count ? null :
    Math.max(0, (end.busy - start.busy - result.cpuMs) / (end.at - start.at));
  const quiet = { before, during, limit, waitedMs };
  if (during === null || during > limit) return { ...result, quiet: { ...quiet, retryable: result.code === 0 && !result.timedOut },
    code: result.code || null,
    stdout: result.stdout + `\nInvalid timing evidence (exit ${result.code}). Outside CPU load exceeded the budget or could not be measured.` };
  return { ...result, quiet };
}
