import { zipSync, strToU8 } from "fflate";
import { Buffer } from "node:buffer";
import type { Format } from "./goals/commands.ts";

export function table(text: string) {
  return text
    .split("\n")
    .filter((line) => line.trim() && !/^[| :-]+$/u.test(line))
    .map((line) =>
      line
        .trim()
        .replace(/^\||\|$/gu, "")
        .split("|")
        .map((s) => s.trim()),
    );
}
function csv(cell: string) {
  const safe = /^\s*[=+@-]|^[\t\r\n]/u.test(cell.normalize("NFKC"))
    ? "'" + cell
    : cell;
  return '"' + safe.replaceAll('"', '""') + '"';
}
function xml(value: string) {
  return value
    .replaceAll(/\p{Cc}/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
function workbook(rows: string[][]) {
  const office =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = (kind: string, path: string) =>
    strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' +
        office +
        "/" +
        kind +
        '" Target="' +
        path +
        '"/></Relationships>',
    );
  const data = rows
    .map(
      (row) =>
        "<row>" +
        row
          .map(
            (v) =>
              '<c t="inlineStr"><is><t xml:space="preserve">' +
              xml(v) +
              "</t></is></c>",
          )
          .join("") +
        "</row>",
    )
    .join("");
  return zipSync(
    {
      "[Content_Types].xml": strToU8(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      ),
      "_rels/.rels": rel("officeDocument", "xl/workbook.xml"),
      "xl/workbook.xml": strToU8(
        '<workbook xmlns="' +
          main +
          '" xmlns:r="' +
          office +
          '"><sheets><sheet name="Lava" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": rel("worksheet", "worksheets/sheet1.xml"),
      "xl/worksheets/sheet1.xml": strToU8(
        '<worksheet xmlns="' +
          main +
          '"><cols><col min="1" max="16" width="34" customWidth="1"/></cols><sheetData>' +
          data +
          "</sheetData></worksheet>",
      ),
    },
    { level: 1 },
  );
}
function literal(value: string) {
  return value
    .normalize("NFC")
    .replaceAll(/[’‘]/gu, "'")
    .replaceAll(/[–—]/gu, "-")
    .replaceAll(/[^\x20-\xff€]/gu, "?")
    .replaceAll("€", "\x80")
    .replaceAll(/[()\\]/gu, "\\$&");
}
function pdf(title: string, rows: string[][]) {
  const lines = rows.flatMap(
    (row) =>
      row
        .join("  /  ")
        .replaceAll(/\s+/gu, " ")
        .match(/.{1,84}(?:\s|$)|.{1,84}/gu) ?? [],
  );
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  const pages = [];
  for (let i = 0; i < lines.length; i += 45) {
    const id = objects.length + 1;
    pages.push(id + " 0 R");
    const body = lines
      .slice(i, i + 45)
      .map((s) => "(" + literal(s) + ") Tj T*")
      .join("\n");
    const stream =
      "BT /F1 17 Tf 45 790 Td 0.8 0.2 0.08 rg (Lava   /   " +
      pages.length +
      ") Tj 0 -29 Td 0.1 0.1 0.15 rg /F1 12 Tf (" +
      literal(title.slice(0, 70)) +
      ") Tj 0 -30 Td /F1 10 Tf 15 TL\n" +
      body +
      "\nET\n";
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents " +
        (id + 1) +
        " 0 R >>",
      "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream",
    );
  }
  objects[1] =
    "<< /Type /Pages /Count " +
    pages.length +
    " /Kids [" +
    pages.join(" ") +
    "] >>";
  let data = "%PDF-1.4\n";
  let refs = "0000000000 65535 f \n";
  for (const [i, obj] of objects.entries()) {
    refs += String(data.length).padStart(10, "0") + " 00000 n \n";
    data += i + 1 + " 0 obj\n" + obj + "\nendobj\n";
  }
  const size = objects.length + 1;
  return Buffer.from(
    data +
      "xref\n0 " +
      size +
      "\n" +
      refs +
      "trailer\n<< /Size " +
      size +
      " /Root 1 0 R >>\nstartxref\n" +
      data.length +
      "\n%%EOF\n",
    "latin1",
  );
}
export function documentFile(format: Format, title: string, rows: string[][]) {
  const mime = {
    pdf: "application/pdf",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    csv: "text/csv",
  }[format];
  if (!rows.length || JSON.stringify(rows).length > 100000) {
    throw new Error("Invalid report size");
  }
  const bytes =
    format === "pdf"
      ? pdf(title, rows)
      : format === "xlsx"
        ? workbook(rows)
        : strToU8(
            "\uFEFF" + rows.map((row) => row.map(csv).join(",")).join("\r\n"),
          );
  return { data: new Uint8Array(bytes), name: "lava." + format, mime };
}
