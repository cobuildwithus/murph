import { expect, it } from "vitest";
import { ageAt, targetHeadline } from "./index";
import { unpricedLabs } from "./clinical-markers";
import { fields, model, type MemberEvidence } from "./model";

const date = "2030-01-15";
const lab = (marker: string, unit: string, value: number) =>
  ({ date, marker, unit, value, fasting: true, collected_at: date + "T08:00:00Z", draw_id: "synthetic-draw" });

/** Every lab reading the rule judges: the survey labs and the clinical candidates a lab result supplies. */
const readings: Record<string, { labs: (value: number) => ReturnType<typeof lab>[]; range: number[] }> = {};
for (const [marker, [key, unit]] of Object.entries(model.labs)) {
  const f = fields[key];
  readings[key] ??= { labs: (value) => [lab(marker, unit, value)], range: [f.min, f.max] };
}
for (const [key, c] of Object.entries(model.candidates)) {
  if (c.group === "body") continue;
  const own = readings[key]?.range ?? [c.min, c.max];
  const range = [Math.max(own[0], c.min), Math.min(own[1], c.max)];
  readings[key] = key === "homa_ir"
    ? { labs: (value) => [lab("glucose", "mg/dL", 90), lab("insulin", "uIU/mL", (value * 405) / 90)], range: [0.1, 60] }
    : { labs: (value) => [lab(key === "fasting_glucose" ? "glucose" : key, c.unit, value)], range };
}

function spread([low, high]: number[]) {
  return Array.from({ length: 8 }, (_, i) => (low > 0 ? low * (high / low) ** (i / 7) : low + ((high - low) * i) / 7));
}

/** A reading is priced when some value of it moves the headline, or its row ever carries years. */
function priced(key: string) {
  for (const age of [25, 50, 75])
    for (const sex of ["male", "female"] as const)
      for (const others of [false, true]) {
        // With others: every other lab at a middling value, a body measure, clinic pressure and answers.
        const background: Partial<MemberEvidence> = others ? {
          labs: Object.entries(readings).filter(([k]) => k !== key).flatMap(([, r]) => r.labs(Math.sqrt(Math.max(r.range[0], 0.01) * r.range[1]))),
          body: [{ date, height_cm: 172, weight_kg: 81, waist_cm: 94 }],
          bp: [-3, -1].flatMap(d => ["08:00", "08:04"].map(time => {
            const day = new Date(Date.parse(date) + d * 86_400_000).toISOString().slice(0, 10);
            return { date: day, measured_at: day + "T" + time, setting: "office", systolic: 134, diastolic: 84 };
          })),
          checkins: [{ date, smoking: "former", disease: false }],
        } : { checkins: [{ date, smoking: "never" }] };
        const evidence = (value: number): MemberEvidence => ({ profile: { age, age_as_of: date, sex }, ...background,
          labs: [...background.labs ?? [], ...readings[key].labs(value)] });
        const headlines = spread(readings[key].range).map(value => {
          const data = evidence(value);
          return targetHeadline(data, date, ageAt(data, date, date).age, sex === "male" ? "1" : "2")!;
        });
        if (headlines.some(h => h.value !== headlines[0].value || (h.rows[key]?.years ?? 0) !== 0)) return true;
      }
  return false;
}

it("drops from the age list exactly the lab readings the engine never prices", () => {
  const never = Object.keys(readings).filter(key => !priced(key)).sort();
  expect(never).toEqual([...unpricedLabs].sort());
  expect(never).toEqual(["alt", "b12", "bilirubin_total", "bun", "co2", "ferritin", "folate", "triglycerides"]);
});
