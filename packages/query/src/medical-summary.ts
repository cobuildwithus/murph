import * as z from "@murphai/contracts/zod-runtime";
import { resolveMetricDefinition } from "@murphai/health-metrics";
import type { CanonicalEntity } from "./canonical-entities.ts";
import type { BrowserVaultLabResultRow } from "./browser-replica/shared.ts";

const limits = {
  "Allergies": 16, "Conditions": 24, "Medications": 20, "Vaccines": 12,
  "Surgeries and procedures": 12, "Recent lab results": 24, "Latest vitals": 12,
  "Family history": 12, "Doctors and hospitals": 12, "Recent visits": 10,
} as const;
type Heading = keyof typeof limits;
export const medicalSummarySchema = z.object({
  name: z.string().nullable(), dob: z.iso.date().nullable(),
  sections: z.array(z.object({ heading: z.enum(Object.keys(limits) as [Heading, ...Heading[]]),
    rows: z.array(z.string().max(800)).max(24), omitted: z.number().int().nonnegative() })).max(10),
  sources: z.array(z.string()).max(3),
});
export type MedicalSummary = z.infer<typeof medicalSummarySchema>;
type Row = { heading: Heading; label: string; detail: string; date: string; key: string; priority: number };
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function str(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).replace(/\s+/gu, " ").trim() : "";
}
function label(value: unknown): string {
  const v = fields(value);
  const codings = list(v.coding).map(fields);
  return str(v.text) || str(v.display) || codings.map(c => str(c.display)).find(Boolean)
    || str(codings[0]?.code) || str(v.code) || str(value);
}
function code(value: unknown): string {
  return str(fields(list(fields(value).coding)[0]).code) || label(value).toLowerCase();
}
function join(...parts: unknown[]) { return parts.map(str).filter(Boolean).join(" · "); }
function row(heading: Heading, name: unknown, detail = "", date = "", key = "", priority = 0): Row {
  const label = str(name);
  return { heading, label, detail, date, key: (key || join(label, detail, date)).normalize("NFC").toLowerCase(), priority };
}
function condition(name: string, status: string, verification: string): Row[] {
  if (["refuted", "entered-in-error"].includes(verification)) return [];
  const current = ["active", "recurrence", "relapse"].includes(status);
  const past = ["resolved", "inactive"].includes(status);
  const group = current ? "Current" : past ? "Past" : status || "Status unknown";
  return [row("Conditions", name, join(group, verification === "confirmed" ? "" : verification), "", name, current ? 0 : past ? 2 : 1)];
}

function medicationRows(type: string, f: Fields, status: string): Row[] {
  if (f.doNotPerform === true || ["stopped", "not-taken", "on-hold", "declined", "draft"].includes(status)) return [];
  if (type === "fhir_medicationrequest" && ["proposal", "plan", "option"].includes(str(f.intent))) return [];
  const drug = label(f.medicationCodeableConcept) || label(f.medicationReference);
  const dosage = list(f.dosageInstruction ?? f.dosage).map(d => str(fields(d).text)).filter(Boolean);
  if (type === "fhir_medicationdispense") {
    if (status !== "completed") return [];
    return [row("Medications", drug, "Dispensed · Current use unknown", str(f.whenHandedOver), "dispense " + drug, 2)];
  }
  if (status === "completed") return [];
  const source = type === "fhir_medicationrequest" ? "order" : "statement";
  const active = status === "active";
  const detail = active ? "Active " + source : "Recorded " + source + " · Current use unknown";
  return [row("Medications", drug, join(detail, dosage.join(", ")), "", "", active ? 0 : 1)];
}

