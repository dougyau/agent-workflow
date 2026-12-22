// Run a command without blocking the T3 server's event loop.
// Workflow files run inside the server process, so never use execSync here.
import { spawn } from "node:child_process";

export interface ExecResult {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

export interface ExecOptions {
  readonly cwd: string;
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
export const runShell = (line: string, options: ExecOptions) =>
  // Login profiles can put rustup ahead of the mbx shim inherited from T3.
  runCommand("bash", ["-lc", `if [[ -x "$HOME/.local/share/mbx/bin/cargo" ]]; then
  export PATH="$HOME/.local/share/mbx/bin:$PATH"
fi
${line}`], options);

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
  return result.stdout.trim();
};
