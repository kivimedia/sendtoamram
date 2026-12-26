import PDFDocument from "pdfkit";
import path from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";
import { currencyOf, totalsByCurrency } from "./money";

interface DocumentRow {
  vendor?: string;
  vendorName?: string;
  amountCents: number;
  currency?: string;
  issuedAt: string;
  category?: string;
  status?: string;
  type?: string;
}

function formatAmount(cents: number): string {
  if (cents === 0) return "—";
  return `${(cents / 100).toLocaleString("he-IL", { maximumFractionDigits: 0 })}`;
}

function formatDate(dateIso: string): string {
  try {
    const d = new Date(dateIso);
    return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
  } catch {
    return dateIso;
  }
}

const STATUS_LABELS: Record<string, string> = {
  sent: "נשלח",
  pending: "ממתין",
  review: "לבדיקה",
  SENT: "נשלח",
  PENDING: "ממתין",
  REVIEW: "לבדיקה",
};

const FONT_FILE = "Alef-Regular.ttf"; // has Hebrew, English, digits and currency signs

function getFontPath(): string {
  // No __dirname here: the live site is one bundled ESM file, where it does not exist.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled: assets/ sits next to the bundle (scripts/build-api.mjs)
    path.join(here, "assets", FONT_FILE),
    // Dev: server/services/pdf.ts → server/assets/
    path.join(here, "..", "assets", FONT_FILE),
    path.join(process.cwd(), "server", "assets", FONT_FILE),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`Report font ${FONT_FILE} is missing`);
  return found;
}

/** PDFKit lays each Hebrew word out correctly but places words left to right; flip runs of Hebrew words. */
export function hebrewWordOrder(text: string): string {
  return text.replace(/[\u0590-\u05FF"']+(?: [\u0590-\u05FF"']+)+/g, (run) => run.split(" ").reverse().join(" "));
}

/**
 * A receipt that came as the mail itself (Apple attaches no file), as a PDF. The same mail always
 * gives the same bytes: the sender knows by them that this receipt already went out.
 */
export async function generateMailPdf(mail: {
  from: string; subject: string; receivedAt: Date; text: string;
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fontPath = getFontPath();
    const doc = new PDFDocument({
      font: fontPath,
      size: "A4",
      margin: 50,
      info: { Title: mail.subject, Author: mail.from, CreationDate: mail.receivedAt },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.fontSize(14).fillColor("#111111").text(hebrewWordOrder(mail.subject));
    doc.moveDown(0.3).fontSize(9).fillColor("#444444");
    doc.text(`From: ${mail.from}`);
    doc.text(`Received: ${mail.receivedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`);
    doc.moveDown(1).fontSize(10).fillColor("#111111");
    for (const line of mail.text.slice(0, 8000).split("\n")) doc.text(hebrewWordOrder(line) || " ");
    doc.end();
  });
}

export async function generateMonthlyReport(
  businessId: string,
  monthKey: string,
  businessName: string,
  accountantName: string,
  documents: DocumentRow[],
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const fontName = "Report";
      const fontPath = getFontPath();
      const doc = new PDFDocument({
        // Without this PDFKit opens its own Helvetica file, which the live site does not carry.
        font: fontPath,
        size: "A4",
        margin: 40,
        layout: "portrait",
        info: {
          Title: `SendToAmram Report - ${monthKey}`,
          Author: "SendToAmram",
        },
      });

      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      doc.registerFont(fontName, fontPath);

      const pageWidth = doc.page.width - 80; // margins

      // Header with gradient-style background
      doc.rect(0, 0, doc.page.width, 100).fill("#ee5a24");
      doc.fontSize(24).font(fontName).fillColor("#ffffff");
      doc.text("SendToAmram", 40, 30, { align: "center" });
      doc.fontSize(12).fillColor("#ffffff");
      doc.text(hebrewWordOrder(`${monthKey} | ${businessName}`), 40, 62, { align: "center" });

      // Reset position
      doc.fillColor("#333333");
      doc.y = 120;

      // Summary section
      const totals = totalsByCurrency(documents)
        .map(({ currency, cents }) => `${currency} ${formatAmount(cents)}`)
        .join(" + ");
      const pendingCount = documents.filter((d) => (d.status ?? "").toLowerCase() === "pending").length;
      const sentCount = documents.filter((d) => (d.status ?? "").toLowerCase() === "sent").length;

      doc.fontSize(14).font(fontName).fillColor("#333333");
      doc.text(`Summary`, 40, doc.y, { align: "left" });
      doc.moveDown(0.5);

      doc.fontSize(10).fillColor("#555555");
      doc.text(hebrewWordOrder(`Business: ${businessName}`), 40);
      doc.text(hebrewWordOrder(`Accountant: ${accountantName}`));
      doc.text(`Month: ${monthKey}`);
      doc.text(`Total Documents: ${documents.length}`);
      doc.text(`Total Amount: ${totals}`);
      doc.text(`Sent: ${sentCount} | Pending: ${pendingCount}`);
      doc.moveDown(1);

      // Table header
      const tableTop = doc.y;
      const colWidths = [40, 150, 80, 80, 90, 70];
      const colStarts = [40];
      for (let i = 1; i < colWidths.length; i++) {
        colStarts.push(colStarts[i - 1] + colWidths[i - 1]);
      }
      const headers = ["#", "Vendor", "Amount", "Date", "Category", "Status"];

      // Header row background
      doc.rect(40, tableTop - 4, pageWidth, 20).fill("#f0f0f0");
      doc.fillColor("#333333").fontSize(9).font(fontName);

      headers.forEach((header, i) => {
        doc.text(header, colStarts[i] + 4, tableTop, {
          width: colWidths[i] - 8,
          align: "left",
        });
      });

      doc.y = tableTop + 20;

      // Table rows
      documents.forEach((row, index) => {
        // Check for page break
        if (doc.y > doc.page.height - 80) {
          doc.addPage();
          doc.y = 40;
        }

        const rowY = doc.y;
        const vendor = row.vendor ?? row.vendorName ?? "Unknown";
        const category = row.category ?? "-";
        const status = STATUS_LABELS[(row.status ?? "").toLowerCase()] ?? row.status ?? "-";

        // Alternate row background
        if (index % 2 === 0) {
          doc.rect(40, rowY - 2, pageWidth, 18).fill("#fafafa");
        }

        doc.fillColor("#333333").fontSize(8).font(fontName);
        doc.text(String(index + 1), colStarts[0] + 4, rowY, { width: colWidths[0] - 8 });
        doc.text(hebrewWordOrder(vendor.substring(0, 30)), colStarts[1] + 4, rowY, { width: colWidths[1] - 8 });
        doc.text(`${currencyOf(row)} ${formatAmount(row.amountCents)}`, colStarts[2] + 4, rowY, { width: colWidths[2] - 8 });
        doc.text(formatDate(row.issuedAt), colStarts[3] + 4, rowY, { width: colWidths[3] - 8 });
        doc.text(hebrewWordOrder(category.substring(0, 15)), colStarts[4] + 4, rowY, { width: colWidths[4] - 8 });
        doc.text(status, colStarts[5] + 4, rowY, { width: colWidths[5] - 8 });

        doc.y = rowY + 18;
      });

      // Footer
      doc.y = doc.page.height - 60; // above the margin, or it spills onto an empty page
      doc.fontSize(8).fillColor("#999999").font(fontName);
      doc.text(
        `Generated by SendToAmram on ${new Date().toISOString().slice(0, 10)}`,
        40,
        doc.y,
        { align: "center" },
      );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
