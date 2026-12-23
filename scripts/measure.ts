import { readFileSync } from "node:fs";
import { measureJournals, probeTiming } from "../workflow/lib/measure.ts";

try {
  const files = process.argv.slice(2);
  if (files.length === 1 && files[0] === "--timing") {
    console.log(JSON.stringify(probeTiming(JSON.parse(readFileSync(0, "utf8")).steps), null, 2));
  } else {
    if (!files.length) throw new Error();
    const runs = files.map(file => JSON.parse(readFileSync(file, "utf8")));
    console.log(JSON.stringify(measureJournals(runs), null, 2));
  }
} catch {
  console.error("Expected one JSON file per distinct Ralph run with version, runId and entries, or --timing with workflow show JSON on stdin.");
  process.exitCode = 1;
}
