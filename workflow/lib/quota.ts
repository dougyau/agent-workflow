import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, freemem, homedir, loadavg } from "node:os";
import { join } from "node:path";
import { mustRun } from "./exec.ts";

type Provider = {
  instanceId: string;
  usageLimits?: {
    checkedAt: string;
    unavailable?: unknown;
    windows: { id: string; usedPercent: number; resetsAt?: string }[];
  };
};

// Stock T3 v0.1.17. Keep the bearer, one-use ticket and full server config outside the journal.
async function providers(origin: string, token: string): Promise<Provider[]> {
  const response = await fetch(origin + "/api/auth/websocket-ticket/rpc", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("Ticket unavailable");
  const { ticket } = await response.json();
  const socket = new WebSocket(origin.replace("http:", "ws:") +
    "/ws?orchestrationProtocol=2&wsTicket=" + encodeURIComponent(ticket));
  try {
    return await new Promise<Provider[]>((resolve, reject) => {
      const timer = setTimeout(reject, 5000);
      socket.onopen = () => socket.send(JSON.stringify({
        _tag: "Request", id: "1", tag: "server.getConfig", payload: {}, headers: [],
      }));
      socket.onerror = socket.onclose = () => { clearTimeout(timer); reject(); };
      socket.onmessage = event => {
        try {
          const message = JSON.parse(event.data);
          const result = Array.isArray(message) ? message[0] : message;
          if (result._tag === "Exit" && result.requestId === "1") {
            clearTimeout(timer);
            resolve(result.exit.value.providers);
          }
        } catch { reject(); }
      };
    });
  } finally {
    socket.close();
  }
}

async function quotas() {
  const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
  const cli = process.env.T3CODE_CLI_PATH || join(homedir(), ".t3", "bin", "t3");
  const session = (...args: string[]) => mustRun(cli, ["auth", "session", ...args], { cwd: home, timeoutMs: 5000 });
  try {
    const { origin } = JSON.parse(await readFile(join(home, "userdata/server-runtime.json"), "utf8"));
    if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin)) return [];
    const { token, sessionId } = JSON.parse(await session("issue", "--scope", "orchestration:read",
      "--ttl", "1m", "--label", "Ralph batch review", "--json"));
    try {
      return await providers(origin, token);
    } finally {
      await session("revoke", sessionId).catch(() => {}); // The session also expires after one minute.
    }
  } catch {
    return [];
  }
}

export function quotaBudget(usage: Provider["usageLimits"], now = Date.now()) {
  const age = now - Date.parse(usage?.checkedAt ?? "");
  const windows = Array.isArray(usage?.windows) && usage.windows.filter(w =>
    Number.isFinite(w?.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 &&
    (!w.resetsAt || Date.parse(w.resetsAt) > now));
  if (!windows || !windows.length || usage?.unavailable || !(age >= 0 && age < 20 * 60_000)) return { limit: 2, reason: "quota unavailable or stale" };
  const used = Math.max(...windows.map(w => w.usedPercent));
  return { limit: used >= 80 ? 1 : used >= 50 ? 2 : 6, reason: "quota " + used + "% used" };
}

export async function diskSlots(cwd: string) {
  const disk = await statfs(cwd);
  return Math.floor(disk.bavail * disk.bsize / 2 ** 30);
}

export async function capacity(cwd: string, provider: string) {
  const max = 6;
  const cpus = availableParallelism();
  const limits = { max, cpu: Math.floor(cpus / 2), memory: Math.floor(freemem() / 2 ** 30),
    disk: await diskSlots(cwd), load: loadavg()[0] > cpus ? 2 : max };
  const slots = Math.min(...Object.values(limits));
  const quota = slots > 1 ? quotaBudget((await quotas()).find(p => p.instanceId === provider)?.usageLimits) : null;
  const limit = Math.max(1, Math.min(slots, quota?.limit ?? max));
  return { limit, limits, quota };
}
