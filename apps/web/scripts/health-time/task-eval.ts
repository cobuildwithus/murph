/** pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/health-time/task-eval.ts <examples.jsonl> [--stub|--replay] */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import catalog from "../../src/lib/health-time/catalog.time-2.json";
import { askTaskDecision, exactTask, interpretTaskDecision, taskChoices, taskThreshold } from "../../src/lib/health-time/task-decision";
import { cleanTimeTask } from "../../src/lib/health-time/task-input";

type Label = { task: string; class: string | null; dose: number | null; disposition: string };
const mode = process.argv[3] ?? "--live";
const classes = new Map(catalog.classes.map(row => [row.id, row]));

function stubPayload(winner: string, stated: boolean) {
  return { answers: [
    { type: "choice", name: "action", probabilities: taskChoices.map(({ value }) => ({ value, probability: Number(value === winner) })) },
    { type: "predicate", name: "single", probability: Number(winner !== "undecided") },
    { type: "predicate", name: "amount", probability: Number(stated) },
  ] };
}

// A deliberately small, label-independent provider double for end-to-end scoring without a key.
function stubDecision(text: string) {
  const verbs: Record<string, string> = { jog: "running", run: "running", cycle: "cycling", hike: "hiking",
    walk: "walking", swim: "swimming", dance: "dance", meditate: "meditation", read: "reading" };
  const match = /^(?:today, |my target is to )?(\w+)(?: outdoors?| outside)? for \d+(?:\.\d+)? (?:min(?:ute)?s?|hours?|seconds?)\.?$/u.exec(text);
  return stubPayload(match && verbs[match[1]] || "undecided", true);
}

async function main() {
  const bytes = await readFile(process.argv[2]);
  // A path argument must never turn this evaluator into a sender of unreviewed text.
  if (createHash("sha256").update(bytes).digest("hex") !== "2c16fc9e5c3beb579dbf58a4f05d1f5194c00a0a78f50262bc4c969db1479562")
    throw new Error("Expected the reviewed time-2 corpus.");
  const labels: Label[] = bytes.toString().trim().split("\n").map(line => JSON.parse(line));
  const key = process.env.OPENAI_API_KEY;
  if (!["--live", "--stub", "--replay"].includes(mode)) throw new Error("Unknown mode.");
  if (mode === "--live" && !key) {
    console.error("OPENAI_API_KEY unavailable. Use --stub for offline verification.");
    process.exitCode = 2;
    return;
  }
  const counts = new Map(catalog.classes.map(row => [row.id, { expected: 0, matched: 0, returned: 0 }]));
  let doses = 0, falsePrices = 0, matched = 0, unavailable = 0, wrongDose = 0, calls = 0;
  const falsePriceCases: string[] = [];
  for (const [index, label] of labels.entries()) {
    const text = cleanTimeTask(label.task);
    let answer = text ? exactTask(text) : null;
    if (text && !answer) {
      calls++;
      const payload = mode === "--replay" ? stubPayload(label.class ?? "undecided", label.dose !== null)
        : mode === "--stub" ? stubDecision(text) : await askTaskDecision(text, key!, new AbortController().signal);
      if (payload === null) unavailable++;
      answer = interpretTaskDecision(text, payload);
    }
    if (label.class) counts.get(label.class)!.expected++;
    if (answer) counts.get(answer.class)!.returned++;
    if (answer && answer.class === label.class) {
      counts.get(answer.class)!.matched++;
      matched++;
      // The product contract keeps the specific bodyweight class and drops reps and hold lengths.
      const expected = classes.get(answer.class)?.rule === "bodyweight" ? null : label.dose;
      if (answer.dose === expected || (answer.dose !== null && expected !== null && Math.abs(answer.dose - expected) <= 1e-9)) doses++;
      else wrongDose++;
    } else if (answer && classes.get(answer.class)?.rule !== "none") {
      falsePrices++;
      falsePriceCases.push(`row ${index + 1} (${label.disposition}, expected ${label.class ?? "none"}, returned ${answer.class})`);
    }
  }
  console.log(mode === "--replay" ? "Expected-class replay (dose verification)" : mode === "--stub" ? "Independent offline stub" : "Live provider");
  console.log("class\tprecision (matched/returned)\trecall (matched/labelled)");
  for (const [id, count] of counts) console.log(`${id}\t${count.matched}/${count.returned}\t${count.matched}/${count.expected}`);
  const positives = labels.filter(label => label.class !== null).length;
  console.log(JSON.stringify({ total: labels.length, positives, negatives: labels.length - positives, calls, unavailable,
    threshold: taskThreshold, matched, doses, wrongDose, falsePrices, falsePriceCases }));
  if (falsePrices || wrongDose || (calls > 0 && unavailable === calls)) process.exitCode = 1;
}
main().catch(() => { console.error("Time task evaluation failed. Check the corpus path and revision."); process.exitCode = 1; });
