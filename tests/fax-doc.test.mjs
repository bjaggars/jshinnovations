// node tests/fax-doc.test.mjs [outdir]  — builds sample faxes with the same code the page runs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const PDFLib = require(path.join(root, "fax/vendor/pdf-lib.min.js"));
const fontkit = require(path.join(root, "fax/vendor/fontkit.umd.min.js"));
require(path.join(root, "fax/faxdoc.js"));
const font = (f) => fs.readFileSync(path.join(root, "fax/fonts", f));
const fonts = { serif: font("instrument-serif-latin-400-normal.woff"), sans: font("instrument-sans-latin-400-normal.woff"), bold: font("instrument-sans-latin-600-normal.woff") };
const out = process.argv[2] || "/tmp/faxdoc"; fs.mkdirSync(out, { recursive: true });

// a sample source PDF: portrait page, a page rotated 90, a landscape page, a page rotated 270, and a rotated-180 page
async function sample() {
  const d = await PDFLib.PDFDocument.create(); const f = await d.embedFont(PDFLib.StandardFonts.Helvetica);
  const mk = (size, rot, label) => { const p = d.addPage(size); p.setRotation(PDFLib.degrees(rot));
    p.drawRectangle({ x: 6, y: 6, width: size[0] - 12, height: size[1] - 12, borderWidth: 2, borderColor: PDFLib.rgb(0, 0, 0) });
    p.drawText(label, { x: 40, y: size[1] - 80, size: 28, font: f }); p.drawText("TOP-LEFT CORNER OF THE UNROTATED PAGE", { x: 14, y: size[1] - 24, size: 9, font: f }); };
  mk([612, 792], 0, "Portrait letter"); mk([612, 792], 90, "Letter, Rotate=90"); mk([792, 612], 0, "Landscape"); mk([612, 792], 270, "Letter, Rotate=270"); mk([612, 792], 180, "Letter, Rotate=180"); mk([300, 200], 0, "Small");
  return d.save();
}
const base = { PDFLib, fontkit, fonts, date: new Date("2026-12-11T09:52:00-05:00"),
  from: { name: "Brice Jaggars", org: "Jaggars Software Holdings LLC", fax: "+13525550142" }, to: { name: "General RV Center, Service Dept.", fax: "+18135550199" } };
const pdf = await sample();

const a = await FaxDoc.build({ ...base, cover: true, branded: true, subject: "Warranty claim 45K: authorization form", items: [{ kind: "pdf", bytes: pdf, name: "s.pdf" }],
  message: "Bonnie, attached is the signed authorization for the slide-out repair we discussed.\n\nPlease confirm receipt and let me know the earliest drop-off date. Thank you. “Smart quotes” and an emoji \u{1F600} should not break the page." });
assert.equal(a.pages, 7); assert.equal(a.warnings.length, 0);
fs.writeFileSync(path.join(out, "branded.pdf"), a.bytes);

const b = await FaxDoc.build({ ...base, cover: true, branded: false, subject: "", message: "", items: [{ kind: "pdf", bytes: pdf }] });
fs.writeFileSync(path.join(out, "personal.pdf"), b.bytes);

const long = await FaxDoc.build({ ...base, cover: true, branded: true, subject: "S".repeat(300), message: ("A fairly long sentence that keeps going so the cover sheet has to wrap it. ").repeat(60), items: [{ kind: "pdf", bytes: pdf }] });
assert.ok(long.warnings.some((w) => /cut short/.test(w)));
fs.writeFileSync(path.join(out, "long.pdf"), long.bytes);

const none = await FaxDoc.build({ ...base, cover: false, branded: false, items: [{ kind: "pdf", bytes: pdf }] });
assert.equal(none.pages, 6);
if (fs.existsSync("/tmp/faxdoc/photo.jpg")) {
  const ph = await FaxDoc.build({ ...base, cover: false, branded: true, items: [{ kind: "image", type: "jpg", bytes: fs.readFileSync("/tmp/faxdoc/photo.jpg") }] });
  fs.writeFileSync(path.join(out, "photo.pdf"), ph.bytes); assert.equal(ph.pages, 1);
}
const bad = await FaxDoc.build({ ...base, cover: true, branded: true, items: [{ kind: "pdf", bytes: new Uint8Array([1, 2, 3]), name: "junk.pdf" }] });
assert.equal(bad.pages, 1); assert.ok(/junk\.pdf/.test(bad.warnings[0]));
await assert.rejects(FaxDoc.build({ ...base, cover: false, branded: true, items: [] }));
for (const r of [a, b, long, none]) { const d = await PDFLib.PDFDocument.load(r.bytes); for (const p of d.getPages()) assert.deepEqual([p.getWidth(), p.getHeight()], [612, 792]); }
console.log("fax-doc: all checks passed ->", out);
