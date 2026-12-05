import { expect, it } from "vitest";
import { evaluateTasks } from "../scripts/health-time/task-eval";
import { taskChoices } from "../src/lib/health-time/task-decision";

it("fails a live evaluation without positive coverage and separates abstentions, transport failures and malformed answers", async () => {
  const tasks = ["swim the inlet", "swim the lagoon", "swim the cove", "swim the bay"].map(task => ({
    task, class: "swimming", dose: null, disposition: "priced",
  }));
  const abstention = { answers: [
    { type: "choice", name: "action", choice: "undecided", confidence: 1,
      probabilities: taskChoices.map(({ value }) => ({ value, probability: Number(value === "undecided") })) },
    { type: "predicate", name: "single", probability: 0 }, { type: "predicate", name: "amount", probability: 0 },
  ] };
  const answers = [null, { answers: [] }, abstention, { answers: [
    { type: "refusal", name: "action" }, ...abstention.answers.slice(1),
  ] }];
  // An exact title can succeed even when the provider has no positive coverage.
  tasks.push({ task: "swimming", class: "swimming", dose: null, disposition: "priced" });
  const report = await evaluateTasks(tasks, true, () => answers.shift());
  expect(report.summary).toMatchObject({ calls: 4, unavailable: 1, malformed: 1, matched: 1, providerMatched: 0 });
  expect(report.passed).toBe(false);
});
