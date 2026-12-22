// The supervisor is the sole writer. Journal only new, complete records at each boundary.
import { lstat, readFile, rename } from "node:fs/promises";
import { join } from "node:path";

export type Command =
  | { id: string; action: "prioritize"; task: string }
  | { id: string; action: "finding" | "replan" | "hold"; message: string };

export function inbox(dir: string, run: string) {
  const file = join(dir, "comm.jsonl");
  const seen = new Set<string>();
  async function exists() {
    const info = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    return info?.isFile();
  }
  async function read() {
    const lines: Command[] = [];
    if (!await exists()) return lines;
    const text = await readFile(file, "utf8");
    const ids = new Set(seen);
    for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
      if (!line || line.length > 4096) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.run !== run) continue;
      const { id, action, task, message } = row;
      if (typeof id !== "string" || !/^[\w.-]{1,100}$/.test(id) || ids.has(id)) continue;
      if (action === "prioritize" && typeof task === "string" && task.trim()) {
        lines.push({ id, action, task });
      } else if (["finding", "replan", "hold"].includes(action) && typeof message === "string" && message.trim()) {
        lines.push({ id, action, message });
      } else continue;
      ids.add(id);
    }
    return lines;
  }
  async function archive() {
    if (await exists()) await rename(file, join(dir, "comm-" + run + ".jsonl")).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    return null;
  }
  return { read, archive, seen };
}
