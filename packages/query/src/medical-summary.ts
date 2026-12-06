import { resolveMetricDefinition, resolveWearableProviderDescriptor } from "@murphai/health-metrics";
import { extractMetricPointsFromCanonicalEntities } from "./metrics/index.ts";
import type { CanonicalEntity } from "./canonical-entities.ts";
import type { BrowserVaultLabResultRow } from "./browser-replica/shared.ts";
import { buildLabSection } from "./medical-summary-labs.ts";
import { cell, sectionLimits, summaryDate, type ConditionGroup, type Heading, type MedicalSummary } from "./medical-summary-model.ts";
export { medicalSummarySchema, type MedicalSummary } from "./medical-summary-model.ts";

type Fields = Record<string, unknown>;
type ClinicalHeading = Exclude<Heading, "Recent lab results">;
type Entry = { heading: ClinicalHeading; label: string; detail: string; date: string; organization?: string; group?: ConditionGroup };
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
function capitalize(text: string) { return text.charAt(0).toUpperCase() + text.slice(1); }
function sentence(text: string) { return text ? capitalize(text).replace(/([^.!?])$/u, "$1.") : ""; }
function row(heading: ClinicalHeading, name: unknown, detail = "", date = ""): Entry {
  return { heading, label: str(name), detail, date };
}
function condition(name: string, status: string, verification: string, onset: string, end: string): Entry[] {
  if (["refuted", "entered-in-error"].includes(verification)) return [];
  const current = ["active", "recurrence", "relapse"].includes(status);
  const past = ["resolved", "inactive", "remission"].includes(status);
  const group = current ? "current" : past ? "past" : "unknown";
  const since = current && onset ? sentence(/^since\s/iu.test(onset) ? onset : "Since " + summaryDate(onset)) : "";
  const ended = past ? [sentence(summaryDate(end)), sentence(status)].filter(Boolean).join(" ") : "";
  const qualifier = verification && verification !== "confirmed" ? sentence(verification) : "";
  return [{ ...row("Conditions", name, [since, ended, qualifier].filter(Boolean).join(" ")), group }];
}
function allergy(name: string, reaction: string, criticality: string, status: string, verification = "") {
  const details = [sentence(reaction), criticality === "high" ? "Severe." : "",
    ["resolved", "inactive"].includes(status) ? sentence(status) : "", verification === "unconfirmed" ? "Unconfirmed." : ""];
  return row("Allergies", name, details.filter(Boolean).join(" "));
}
function visit(type: string, date: string, clinician: string, facility: string): Entry[] {
  return [row("Recent visits", summaryDate(date) || "Date unavailable", join(type || "Visit",
    [clinician, facility].filter(Boolean).join(", ")), date),
    row("Doctors and hospitals", clinician, facility), row("Doctors and hospitals", facility, "")];
}
function medication(f: Fields): Entry[] {
  if (f.status !== "active" || f.doNotPerform === true || ["proposal", "plan", "option"].includes(str(f.intent))) return [];
  const name = label(f.medicationCodeableConcept) || label(f.medicationReference);
  return [row("Medications", name, list(f.dosageInstruction ?? f.dosage).map(d => str(fields(d).text)).filter(Boolean).join(". "))];
}
function historyCondition(f: Fields, clinical: string, verification: string) {
  return condition(label(f.code), clinical, verification,
    str(f.onsetDateTime || fields(f.onsetPeriod).start || f.onsetString),
    str(f.abatementDateTime || fields(f.abatementPeriod).end || f.abatementString));
}
function careTeamRows(f: Fields): Entry[] {
  const organizations = list(f.managingOrganization).map(label).filter(Boolean);
  const rows = organizations.map(name => ({ ...row("Doctors and hospitals", name), organization: name }));
  for (const participant of list(f.participant).map(fields)) {
    const member = fields(participant.member);
    const type = /(?:^|\/)(Practitioner|PractitionerRole|Organization)\//u.exec(str(member.reference))?.[1];
    const name = str(member.display);
    if (!type || !name) continue;
    const organization = label(participant.onBehalfOf);
    rows.push({ ...row("Doctors and hospitals", name, join(label(list(participant.role)[0]), organization)),
      organization: type === "Organization" ? name : organization });
  }
  return rows;
}
function historyRows(type: string, f: Fields): Entry[] {
  const clinical = code(f.clinicalStatus), verification = code(f.verificationStatus);
  if (["refuted", "entered-in-error"].includes(verification) || ["entered-in-error", "not-done", "cancelled"].includes(str(f.status))) return [];
  switch (type) {
    case "fhir_condition": return historyCondition(f, clinical, verification);
    case "fhir_allergyintolerance": return [allergy(label(f.code),
      list(f.reaction).flatMap(r => list(fields(r).manifestation).map(label)).join(", "), str(f.criticality), clinical, verification)];
    case "fhir_medicationrequest":
    case "fhir_medicationstatement": return medication(f);
    case "fhir_immunization": return [row("Vaccines", label(f.vaccineCode), "", str(f.occurrenceDateTime || f.occurrenceString))];
    case "fhir_procedure": return f.status && f.status !== "completed" ? [] : [row("Surgeries and procedures", label(f.code), "",
      str(f.performedDateTime || fields(f.performedPeriod).start || f.performedString))];
    case "fhir_familymemberhistory": return list(f.condition).map(c =>
      row("Family history", capitalize(label(f.relationship) || "Relative"), label(fields(c).code)));
    case "fhir_encounter": return visit(label(list(f.type)[0]) || label(f.class), str(fields(f.period).start), "", label(f.serviceProvider));
    case "fhir_careteam": return careTeamRows(f);
    default: return [];
  }
}
function noteRows(a: Fields): Entry[] {
  const fact = fields(a.clinicalFact);
  const date = str(fact.clinicalDate);
  if (fact.category === "family-history" && ["member", "family"].includes(str(fact.subject))) {
    const relationship = list(fact.qualifiers).map(fields).find(q => q.name === "relationship");
    return [row("Family history", capitalize(str(relationship?.value) || "Relative"), str(fact.statement))];
  }
  if (fact.subject === "member") {
    switch (fact.category) {
      case "condition-history": return condition(str(fact.label), code(fact.status), "", "", "");
      case "allergy-history": return [row("Allergies", fact.label, sentence(str(fact.statement)))];
      case "procedure-history": return [row("Surgeries and procedures", fact.label, "", date)];
      case "immunization-history": return [row("Vaccines", fact.label, "", date)];
      case "encounter-history": return visit(str(fact.label), date, "", str(a.facility));
    }
  }
  const type = str(a.noteType);
  if (!/^fhir_(condition|allergyintolerance|medicationrequest|medicationstatement|procedure|immunization|encounter|familymemberhistory|careteam)$/u.test(type)) return [];
  const note = list(a.sections).length ? list(a.sections).map(s => fields(s).text).join("") : a.note;
  if (typeof note !== "string") return [];
  const start = note.indexOf("\n\n{");
  if (start < 0) return [];
  try { return historyRows(type, fields(JSON.parse(note.slice(start + 2)))); }
  catch { return []; }
}

