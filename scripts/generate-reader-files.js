// Generates a downloadable PDF and EPUB for every poem, lyric, story, and
// box post, sitting right alongside that post's own page in _site. Runs
// automatically after every build (wired up in .eleventy.js via the
// "eleventy.after" event) — nothing to remember when adding a new post.
//
// Deliberately uses pure-JS libraries (pdfkit, epub-gen-memory) instead of
// a headless browser, so this works the same locally and in GitHub Actions
// without needing to download/install a browser binary.

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const matter = require("gray-matter");
const MarkdownIt = require("markdown-it");
const PDFDocument = require("pdfkit");
const genEpub = require("epub-gen-memory").default;

// html:true so the raw HTML posts already use inline — a lyric-block/
// poem-block/verse-quote <div>, <p>/<em>/<strong>/<a href="…"> for
// attributions and "listen on…" links — passes straight through to the
// EPUB instead of showing up as literal, escaped tags, exactly like on
// the website (Eleventy's own markdown-it is html:true too).
const md = new MarkdownIt({ html: true, breaks: false });
// markdown-it blocks file:// links/images by default as an untrusted-input
// safeguard. We generate this content ourselves from our own local photos,
// so it's safe to allow here — without this, embedded images silently
// fail to render at all (the markdown is left as literal text instead).
md.validateLink = () => true;
const IMAGES_DIR = path.resolve("src/images");

const SECTIONS = [
  { dir: "src/poems", url: "/poems/" },
  { dir: "src/lyrics", url: "/lyrics/" },
  { dir: "src/stories", url: "/stories/" },
  { dir: "src/boxes", url: "/boxes/" },
];

function readableDate(dateValue) {
  return new Date(dateValue).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

// Turns a plain filename ("hecate1.jpeg") or a site-relative path
// ("/images/hecate1.jpeg") into a file:// URL pointing straight at the
// source image on disk, so epub-gen-memory can embed it without needing
// network access or the site to be built/deployed anywhere first.
function imageFileUrl(filenameOrPath) {
  const filename = filenameOrPath.replace(/^\/images\//, "");
  return pathToFileURL(path.join(IMAGES_DIR, filename)).href;
}

// Strips image markdown, turns markdown links into "text (address)", and
// unwraps the handful of raw HTML tags posts use inline (<p>, <em>,
// <strong>, <a href="…">, e.g. for attributions or "listen on…" links).
// Used for the PDF, which stays plain text — laying out photos and rich
// text well on a generated PDF page is a fair bit more work than an EPUB,
// which is just a package of HTML.
function toPlainMarkdown(content) {
  return content
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    // A PDF can't be clicked through like the site, so a link keeps its
    // visible text and gains its web address in parentheses (matching the
    // raw <a href> handling below). If the text already is the address,
    // it's shown once.
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (m, text, url) => (text.trim() === url ? url : `${text} (${url})`))
    .replace(/<a\s+href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, "$2 ($1)")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/^>[ \t]?/gm, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|em|strong|i|b)(\s+[^>]*)?>/gi, "")
    .trim();
}

// Author-facing documentation notes (e.g. explaining the verse-quote
// convention in example-story.md) are invisible HTML comments on the
// website, but this script's markdown-it instance below is deliberately
// configured with html:false, so left alone a comment shows up as literal
// text in the PDF/EPUB. Drop them before anything else.
function stripComments(content) {
  return content.replace(/<!--[\s\S]*?-->/g, "");
}

// Posts link to other pages on the site with Eleventy's url filter —
// [text]({{ "/stories/x/" | url }}) — which only exists while the site
// itself is building. In a downloaded PDF/EPUB there's no template step, so
// swap it for the page's full public address (the EPUB link then works).
const SITE_URL = "https://dedalus666.github.io/lab-letters";
function resolveSiteLinks(content) {
  return content.replace(/\{\{\s*["']([^"']+)["']\s*\|\s*url\s*\}\}/g, (match, sitePath) => SITE_URL + sitePath);
}

