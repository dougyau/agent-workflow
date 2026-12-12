import { readFileSync } from "node:fs";
import { measureJournals } from "../workflow/lib/measure.ts";

try {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error();
  const runs = files.map(file => JSON.parse(readFileSync(file, "utf8")));
  console.log(JSON.stringify(measureJournals(runs), null, 2));
} catch {
  console.error("Expected one JSON file per distinct Ralph run with version, runId and entries.");
  process.exitCode = 1;
}
