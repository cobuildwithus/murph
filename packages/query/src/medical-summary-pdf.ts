import { buffer } from "node:stream/consumers";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import type { MedicalSummary } from "./medical-summary.ts";

function installedFonts() {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fonts");
  return { body: path.join(dir, "DMSans-400.ttf"), heading: path.join(dir, "Fraunces-400.ttf") };
}

export async function renderMedicalSummaryPdf(summary: MedicalSummary, day: string, { body, heading } = installedFonts()) {
  const doc = new PDFDocument({ size: "LETTER", margin: 48, font: body, bufferPages: true,
    info: { Title: "Medical summary", Creator: "Murph", CreationDate: new Date(day + "T00:00:00Z") } });
  const bottom = 725;
  function room(height: number) {
    if (doc.y + height > bottom) doc.addPage();
  }
  doc.font(heading).fontSize(32).text("Medical summary");
  doc.moveDown(0.2).font(body).fontSize(13);
  if (summary.name) doc.text(summary.name);
  if (summary.dob) doc.text("Date of birth  " + summary.dob);
  doc.fontSize(10).fillColor("#444444").text("Made by Murph on " + day);
  for (const section of summary.sections) {
    doc.font(body).fontSize(10.5);
    room(46 + doc.heightOfString(section.rows[0] ?? ""));
    doc.y += 12;
    doc.strokeColor("#9b9b9b").lineWidth(0.5).moveTo(48, doc.y).lineTo(564, doc.y).stroke();
    doc.y += 6;
    doc.font(heading).fontSize(17).fillColor("#181818").text(section.heading);
    doc.y += 4;
    doc.font(body).fontSize(10.5);
    for (const line of section.rows) {
      room(doc.heightOfString(line) + 3);
      doc.text(line);
      doc.y += 3;
    }
    if (section.omitted) {
      room(16);
      doc.fontSize(9).text(`+${section.omitted} more in the full record`);
    }
  }
  room(40);
  doc.y += 14;
  doc.font(body).fontSize(9).fillColor("#444444").text("Sources: " + summary.sources.join(", "));
  const pages = doc.bufferedPageRange().count;
  for (let p = 0; p < pages; p++) {
    doc.switchToPage(p);
    doc.font(body).fontSize(8).fillColor("#555555").text(`Medical summary   ·   ${p + 1} / ${pages}`,
      48, 735, { lineBreak: false });
  }
  doc.end();
  return buffer(doc);
}