// Matches the site's raw-HTML verse wrappers: <div class="lyric-block">,
// poem-block, and verse-quote. These (and the <br> stanza-break markers
// inside them) rely on the site's own CSS + Eleventy's HTML-aware markdown
// renderer to display correctly — pdfkit's plain-text PDF has no CSS to
// lean on, so left alone they'd show up as literal, unrendered HTML
// ("snippets of code") there. Only needed for the PDF path below; the
// EPUB (further down) carries the real CSS over instead.
const VERSE_BLOCK_RE = /<div class="(?:lyric-block|poem-block|verse-quote)">([\s\S]*?)<\/div>/g;

// Splits a verse block's inner text into lines, noting where a trailing
// "<br>" marks a stanza break (the site's convention for a blank-line gap).
function parseVerseLines(inner) {
  return inner
    .replace(/^\n+|\n+$/g, "")
    .split("\n")
    .map((line) => ({
      text: line.replace(/<br\s*\/?>\s*$/i, ""),
      stanzaBreak: /<br\s*\/?>\s*$/i.test(line),
    }));
}

// Turns a verse block into plain, blank-line-separated stanzas — exactly
// the shape toPlainMarkdown/generatePdf already know how to lay out.
function verseBlockToPlainText(inner) {
  const stanzas = [];
  let current = [];
  parseVerseLines(inner).forEach(({ text, stanzaBreak }) => {
    current.push(text);
    if (stanzaBreak) {
      stanzas.push(current.join("\n"));
      current = [];
    }
  });
  if (current.length) stanzas.push(current.join("\n"));
  return stanzas.join("\n\n");
}

// Posts that set `bodyClass: pick-bullets` get a guitar-pick bullet in front
// of each tip on the website (CSS mask, see style.css). Neither a CSS mask
// nor pdfkit text can do that, so the PDF draws the pick as a vector shape
// and the EPUB embeds it as a small PNG (scripts/assets/pick.png). Same
// rule as the CSS: skip a paragraph that is entirely italic (the subtitle
// lines).
const PICK_PATH =
  "M12 22c-.7 0-1.3-.4-1.8-1.1C7 16.8 3.5 12.4 3.5 8.5 3.5 4.9 6.5 3 12 3s8.5 1.9 8.5 5.5c0 3.9-3.5 8.3-6.7 12.4-.5.7-1.1 1.1-1.8 1.1z";
const PICK_COLOR = "#a8542e";
const PICK_PNG = path.resolve("scripts/assets/pick.png");

function hasPickBullets(bodyClass) {
  return typeof bodyClass === "string" && bodyClass.split(/\s+/).includes("pick-bullets");
}

// A paragraph written as one italic span: *text* (markdown) or <em>…</em> (HTML).
function isWhollyItalic(text) {
  return /^\*[^*]+\*$/.test(text.trim());
}

// Renders a post body to plain text for the PDF, handling verse blocks
// (see above) separately from the surrounding ordinary markdown — pdfkit
// is plain text, so there's no CSS to lean on the way the EPUB (below)
// and the website itself both do.
function renderPlainText(content) {
  return content
    .split(VERSE_BLOCK_RE)
    .map((segment, i) => (i % 2 === 1 ? verseBlockToPlainText(segment) : toPlainMarkdown(segment)))
    .join("\n\n");
}

// The site's own CSS (see style.css) gives .lyric-block/.poem-block/
// .verse-quote, and every <p> inside a kind:lyric/kind:poem post body,
// `white-space: pre-wrap` — Eleventy's markdown-it already keeps a soft
// line break as a literal newline character in its HTML output, so that
// CSS alone is what turns it back into a visible line break. Reproducing
// that here (wrap in the same post-body-<kind> class the site uses, feed
// the matching CSS to epub-gen-memory below) means the EPUB needs no
// special-cased HTML reconstruction: raw HTML the post already contains
// (a lyric-block/poem-block/verse-quote div, or <p>/<em>/<a> tags for an
// attribution line) just passes through, exactly like on the website.
function renderBodyHtml(content, kind, bodyClass) {
  let inner = md.render(embedInlineImages(content));
  if (hasPickBullets(bodyClass)) {
    const pick = `<img class="pick" src="${pathToFileURL(PICK_PNG).href}" alt="•" />`;
    inner = inner.replace(/<p>([\s\S]*?)<\/p>/g, (match, body) => {
      const wholeEm = /^<em>[\s\S]*<\/em>$/.test(body.trim());
      if (wholeEm) return match;
      return `<p>${pick}${body}</p>`;
    });
  }
  const extra = hasPickBullets(bodyClass) ? " pick-bullets" : "";
  return `<div class="post-body post-body-${kind}${extra}">${inner}</div>`;
}