function deviceName(a: Fields, fallback?: string | null) {
  const origin = fields(a.dataOrigin);
  const provider = str(origin.sourceProviderSlug || a.provider || fallback || origin.aggregatorProvider);
  if (["apple-health-kit", "apple-healthkit", "apple-health"].includes(provider)) return "Apple Health";
  if (provider === "apple-watch") return "Apple Watch";
  return resolveWearableProviderDescriptor(provider)?.displayName ?? "";
}
function isVitalMetric(key: string, category?: string) {
  return category === "vital" || category === "body" ||
    ["heart-rate", "resting-heart-rate", "respiratory-rate", "temperature", "body-temperature"].includes(key);
}
function vitalRows(measurements: Fields[], date: string, where: string): Entry[] {
  const values = measurements.map(m => {
    const raw = str(m.metric || m.type);
    const def = resolveMetricDefinition(raw);
    return { key: def?.key ?? raw, label: def?.displayName ?? capitalize(raw.replaceAll("-", " ")),
      category: def?.category, value: str(m.value), unit: str(m.unit) };
  }).filter(m => m.value);
  const systolic = values.find(m => m.key === "systolic-blood-pressure");
  const diastolic = values.find(m => m.key === "diastolic-blood-pressure");
  const paired = systolic && diastolic && systolic.unit && systolic.unit === diastolic.unit;
  const vital = (name: string, value: string) => row("Latest vitals", name, join(value, summaryDate(date), where), date);
  const rows = paired ? [vital("Blood pressure", `${systolic.value}/${diastolic.value} ${systolic.unit}`)] : [];
  for (const m of values) {
    if (paired && (m === systolic || m === diastolic)) continue;
    if (!isVitalMetric(m.key, m.category)) continue;
    const name = m.key === "body-height" ? "Height" : m.key === "body-weight" ? "Weight" : m.label;
    rows.push(vital(name, [m.value, m.unit].filter(Boolean).join(" ")));
  }
  return rows;
}
function eventRows(e: CanonicalEntity, a: Fields): Entry[] {
  const date = e.occurredAt ?? e.date ?? "";
  const where = str(a.facility) || deviceName(a);
  switch (e.kind) {
    case "note": return noteRows(a);
    case "clinical_assertion": return a.domain === "allergy" && str(a.assertion).startsWith("no_known_")
      ? [row("Allergies", capitalize(str(a.assertion).replaceAll("_", " ")))] : [];
    case "procedure": return a.status === "completed" ? [row("Surgeries and procedures", a.procedure || e.title, "", date)] : [];
    case "immunization": return [row("Vaccines", a.vaccineName || e.title, "", date)];
    case "encounter": return visit(str(a.encounterType || e.title), date, str(a.clinician), str(a.facility));
    case "body_measurement":
    case "measurement": return vitalRows(list(a.measurements).map(fields), date, where);
    default: return [];
  }
}
function memberReported(a: Fields) {
  return /^(?:member[- ]reported|self[- ]reported|told to murph)[.!]?$/iu.test(str(a.note));
}
function regimen(a: Fields, title: string): Entry[] {
  if (!["medication", "supplement"].includes(str(a.kind)) || a.status !== "active" || a.stoppedOn) return [];
  const substance = str(a.substance);
  const name = title && title.toLowerCase().includes(substance.toLowerCase()) ? title : substance || title;
  const strength = [str(a.dose), str(a.unit)].filter(Boolean).join(" ");
  const label = strength && !name.toLowerCase().includes(strength.toLowerCase()) ? name + " " + strength : name;
  const schedule = str(a.schedule);
  return [row("Medications", label, memberReported(a) ? [sentence(schedule), "Told to Murph."].filter(Boolean).join(" ") : schedule)];
}
function entityRows(e: CanonicalEntity, a: Fields): Entry[] {
  const name = str(e.title);
  switch (e.family) {
    case "condition": return condition(name, str(a.clinicalStatus), str(a.verificationStatus), "", str(a.resolvedOn));
    case "allergy": return [allergy(str(a.substance || name), str(a.reaction), str(a.criticality), str(a.status))];
    case "regimen": return regimen(a, name);
    case "family": {
      const history = list(a.conditionHistory).map(fields);
      const relation = capitalize(str(a.relationship) || name);
      return [...history.map(h => row("Family history", relation, [str(h.condition), h.onsetAge != null && "at " + h.onsetAge,
        h.status !== "present" && h.status, ["denied", "suspected", "unknown"].includes(str(h.certainty)) && h.certainty].filter(Boolean).join(" "))),
        ...list(a.conditions).filter(c => !history.some(h => h.condition === c)).map(c => row("Family history", relation, str(c)))];
    }
    case "provider": return [{ ...row("Doctors and hospitals", name, join(a.specialty, a.organization)),
      organization: a.specialty ? str(a.organization) : undefined }];
    case "event": return eventRows(e, a);
    default: return [];
  }
}

