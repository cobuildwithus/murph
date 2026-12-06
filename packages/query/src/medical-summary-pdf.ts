import { buffer } from "node:stream/consumers";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toLocalDayKey } from "@murphai/contracts/time";
import PDFDocument from "pdfkit";
import { summaryDate, type MedicalSummary, type LabSection } from "./medical-summary-model.ts";

function installedFonts() {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fonts");
  return { body: path.join(dir, "DMSans-400.ttf"), bold: path.join(dir, "DMSans-600.ttf"),
    heading: path.join(dir, "Fraunces-600.ttf") };
}
const ink = "#222222", gray = "#5c5c5c";
const left = 44, right = 568, labels = 168, details = 326, bottom = 760;
const leading: Record<number, number> = { 7.5: 11, 8: 11, 8.5: 12, 9.5: 13, 10: 14, 12: 15, 26: 30 };
type Face = "body" | "bold" | "heading";
type Cell = { text: string; x: number; width: number; face?: Face; size?: number; spacing?: number; color?: string };
type Line = { cells: Cell[]; top?: number; after?: number; shaded?: boolean; rule?: string; group?: boolean };
const small = (text: string, x: number, width: number): Cell =>
  ({ text, x, width, face: "bold", size: 7.5, spacing: 1, color: gray });

function labLines(section: LabSection) {
  const wideFlag = section.rows.some(r => r.flag === "ABNORMAL" || r.flag === "CRITICAL");
  const xs = [172, wideFlag ? 307 : 326, wideFlag ? 373 : 392, wideFlag ? 447 : 466, 504, right + 4];
  const cells = (texts: string[], heading = false): Cell[] => texts.map((text, i) => {
    const width = xs[i + 1]! - xs[i]! - 8;
    return heading ? small(text, xs[i]!, width) : { text, x: xs[i]!, width };
  });
  const header: Line = { cells: cells(["TEST", "RESULT", "LAB’S RANGE", "FLAG", "DATE"], true), rule: ink, after: 3 };
  const flagged = section.rows.map(r => Boolean(r.flag));
  const rows: Line[] = section.rows.map((r, index) => {
    const emphasized = flagged[index];
    const parts = cells([r.test, [r.value, r.unit].filter(Boolean).join(" "), r.range, r.flag, r.date]);
    if (emphasized) for (const i of [0, 1, 3]) parts[i]!.face = "bold";
    return { cells: parts, shaded: emphasized, top: 2 + (index === 0 || flagged[index - 1] !== emphasized ? 2 : 0),
      after: 2 + (emphasized && !flagged[index + 1] ? 2 : 0), rule: emphasized ? undefined : "#e2e2e2" };
  });
  const count = section.inRangeOmitted;
  const date = section.inRangeOmittedDate?.replace(/, \d{4}$/u, "");
  const more = count === 1 ? "1 more result" : `${count} more results`;
  const notes: string[] = [];
  if (count) notes.push(`${more}${date ? " from " + date : ""} ${count === 1 ? "was" : "were"} in range.`);
  const rest = section.omitted - count;
  if (rest > 0) notes.push(`${rest} additional ${rest === 1 ? "result" : "results"} omitted.`);
  if (notes.length) rows.push({ top: 5, cells: [{ text: notes.join(" "), x: 172, width: right - 172, size: 8.5, color: gray }] });
  return { header, rows };
}
const groupTitles = { current: "CURRENT", past: "PAST", unknown: "NO STATUS ON RECORD" } as const;
function sectionLines(section: MedicalSummary["sections"][number]) {
  if (section.heading === "Recent lab results") return labLines(section);
  const rows: Line[] = [];
  let previous = "";
  for (const r of section.rows) {
    if ("group" in r && r.group !== previous) {
      rows.push({ cells: [small(groupTitles[r.group], labels, right - labels)], top: previous ? 4 : 0, after: 3, group: true });
      previous = r.group;
    }
    rows.push({ cells: [
      { text: r.label, x: labels, width: 150, face: "bold" },
      { text: r.detail, x: details, width: right - details },
    ], after: 3 });
  }
  if (section.omitted) rows.push({ cells: [{ text: `${section.omitted} additional ${section.omitted === 1 ? "entry" : "entries"} omitted.`,
    x: labels, width: right - labels, size: 8.5, color: gray }] });
  return { rows, header: undefined };
}