// Rewrites any inline `/images/...` references in the post's own Markdown
// body to file:// URLs, so a single-photo post's `![caption](/images/x.jpg)`
// embeds correctly in the EPUB.
function embedInlineImages(content) {
  return content.replace(/(!\[[^\]]*\]\()\/images\/([^)]+)(\))/g, (match, open, filename, close) => {
    return open + imageFileUrl(filename) + close;
  });
}

// Writes text to the PDF, turning any web address in it into a clickable
// (underlined) link. Each line is handled on its own (a newline inside
// "continued" text confuses pdfkit's layout), and within a line the text is
// split around the address and "continued" so the line still flows as one
// block. The link annotation keeps working if a long address wraps.
function writeTextWithLinks(doc, text, options, pos) {
  const isUrl = (part) => /^https?:\/\//.test(part);
  text.split("\n").forEach((line, lineIndex) => {
    const at = pos ? { x: pos.x, y: lineIndex === 0 ? pos.y : doc.y } : null;
    const parts = line.split(/(https?:\/\/[^\s)]+)/).filter((part) => part !== "");
    if (!parts.some(isUrl)) {
      if (at) doc.text(line, at.x, at.y, options);
      else doc.text(line, options);
      return;
    }
    parts.forEach((part, i) => {
      const opts = { ...options, continued: i < parts.length - 1 };
      // continued text inherits the previous segment's options, so the
      // underline/link must be switched off explicitly for plain text.
      if (isUrl(part)) Object.assign(opts, { link: part, underline: true });
      else Object.assign(opts, { link: null, underline: false });
      if (i === 0 && at) doc.text(part, at.x, at.y, opts);
      else doc.text(part, opts);
    });
  });
}