function newestFirst(a: Entry, b: Entry) {
  const time = (d: string) => Number.isNaN(Date.parse(d)) ? -Infinity : Date.parse(d);
  return time(b.date) - time(a.date) || a.label.localeCompare(b.label, "en") || a.detail.localeCompare(b.detail, "en");
}
function groupedRows(heading: ClinicalHeading, entries: Entry[]): Entry[] {
  const groups = new Map<string, Entry[]>();
  const richProviders = new Map<string, Set<string>>();
  if (heading === "Doctors and hospitals") {
    for (const r of entries) {
      const organization = r.organization;
      if (!organization || !r.detail.includes(" · ")) continue;
      const known = richProviders.get(r.label) ?? new Set<string>();
      known.add(organization);
      richProviders.set(r.label, known);
    }
  }
  for (const r of entries.sort(newestFirst)) {
    if (richProviders.get(r.label)?.has(r.detail)) continue;
    const byLabel = ["Conditions", "Family history", "Vaccines", "Latest vitals"].includes(heading);
    const key = (byLabel ? r.label : JSON.stringify([r.label, r.detail, r.date])).normalize("NFC").toLowerCase();
    const group = groups.get(key);
    if (group) group.push(r); else groups.set(key, [r]);
  }
  return [...groups.values()].map(group => mergeGroup(heading, group)).sort(newestFirst);
}
function mergeGroup(heading: ClinicalHeading, rows: Entry[]): Entry {
  const first = rows[0]!;
  if (heading === "Conditions") {
    const known = rows.filter(r => r.group !== "unknown");
    if (new Set(known.map(r => r.group)).size > 1) return { ...first, detail: "", group: "unknown" };
    return (known.length ? known : rows).find(r => r.detail) ?? known[0] ?? first;
  }
  if (heading === "Family history") return { ...first, detail: [...new Set(rows.map(r => r.detail).filter(Boolean))].join(", ") };
  if (heading === "Vaccines") {
    const dates = new Set(rows.map(r => summaryDate(r.date)).filter(Boolean));
    const date = summaryDate(first.date);
    return { ...first, detail: dates.size > 1 ? `${dates.size} doses, last ${date}` : date };
  }
  if (heading === "Surgeries and procedures") return { ...first, detail: summaryDate(first.date) };
  return first;
}
function sectionFor(heading: ClinicalHeading, entries: Entry[]): MedicalSummary["sections"][number] {
  const sorted = groupedRows(heading, entries);
  const limit = sectionLimits[heading];
  const omitted = Math.max(0, sorted.length - limit);
  const cells = (r: Entry) => ({ label: cell(r.label), detail: cell(r.detail, 800) });
  if (heading === "Conditions") {
    const groups = ["current", "past", "unknown"] as const;
    const rows = groups.flatMap(group => sorted.filter(r => r.group === group).map(r => ({ ...cells(r), group })));
    return { heading, rows: rows.slice(0, limit), omitted };
  }
  return { heading, rows: sorted.slice(0, limit).map(cells), omitted };
}

