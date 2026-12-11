/* JSH Fax — builds the exact PDF that goes down the wire.
   Every page is US Letter with a sender line across the top (name, fax number, date, page n of N: US fax rules
   require it), an optional cover sheet (JSH-branded or plain), and the documents scaled to fit underneath.
   Pure black on white throughout: fax is 1-bit, greys turn to speckle.
   Runs in the browser (window.FaxDoc) and in node (tests/fax-doc.test.mjs). */
(function (root) {
  "use strict";
  const W = 612, H = 792, M = 54, BAND = 30; // Letter, cover margin, sender-line band

  const NOTICE = "This fax is intended only for the person named above and may contain confidential information. " +
    "If you received it in error, please notify the sender at the fax number above and destroy all copies.";

  function pretty(n) {
    const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(n || ""));
    return m ? "(" + m[1] + ") " + m[2] + "-" + m[3] : String(n || "");
  }

  async function build(o) {
    const { PDFDocument, rgb, degrees } = o.PDFLib;
    const black = rgb(0, 0, 0);
    const warnings = [];
    const doc = await PDFDocument.create();
    doc.registerFontkit(o.fontkit);
    const serif = await doc.embedFont(o.fonts.serif, { subset: true });
    const sans = await doc.embedFont(o.fonts.sans, { subset: true });
    const bold = await doc.embedFont(o.fonts.bold, { subset: true });
    doc.setTitle("Fax"); doc.setProducer("JSH Fax"); doc.setCreator("JSH Fax");

    // Only draw characters the brand fonts actually contain (they are Latin subsets).
    const sets = new Map();
    const clean = (font, s) => {
      if (!sets.has(font)) sets.set(font, new Set(font.getCharacterSet()));
      const set = sets.get(font);
      let out = "";
      for (const ch of String(s == null ? "" : s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, "...")) {
        const cp = ch.codePointAt(0);
        out += cp === 10 ? "\n" : cp === 9 ? " " : set.has(cp) ? ch : cp < 32 ? "" : "?";
      }
      return out;
    };
    const width = (font, s, size) => font.widthOfTextAtSize(s, size);
    const text = (page, s, x, y, size, font) => { s = clean(font, s).replace(/\n/g, " "); if (s) page.drawText(s, { x, y, size, font, color: black }); };
    const tracked = (page, s, x, y, size, font, gap) => {
      for (const ch of clean(font, s).replace(/\n/g, " ")) { page.drawText(ch, { x, y, size, font, color: black }); x += width(font, ch, size) + gap; }
      return x;
    };
    const fit = (font, s, size, max) => { // shorten with "..." to fit one line
      s = clean(font, s).replace(/\n/g, " ");
      if (width(font, s, size) <= max) return s;
      while (s.length > 1 && width(font, s + "...", size) > max) s = s.slice(0, -1);
      return s.trimEnd() + "...";
    };
    const wrap = (font, s, size, max) => {
      const lines = [];
      for (const para of clean(font, s).split("\n")) {
        let line = "";
        for (let word of para.split(/\s+/).filter(Boolean)) {
          while (width(font, word, size) > max) { // a single over-long token
            let cut = word.length; while (cut > 1 && width(font, word.slice(0, cut), size) > max) cut--;
            if (line) { lines.push(line); line = ""; }
            lines.push(word.slice(0, cut)); word = word.slice(cut);
          }
          const next = line ? line + " " + word : word;
          if (width(font, next, size) <= max) line = next; else { lines.push(line); line = word; }
        }
        lines.push(line);
      }
      while (lines.length && !lines[lines.length - 1]) lines.pop();
      return lines;
    };

    // ---- gather the document pages ----
    const sheets = []; // { draw(page) }
    for (const it of o.items || []) {
      if (it.kind === "pdf") {
        let src;
        try { src = await PDFDocument.load(it.bytes); }
        catch (e) { warnings.push((it.name || "A PDF") + (/encrypt/i.test(String(e && e.message)) ? " is password-protected. Remove the password and add it again." : " couldn't be read as a PDF.")); continue; }
        const pages = src.getPages();
        const embedded = await doc.embedPages(pages);
        embedded.forEach((ep, i) => {
          const a = ((pages[i].getRotation().angle % 360) + 360) % 360;
          sheets.push({ draw: (page) => place(page, ep, ep.width, ep.height, a, false, (pg, opt) => pg.drawPage(ep, opt)) });
        });
      } else if (it.kind === "image") {
        let img;
        try { img = it.type === "png" ? await doc.embedPng(it.bytes) : await doc.embedJpg(it.bytes); }
        catch (e) { warnings.push((it.name || "A photo") + " couldn't be read."); continue; }
        sheets.push({ draw: (page) => place(page, img, img.width, img.height, 0, true, (pg, opt) => pg.drawImage(img, { x: opt.x, y: opt.y, width: img.width * opt.xScale, height: img.height * opt.yScale })) });
      }
    }
    // Fit a source page (w x h, shown rotated clockwise by `a`) into the area under the sender line.
    function place(page, _src, w, h, a, isImage, drawFn) {
      const pad = isImage ? 24 : 0;
      const boxW = W - 2 * pad, boxH = H - BAND - pad;
      const vw = a % 180 ? h : w, vh = a % 180 ? w : h;
      let s = Math.min(boxW / vw, boxH / vh);
      if (!isImage) s = Math.min(s, 1);
      const x0 = (W - vw * s) / 2, y0 = H - BAND - vh * s; // top-aligned under the band
      const opt = { xScale: s, yScale: s };
      if (a === 90) { opt.x = x0; opt.y = y0 + w * s; opt.rotate = degrees(-90); }
      else if (a === 180) { opt.x = x0 + w * s; opt.y = y0 + h * s; opt.rotate = degrees(180); }
      else if (a === 270) { opt.x = x0 + h * s; opt.y = y0; opt.rotate = degrees(90); }
      else { opt.x = x0; opt.y = y0; }
      drawFn(page, opt);
    }

    const total = sheets.length + (o.cover ? 1 : 0);
    const date = o.date || new Date();
    const dateLong = date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
    const stamp = date.toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const fromLine = o.branded ? o.from.org : o.from.name;
    const fromFax = pretty(o.from.fax);

    const senderLine = (page, n) => {
      const y = H - 19, size = 7.5;
      const right = "PAGE " + n + " OF " + total;
      const rw = width(bold, right, size);
      text(page, right, W - 28 - rw, y, size, bold);
      const left = "FROM  " + fromLine + "     FAX  " + fromFax + "     " + stamp;
      text(page, fit(sans, left, size, W - 56 - rw - 16), 28, y, size, sans);
      page.drawLine({ start: { x: 28, y: H - 25 }, end: { x: W - 28, y: H - 25 }, thickness: 0.5, color: black });
    };

    // ---- cover sheet ----
    if (o.cover) {
      const page = doc.addPage([W, H]);
      let y = H - 78;
      if (o.branded) {
        // JSH mark: five squares in a quincunx (1-bit rendition of the site mark)
        const u = 1.05, mx = M, my = y - 42;
        for (const [sx, sy] of [[0, 0], [28, 0], [14, 14], [0, 28], [28, 28]]) {
          page.drawRectangle({ x: mx + sx * u, y: my + (28 - sy) * u, width: 12 * u, height: 12 * u, color: black });
        }
        tracked(page, "JSH INNOVATIONS", mx + 58, y - 15, 11, bold, 1.6);
        text(page, o.from.org, mx + 58, y - 31, 10, sans);
        y -= 70;
      }
      text(page, "Fax", M, y - 62, 72, serif);
      y -= 86;
      page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.25, color: black });

      const colW = (W - 2 * M - 24) / 2, c2 = M + colW + 24;
      const field = (label, value, x, yy, maxW, sub) => {
        tracked(page, label, x, yy, 7.5, bold, 1.1);
        text(page, fit(sans, value, 13, maxW), x, yy - 19, 13, sans);
        if (sub) text(page, fit(sans, sub, 9.5, maxW), x, yy - 33, 9.5, sans);
      };
      y -= 26;
      field("TO", o.to.name || pretty(o.to.fax), M, y, colW);
      field("FROM", o.from.name, c2, y, colW, o.branded ? o.from.org : "");
      y -= 62;
      field("FAX", pretty(o.to.fax), M, y, colW);
      field("REPLY FAX", fromFax, c2, y, colW);
      y -= 50;
      field("DATE", dateLong, M, y, colW);
      field("PAGES", total + (total === 1 ? " (this page only)" : " including this cover"), c2, y, colW);
      y -= 50;
      if (o.subject && String(o.subject).trim()) { field("RE", o.subject, M, y, W - 2 * M); y -= 40; }
      else y += 10;
      page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.75, color: black });

      const noticeLines = wrap(sans, NOTICE, 8, W - 2 * M);
      const noticeTop = M + noticeLines.length * 11;
      if (o.message && String(o.message).trim()) {
        y -= 24;
        tracked(page, "MESSAGE", M, y, 7.5, bold, 1.1);
        y -= 22;
        let lines = wrap(sans, o.message, 11.5, W - 2 * M);
        const room = Math.floor((y - noticeTop - 24) / 17) + 1;
        if (lines.length > room) { const spill = lines[room]; lines = lines.slice(0, room); lines[room - 1] = fit(sans, lines[room - 1] + " " + spill + " " + spill, 11.5, W - 2 * M); warnings.push("The message was too long for the cover sheet and was cut short."); }
        for (const ln of lines) { text(page, ln, M, y, 11.5, sans); y -= 17; }
      }
      page.drawLine({ start: { x: M, y: noticeTop + 6 }, end: { x: W - M, y: noticeTop + 6 }, thickness: 0.5, color: black });
      let ny = noticeTop - 8;
      for (const ln of noticeLines) { text(page, ln, M, ny, 8, sans); ny -= 11; }
      senderLine(page, 1);
    }

    // ---- document pages ----
    sheets.forEach((sh, i) => {
      const page = doc.addPage([W, H]);
      sh.draw(page);
      senderLine(page, i + 1 + (o.cover ? 1 : 0));
    });

    if (!total) throw new Error(warnings[0] || "Nothing to send yet.");
    return { bytes: await doc.save(), pages: total, warnings };
  }

  root.FaxDoc = { build, pretty };
})(typeof window !== "undefined" ? window : globalThis);