function fhirRows(type: string, f: Fields): Row[] {
  const clinical = code(f.clinicalStatus), verification = code(f.verificationStatus), status = str(f.status);
  if (["refuted", "entered-in-error"].includes(verification) || ["entered-in-error", "not-done", "cancelled"].includes(status)) return [];
  if (type.startsWith("fhir_medication")) return medicationRows(type, f, status);
  const name = label(f.code);
  switch (type) {
    case "fhir_condition": return condition(name, clinical, verification);
    case "fhir_allergyintolerance": {
      const reactions = list(f.reaction).flatMap(r => list(fields(r).manifestation).map(label));
      return [row("Allergies", name, join(reactions.join(", "), f.criticality, clinical, verification))];
    }
    case "fhir_immunization":
      return [row("Vaccines", label(f.vaccineCode), status || "Status unknown", str(f.occurrenceDateTime || f.occurrenceString))];
    case "fhir_procedure":
      return [row("Surgeries and procedures", name, status || "Status unknown", str(f.performedDateTime || fields(f.performedPeriod).start || f.performedString))];
    case "fhir_familymemberhistory":
      return list(f.condition).map(c => row("Family history", label(f.relationship) || "Relative", label(fields(c).code))).filter(r => r.detail);
    case "fhir_encounter": {
      const hospital = label(f.serviceProvider);
      return [row("Recent visits", label(list(f.type)[0]) || label(f.class) || "Encounter",
        join(hospital, status, list(f.reasonCode).map(label).join(", ")), str(fields(f.period).start)),
        row("Doctors and hospitals", hospital)];
    }
    case "fhir_careteam":
      return list(f.participant).map(fields).filter(p =>
        /(?:^|\/)(Practitioner|PractitionerRole|Organization)\//u.test(str(fields(p.member).reference)))
        .map(p => row("Doctors and hospitals", label(p.member), label(list(p.role)[0])));
    default: return [];
  }
}

function historyRows(a: Fields): Row[] {
  const fact = fields(a.clinicalFact);
  if (fact.subject === "member" || fact.subject === "family") {
    const statement = join(fact.statement, fact.status);
    const date = str(fact.clinicalDate);
    if (fact.category === "family-history") return [row("Family history", fact.label, statement, date)];
    if (fact.subject !== "member") return [];
    switch (fact.category) {
      case "condition-history": return [row("Conditions", fact.label, join("Recorded history", statement), date, "", 1)];
      case "allergy-history": return [row("Allergies", fact.label, statement, date)];
      case "procedure-history": return [row("Surgeries and procedures", fact.label, statement, date)];
      case "immunization-history": return [row("Vaccines", fact.label, statement, date)];
      case "encounter-history": return [row("Recent visits", fact.label, statement, date)];
    }
  }
  const type = str(a.noteType);
  if (!/^fhir_(?:condition|allergyintolerance|medicationrequest|medicationdispense|medicationstatement|procedure|immunization|encounter|familymemberhistory|careteam)$/u.test(type)) return [];
  // The importer writes selected JSON after a dated preamble, sometimes in ordered chunks.
  const note = list(a.sections).length ? list(a.sections).map(s => fields(s).text).join("") : a.note;
  if (typeof note !== "string") return [];
  const start = note.indexOf("\n\n{");
  if (start < 0) return [];
  try { return fhirRows(type, fields(JSON.parse(note.slice(start + 2)))); }
  catch { return []; }
}

function entityRows(e: CanonicalEntity): Row[] {
  const a = e.frontmatter ?? e.attributes, name = str(e.title);
  switch (e.family) {
    case "condition": return condition(name, str(a.clinicalStatus), str(a.verificationStatus));
    case "allergy": return [row("Allergies", a.substance || name, join(a.reaction, a.criticality, a.status))];
    case "regimen": return a.kind === "medication" && a.status === "active" && !a.stoppedOn
      ? [row("Medications", name || a.substance, join([a.dose, a.unit].map(str).filter(Boolean).join(" "), a.schedule))] : [];
    case "family": {
      const history = list(a.conditionHistory).map(fields);
      const relation = str(a.relationship) || name;
      return [...history.map(h => row("Family history", relation, join(h.condition, h.status, h.certainty))),
        ...list(a.conditions).filter(c => !history.some(h => h.condition === c)).map(c => row("Family history", relation, str(c)))];
    }
    case "provider": return [row("Doctors and hospitals", name, join(a.specialty, a.organization))];
    case "event": return eventRows(e, a, name);
    default: return [];
  }
}

function eventRows(e: CanonicalEntity, a: Fields, name: string): Row[] {
  const date = e.occurredAt ?? e.date ?? "";
  switch (e.kind) {
    case "note": return historyRows(a);
    case "clinical_assertion": return str(a.assertion).startsWith("no_known_") && a.domain === "allergy"
      ? [row("Allergies", str(a.assertion).replaceAll("_", " "), "Recorded statement", str(a.assertedOn))] : [];
    case "immunization": return [row("Vaccines", a.vaccineName || name, "", date)];
    case "encounter": return [row("Recent visits", a.encounterType || name, join(a.facility, a.reasonForVisit), date),
      row("Doctors and hospitals", a.clinician), row("Doctors and hospitals", a.facility)];
    case "body_measurement":
    case "measurement": return list(a.measurements).map(fields).flatMap(m => {
      const metric = str(m.metric || m.type);
      const definition = resolveMetricDefinition(metric);
      const key = definition?.key ?? metric;
      if (definition?.category !== "vital" && definition?.category !== "body"
        && !["heart-rate", "resting-heart-rate", "respiratory-rate", "temperature", "body-temperature"].includes(key)) return [];
      return [row("Latest vitals", definition?.displayName ?? key.replaceAll("-", " "),
        [m.value, m.unit].map(str).filter(Boolean).join(" "), date, key)];
    });
    default: return [];
  }
}

function time(date: string) {
  const parsed = Date.parse(date);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function newestFirst(left: Row, right: Row) {
  return time(right.date) - time(left.date) || left.priority - right.priority ||
    left.detail.localeCompare(right.detail, "en") || left.label.localeCompare(right.label, "en");
}

function labRow(lab: BrowserVaultLabResultRow): Row {
  const range = lab.referenceRange;
  const bounds = range?.low != null && range.high != null ? `${range.low}–${range.high}`
    : range?.low != null ? `≥${range.low}` : range?.high != null ? `≤${range.high}` : "";
  const value = lab.value === null ? lab.textValue : `${lab.comparator ?? ""}${lab.value}`;
  const flag = str(lab.flag);
  const detail = join([value, lab.unit].filter(Boolean).join(" "), flag && `Flag: ${flag}`,
    lab.parentResultStatus === "pending" ? "Pending report" : "",
    range && `Lab range: ${range.text || bounds}`);
  return row("Recent lab results", lab.analyte, detail, lab.observedAt || lab.date,
    join(lab.biomarkerKey ?? lab.metricKey, lab.specimenKind), flag && !["normal","n","unknown"].includes(flag.toLowerCase()) ? 0 : 1);
}

export function buildMedicalSummary(entities: readonly CanonicalEntity[], labs: readonly BrowserVaultLabResultRow[],
  identity: Pick<MedicalSummary, "name" | "dob">): MedicalSummary {
  const groups = new Map<Heading, Map<string, Row>>();
  const sources = new Set<string>();
  function add(r: Row) {
    if (!r.label) return;
    let group = groups.get(r.heading);
    if (!group) { group = new Map(); groups.set(r.heading, group); }
    const prior = group.get(r.key);
    const label = prior && prior.label < r.label ? prior.label : r.label;
    if (prior && r.heading === "Conditions" && prior.detail !== r.detail) {
      group.set(r.key, { ...prior, label, detail: "Source statuses differ", priority: 1 });
    } else if (!prior || newestFirst(r, prior) < 0) {
      group.set(r.key, r);
    }
  }
  for (const entity of entities) {
    const rows = entityRows(entity).filter(r => r.label);
    if (rows.length) sources.add(str(entity.attributes.noteType).startsWith("fhir_") || entity.attributes.source === "import"
      ? "Imported clinical records" : "Vault records");
    rows.forEach(add);
  }
  for (const lab of labs) add(labRow(lab));
  if (labs.length) sources.add("Lab reports");
  const sections = (Object.keys(limits) as Heading[]).flatMap(heading => {
    const group = groups.get(heading);
    if (!group) return [];
    const sorted = [...group.values()].sort((a,b) => a.priority - b.priority || time(b.date) - time(a.date)
      || a.label.localeCompare(b.label, "en") || a.detail.localeCompare(b.detail, "en"));
    return [{ heading, omitted: Math.max(0, sorted.length - limits[heading]), rows: sorted.slice(0, limits[heading]).map(r => {
      const line = join(r.label, r.detail, r.date.replace(/^(\d{4}-\d{2}-\d{2})T.*$/u, "$1"));
      return line.length > 800 ? line.slice(0, 797).trimEnd() + "…" : line;
    }) }];
  });
  return { ...(sections.length ? identity : { name: null, dob: null }), sections, sources: [...sources].sort() };
}