function collectClinicalRows(entities: readonly CanonicalEntity[]) {
  const groups = new Map<ClinicalHeading, Entry[]>();
  const sources = new Set<string>(), devices = new Set<string>();
  let personal = false;
  for (const e of entities) {
    const a = e.frontmatter ?? e.attributes;
    const rows = entityRows(e, a).filter(r => r.label);
    if (!rows.length) continue;
    const facility = str(a.facility || a.organization);
    if (facility) sources.add(facility);
    const device = deviceName(a);
    if (device) devices.add(device);
    if (memberReported(a)) personal = true;
    for (const r of rows) {
      if (r.organization) sources.add(r.organization);
      if (a.noteType === "fhir_encounter" && r.heading === "Doctors and hospitals") sources.add(r.label);
      const group = groups.get(r.heading);
      if (group) group.push(r); else groups.set(r.heading, [r]);
    }
  }
  return { groups, sources, devices, personal };
}

function addObservedVitals(entities: readonly CanonicalEntity[], collections: ReturnType<typeof collectClinicalRows>) {
  const { groups, sources, devices } = collections;
  const observations = entities.filter(e => {
    if (e.kind !== "observation" && e.kind !== "metric_sample") return false;
    const key = str(e.attributes.metric || e.stream);
    const definition = resolveMetricDefinition(key);
    return isVitalMetric(definition?.key ?? key, definition?.category);
  });
  const byId = new Map(observations.map(e => [e.entityId, e]));
  const newestVitals = new Map<string, Entry>();
  for (const point of extractMetricPointsFromCanonicalEntities(observations)) {
    const entity = byId.get(point.source.recordId);
    if (!entity || point.value === null) continue;
    const where = str(entity.attributes.facility) || deviceName(entity.attributes, point.provenance.provider);
    const [entry] = vitalRows([{ metric: point.metricKey, value: point.value, unit: point.unit }], point.effectiveDate, where);
    if (!entry) continue;
    entry.date = point.observedAt || point.effectiveDate;
    const previous = newestVitals.get(entry.label);
    if (!previous || newestFirst(entry, previous) < 0) newestVitals.set(entry.label, entry);
    if (where) (entity.attributes.facility ? sources : devices).add(where);
  }
  if (newestVitals.size) groups.set("Latest vitals", [...(groups.get("Latest vitals") ?? []), ...newestVitals.values()]);
}

function sourceNames(labs: readonly BrowserVaultLabResultRow[], name: string | null, collections: ReturnType<typeof collectClinicalRows>) {
  const { sources, devices, personal } = collections;
  const reports = new Set<string>();
  for (const lab of labs) reports.add(`${lab.labName || "a lab PDF"} (${summaryDate(lab.date)})`);
  const firstName = name?.trim().split(/\s+/u)[0];
  const names = [...sources].sort().concat([...reports].sort(), [...devices].sort());
  const shown = names.slice(0, personal ? 22 : 23);
  if (shown.length < names.length) shown.push("other medical records");
  if (personal) shown.push(`what ${firstName || "you"} told Murph`);
  if (!shown.length) shown.push("your medical records");
  return shown.map(s => cell(s));
}

export function buildMedicalSummary(entities: readonly CanonicalEntity[], labs: readonly BrowserVaultLabResultRow[],
  identity: Pick<MedicalSummary, "name" | "dob">): MedicalSummary {
  const collections = collectClinicalRows(entities);
  addObservedVitals(entities, collections);
  const sections: MedicalSummary["sections"] = [];
  for (const heading of Object.keys(sectionLimits) as Heading[]) {
    if (heading === "Recent lab results") {
      const lab = buildLabSection(labs);
      if (lab) sections.push(lab);
    } else {
      const entries = collections.groups.get(heading);
      if (entries) sections.push(sectionFor(heading, entries));
    }
  }
  if (!sections.length) return { name: null, dob: null, sections, sources: [] };
  return { ...identity, sections, sources: sourceNames(labs, identity.name, collections) };
}