async function generatePdf(outputPath, { title, kind, date, bodyClass, gallery }, plainMarkdown) {
  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 64, size: "LETTER" });
    const stream = fs.createWriteStream(outputPath);
    doc.pipe(stream);

    doc.font("Times-Bold").fontSize(24).text(title);
    doc.moveDown(0.25);
    doc
      .font("Times-Roman")
      .fontSize(11)
      .fillColor("#666666")
      .text([kind, readableDate(date)].filter(Boolean).join("  ·  "));
    doc.moveDown(1.25);

    // Box posts are mostly about the object, so the PDF carries the main
    // photo — the first image in the post's gallery, the same one that
    // leads the site's photo gallery and card. Scaled to fit the text
    // width and a modest height, so it never pushes the text off the page.
    // (Other kinds stay plain text; the EPUB already embeds every photo.)
    if (kind === "box" && gallery && gallery.length) {
      const photo = path.join(IMAGES_DIR, gallery[0].replace(/^\/images\//, ""));
      if (fs.existsSync(photo)) {
        const maxWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
        doc.image(photo, doc.page.margins.left, doc.y, { fit: [maxWidth, 330], align: "center" });
        // image() leaves the cursor at the top of the picture; step below it.
        const imgH = doc.openImage(photo);
        const scale = Math.min(maxWidth / imgH.width, 330 / imgH.height, 1e9);
        doc.y += imgH.height * scale + 16;
        doc.x = doc.page.margins.left;
      }
    }
    doc.fillColor("#000000").font("Times-Roman").fontSize(13);

    const bullets = hasPickBullets(bodyClass);
    const paragraphs = plainMarkdown
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const indent = 20;

    paragraphs.forEach((paragraph, i) => {
      // A line of just --- (or ***) is a divider on the website and a real
      // page break in the PDF (e.g. a letter followed by a later update).
      if (/^(-{3,}|\*{3,})$/.test(paragraph)) {
        doc.addPage();
        doc.fillColor("#000000").font("Times-Roman").fontSize(13);
        return;
      }
      if (i > 0) doc.moveDown(0.75);
      // A paragraph that is one italic span (*text*) is set in italics,
      // with the asterisks dropped.
      const italic = isWhollyItalic(paragraph);
      // A fully italic paragraph is set in italics (asterisks dropped). Inline
      // *emphasis* inside other paragraphs can't be styled in this plain-text
      // PDF, so its asterisks are dropped rather than printed.
      const text = italic
        ? paragraph.trim().slice(1, -1)
        : paragraph.replace(/(?<![\w*])\*(?=\S)([^*\n]*\S)\*(?![\w*])/g, "$1");
      doc.font(italic ? "Times-Italic" : "Times-Roman");

      const withPick = bullets && !italic;
      if (!withPick) {
        writeTextWithLinks(doc, text, { align: "left", lineGap: 4 });
        return;
      }

      const width = contentWidth - indent;
      const height = doc.heightOfString(text, { width, lineGap: 4 });
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage();
      const x = doc.page.margins.left;
      const y = doc.y;
      doc
        .save()
        .translate(x, y + 1)
        .scale(0.5)
        .rotate(-12, { origin: [12, 12] })
        .path(PICK_PATH)
        .fill(PICK_COLOR)
        .restore();
      doc.fillColor("#000000");
      writeTextWithLinks(doc, text, { align: "left", lineGap: 4, width }, { x: x + indent, y });
      doc.x = x;
    });

    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

// epub-gen-memory's own default CSS (see template.css in that package) —
// carried forward below since setting `css` replaces it rather than
// adding to it, plus the site's own pre-wrap rules (see style.css) that
// make lyric-block/poem-block/verse-quote — and a plain, unwrapped
// lyric/poem post's ordinary paragraphs — keep their source line breaks.
const EPUB_CSS = `
.epub-author { color: #555; }
.epub-link { margin-bottom: 30px; }
.epub-link a { color: #666; font-size: 90%; }
.toc-author { font-size: 90%; color: #555; }
.toc-link { color: #999; font-size: 85%; display: block; }
hr { border: 0; border-bottom: 1px solid #dedede; margin: 60px 10%; }

.lyric-block, .poem-block,
.post-body-lyric p, .post-body-poem p {
  white-space: pre-wrap;
}

.verse-quote {
  white-space: pre-wrap;
  font-style: italic;
}

blockquote {
  margin: 1.2em 0;
  padding-left: 1em;
  border-left: 3px solid #a8542e;
  font-style: italic;
}

.pick {
  width: 0.9em;
  height: 0.9em;
  margin-right: 0.5em;
  vertical-align: baseline;
}
`;

async function generateEpub(outputPath, { title, kind, date, gallery, bodyClass }, content) {
  const galleryHtml =
    gallery && gallery.length
      ? gallery.map((filename) => `<img src="${imageFileUrl(filename)}" alt="" />`).join("\n") + "\n"
      : "";
  const bodyHtml = renderBodyHtml(content, kind, bodyClass);

  const buffer = await genEpub(
    {
      title,
      author: "Dedalus",
      description: [kind, readableDate(date)].filter(Boolean).join(" · "),
      tocTitle: "Contents",
      css: EPUB_CSS,
      // Missing/unreachable images shouldn't ever fail the whole build —
      // better to ship the EPUB without one photo than not ship it at all.
      ignoreFailedDownloads: true,
    },
    [
      {
        title,
        content: galleryHtml + bodyHtml,
      },
    ]
  );
  fs.writeFileSync(outputPath, buffer);
}

module.exports = async function generateReaderFiles(outputDir) {
  let count = 0;

  for (const section of SECTIONS) {
    const dirPath = path.resolve(section.dir);
    if (!fs.existsSync(dirPath)) continue;

    const files = fs.readdirSync(dirPath).filter((f) => f.toLowerCase().endsWith(".md"));

    for (const file of files) {
      const raw = fs.readFileSync(path.join(dirPath, file), "utf8");
      const { data, content: rawContent } = matter(raw);
      if (!data.title || !data.date) continue;
      const content = resolveSiteLinks(stripComments(rawContent));

      const slug = path.basename(file, path.extname(file));
      const pageDir = path.join(outputDir, section.url, slug);
      if (!fs.existsSync(pageDir)) continue; // page wasn't built (e.g. draft), skip

      await generatePdf(path.join(pageDir, "story.pdf"), data, renderPlainText(content));
      await generateEpub(path.join(pageDir, "story.epub"), data, content);
      count += 1;
    }
  }

  return count;
};