export async function renderMedicalSummaryPdf(summary: MedicalSummary, now: Date | string = new Date(), fonts = installedFonts()) {
  const day = toLocalDayKey(now, summary.timeZone ?? "UTC");
  const doc = new PDFDocument({ size: "LETTER", margin: 0, font: fonts.body, bufferPages: true, autoFirstPage: false,
    info: { Title: "Medical summary", Creator: "Murph", CreationDate: new Date(day + "T00:00:00Z") } });
  const output = buffer(doc);
  function style(c: Cell) {
    doc.font(fonts[c.face ?? "body"]).fontSize(c.size ?? 9.5).fillColor(c.color ?? ink);
    return { width: c.width, characterSpacing: c.spacing ?? 0, lineGap: 0 };
  }
  function height(c: Cell) {
    if (!c.text) return 0;
    const options = style(c);
    const actual = doc.currentLineHeight(true);
    return Math.ceil(doc.heightOfString(c.text, options) / actual - 0.001) * (leading[c.size ?? 9.5] ?? actual);
  }
  function print(c: Cell, y: number) {
    if (c.text) doc.text(c.text, c.x, y, style(c));
  }
  function rule(y: number, color: string, width: number, x = left) {
    doc.strokeColor(color).lineWidth(width).moveTo(x, y).lineTo(right, y).stroke();
  }
  let y = 0, bodyStart = 0;
  const headerNumberYs: number[] = [];
  function page() {
    doc.addPage();
    print({ ...small("MEDICAL SUMMARY", left, 300), size: 8, spacing: 1.28 }, 40);
    const name: Cell = { text: summary.name ?? "", x: left, width: 310, face: "heading", size: 26, spacing: -0.26 };
    if (height(name) > 220) name.size = 16;
    print(name, 53);
    const dobY = Math.max(86, 53 + height(name));
    if (summary.dob) print({ text: "Date of birth: " + summaryDate(summary.dob, true), x: left, width: 315, size: 10 }, dobY);
    doc.font(fonts.body).fontSize(9).fillColor(gray).text("Made by Murph on " + summaryDate(day, true),
      360, dobY - 12, { width: right - 360, align: "right" });
    headerNumberYs.push(dobY + 2);
    bodyStart = dobY + 27;
    rule(bodyStart, ink, 1.5);
    y = bodyStart;
  }
  function lineHeight(line: Line) {
    return Math.max(...line.cells.map(height), 0) + (line.top ?? 0) + (line.after ?? 0);
  }
  function draw(line: Line) {
    const h = lineHeight(line);
    if (line.shaded) doc.rect(labels, y, right - labels, h).fill("#f1f1f1");
    for (const c of line.cells) print(c, y + (line.top ?? 0));
    y += h;
    if (line.rule) rule(y, line.rule, line.rule === ink ? 0.75 : 0.5, labels);
  }
  // Split only when a single cell exceeds a fresh page's capacity. Use PDFKit's
  // own wrapping measurements and keep Unicode code points intact.
  function chunks(c: Cell, available: number): string[] {
    const pieces: string[] = [];
    let remaining = c.text;
    while (height({ ...c, text: remaining }) > available) {
      const chars = Array.from(remaining);
      let lo = 1, hi = chars.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (height({ ...c, text: chars.slice(0, mid).join("") }) <= available) lo = mid;
        else hi = mid - 1;
      }
      const prefix = chars.slice(0, lo).join("");
      const split = prefix.lastIndexOf(" ") > 0 ? prefix.lastIndexOf(" ") : prefix.length;
      pieces.push(remaining.slice(0, split));
      remaining = remaining.slice(split).trimStart();
    }
    return [...pieces, remaining];
  }
  function fitRows(rows: Line[], available: number): Line[] {
    return rows.flatMap(line => {
      if (lineHeight(line) <= available) return [line];
      const slices = line.cells.map(c => chunks(c, available - (line.top ?? 0) - (line.after ?? 0)));
      return Array.from({ length: Math.max(...slices.map(parts => parts.length)) }, (_, i) =>
        ({ ...line, cells: line.cells.map((c, j) => ({ ...c, text: slices[j]![i] ?? "" })) }));
    });
  }
  function drawSection(section: MedicalSummary["sections"][number]) {
    const { header, rows: content } = sectionLines(section);
    const heading: Cell = { text: section.heading, x: left, width: 108, face: "heading", size: 12 };
    const caption: Cell = { text: "Latest result for each test, with the lab’s own range and flag.", x: left, width: 105,
      size: 8, color: gray };
    const sideHeight = height(heading) + (header ? 4 + height(caption) : 0);
    const tableHead = header ? lineHeight(header) : 0;
    const rows = fitRows(content, bottom - bodyStart - tableHead - 20 - 18);
    const contentHeight = rows.reduce((sum, line) => sum + lineHeight(line), tableHead);
    const total = 20 + Math.max(sideHeight, contentHeight);
    const firstRows = rows.slice(0, rows[0]?.group ? 2 : 1);
    const first = 20 + Math.max(sideHeight, tableHead + firstRows.reduce((n, line) => n + lineHeight(line), 0));
    if (y > bodyStart && y + Math.min(total <= bottom - bodyStart ? total : first, bottom - bodyStart) > bottom) page();
    function begin() {
      y += 10;
      const sideBottom = y + sideHeight;
      print(heading, y);
      if (header) {
        print(caption, y + height(heading) + 4);
        draw(header);
      }
      return sideBottom;
    }
    let sideBottom = begin();
    let activeGroup: Line | undefined;
    for (const [i, line] of rows.entries()) {
      const next = line.group ? rows[i + 1] : undefined;
      if (y + lineHeight(line) + (next ? lineHeight(next) : 0) + 10 > bottom) {
        page();
        sideBottom = begin();
        if (activeGroup && !line.group) draw(activeGroup);
      }
      if (line.group) activeGroup = line;
      draw(line);
    }
    y = Math.max(sideBottom, y - (header ? 0 : 3)) + 10;
    if (!header) { rule(y, "#c9c9c9", 0.75); y += 0.75; }
  }
  page();
  for (const section of summary.sections) drawSection(section);
  const sources = new Intl.ListFormat("en-US", { style: "long", type: "conjunction" }).format(summary.sources);
  const footer: Cell = { text: (sources ? "From " + sources + ". " : "") +
    "Made by Murph, not by a doctor. Check anything important with the source.", x: left, width: right - left, size: 8.5, color: gray };
  for (const text of chunks(footer, bottom - bodyStart - 15)) {
    const part = { ...footer, text };
    if (y + 15 + height(part) > bottom) page();
    print(part, y + 15);
    y += 15 + height(part);
  }
  for (const [i, at] of headerNumberYs.entries()) {
    doc.switchToPage(i);
    doc.font(fonts.body).fontSize(9).fillColor(gray).text(`Page ${i + 1} of ${headerNumberYs.length}`, 360, at,
      { width: right - 360, align: "right" });
  }
  doc.end();
  return output;
}
