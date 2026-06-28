import type { Env } from "./types";
import { askCerebras } from "./subagent";
import { executeCode } from "./code-exec";

const PREFIX = "artifact:";
const MAX_ARTIFACT_CHARS = 240_000;
const MAX_ARTIFACT_BYTES = 8_000_000;
const DEFAULT_TTL_SECONDS = 60 * 60 * 24;
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "csv", "tsv", "json", "yaml", "yml", "xml", "html", "htm", "css", "svg",
  "js", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "c", "cpp", "h", "hpp",
  "sh", "bash", "zsh", "sql", "toml", "ini", "env", "log", "rtf", "tex",
]);

const NATIVE_OOXML_EXTENSIONS = new Set(["pptx", "docx", "xlsx"]);

const BINARY_EXTENSIONS = new Set([
  "pdf", "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp",
  "wav", "mp3", "ogg", "flac",
  "zip", "tar", "gz",
  "mp4", "webm", "mov", "avi",
  "ttf", "otf",
]);

export interface ArtifactRecord {
  id: string;
  filename: string;
  mime_type: string;
  content: string;
  encoding?: "text" | "base64";
  created_at: string;
}

export interface ArtifactResult {
  id: string;
  filename: string;
  mime_type: string;
  size_chars: number;
  download_url: string;
  expires_in_seconds: number;
  preview: string;
}

interface SlideSpec {
  title: string;
  bullets: string[];
  speaker_notes?: string;
}

function cleanFilename(filename: string): string {
  const cleaned = filename
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned || "artifact.txt";
}

function originFromRequest(requestUrl?: string): string {
  if (!requestUrl) return "";
  return new URL(requestUrl).origin;
}

function artifactUrl(origin: string, id: string): string {
  return origin ? `${origin}/artifact/${id}` : `/artifact/${id}`;
}

function ext(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot + 1).toLowerCase();
}

function inferMime(filename: string, fallback?: string): string {
  if (fallback) return fallback;
  switch (ext(filename)) {
    case "md": return "text/markdown; charset=utf-8";
    case "csv": return "text/csv; charset=utf-8";
    case "tsv": return "text/tab-separated-values; charset=utf-8";
    case "json": return "application/json; charset=utf-8";
    case "yaml": case "yml": return "application/yaml; charset=utf-8";
    case "xml": return "application/xml; charset=utf-8";
    case "html": case "htm": return "text/html; charset=utf-8";
    case "css": return "text/css; charset=utf-8";
    case "svg": return "image/svg+xml; charset=utf-8";
    case "js": case "jsx": return "text/javascript; charset=utf-8";
    case "ts": case "tsx": return "text/typescript; charset=utf-8";
    case "py": return "text/x-python; charset=utf-8";
    case "sh": case "bash": return "text/x-shellscript; charset=utf-8";
    case "sql": return "application/sql; charset=utf-8";
    case "pptx": return PPTX_MIME;
    case "docx": return DOCX_MIME;
    case "xlsx": return XLSX_MIME;
    case "pdf": return "application/pdf";
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "wav": return "audio/wav";
    case "mp3": return "audio/mpeg";
    case "ogg": return "audio/ogg";
    case "mp4": return "video/mp4";
    case "webm": return "video/webm";
    case "mov": return "video/quicktime";
    case "zip": return "application/zip";
    case "ttf": return "font/ttf";
    case "otf": return "font/otf";
    default: return "text/plain; charset=utf-8";
  }
}

export async function saveArtifact(
  env: Env,
  input: { filename: string; content: string; mimeType?: string; requestUrl?: string; ttlSeconds?: number },
): Promise<ArtifactResult> {
  const content = input.content;
  if (!content.trim()) throw new Error("Artifact content is empty.");
  if (content.length > MAX_ARTIFACT_CHARS) {
    throw new Error(`Artifact is too large (${content.length} chars; max ${MAX_ARTIFACT_CHARS}).`);
  }

  const id = crypto.randomUUID();
  const record: ArtifactRecord = {
    id,
    filename: cleanFilename(input.filename),
    mime_type: inferMime(input.filename, input.mimeType),
    content,
    encoding: "text",
    created_at: new Date().toISOString(),
  };
  const ttl = input.ttlSeconds || DEFAULT_TTL_SECONDS;
  await env.OAUTH_KV.put(`${PREFIX}${id}`, JSON.stringify(record), { expirationTtl: ttl });

  return {
    id,
    filename: record.filename,
    mime_type: record.mime_type,
    size_chars: content.length,
    download_url: artifactUrl(originFromRequest(input.requestUrl), id),
    expires_in_seconds: ttl,
    preview: content.slice(0, 1000),
  };
}

export async function saveBinaryArtifact(
  env: Env,
  input: {
    filename: string;
    bytes: Uint8Array;
    mimeType?: string;
    requestUrl?: string;
    ttlSeconds?: number;
    preview?: string;
  },
): Promise<ArtifactResult> {
  if (input.bytes.length === 0) throw new Error("Artifact content is empty.");
  if (input.bytes.length > MAX_ARTIFACT_BYTES) {
    throw new Error(`Artifact is too large (${input.bytes.length} bytes; max ${MAX_ARTIFACT_BYTES}).`);
  }
  const id = crypto.randomUUID();
  const record: ArtifactRecord = {
    id,
    filename: cleanFilename(input.filename),
    mime_type: inferMime(input.filename, input.mimeType),
    content: bytesToBase64(input.bytes),
    encoding: "base64",
    created_at: new Date().toISOString(),
  };
  const ttl = input.ttlSeconds || DEFAULT_TTL_SECONDS;
  await env.OAUTH_KV.put(`${PREFIX}${id}`, JSON.stringify(record), { expirationTtl: ttl });

  return {
    id,
    filename: record.filename,
    mime_type: record.mime_type,
    size_chars: input.bytes.length,
    download_url: artifactUrl(originFromRequest(input.requestUrl), id),
    expires_in_seconds: ttl,
    preview: input.preview || `${record.filename} (${input.bytes.length} bytes)`,
  };
}

export async function loadArtifact(env: Env, id: string): Promise<ArtifactRecord | null> {
  const raw = await env.OAUTH_KV.get(`${PREFIX}${id}`);
  if (!raw) return null;
  return JSON.parse(raw) as ArtifactRecord;
}

function stripMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/);
  return match ? match[1] : trimmed;
}

function extractJSON(text: string): any {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("No JSON object returned.");
  return JSON.parse(candidate.slice(start, end + 1));
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function asciiBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.slice(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ -1) >>> 0;
}

function writeU16(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff);
}

function writeU32(out: number[], value: number): void {
  out.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function makeZip(files: Array<{ path: string; data: string | Uint8Array }>): Uint8Array {
  const out: number[] = [];
  const central: number[] = [];
  for (const file of files) {
    const name = asciiBytes(file.path);
    const data = typeof file.data === "string" ? asciiBytes(file.data) : file.data;
    const crc = crc32(data);
    const offset = out.length;

    writeU32(out, 0x04034b50);
    writeU16(out, 20);
    writeU16(out, 0);
    writeU16(out, 0);
    writeU16(out, 0);
    writeU16(out, 0);
    writeU32(out, crc);
    writeU32(out, data.length);
    writeU32(out, data.length);
    writeU16(out, name.length);
    writeU16(out, 0);
    out.push(...name, ...data);

    writeU32(central, 0x02014b50);
    writeU16(central, 20);
    writeU16(central, 20);
    writeU16(central, 0);
    writeU16(central, 0);
    writeU16(central, 0);
    writeU16(central, 0);
    writeU32(central, crc);
    writeU32(central, data.length);
    writeU32(central, data.length);
    writeU16(central, name.length);
    writeU16(central, 0);
    writeU16(central, 0);
    writeU16(central, 0);
    writeU16(central, 0);
    writeU32(central, 0);
    writeU32(central, offset);
    central.push(...name);
  }

  const centralOffset = out.length;
  out.push(...central);
  writeU32(out, 0x06054b50);
  writeU16(out, 0);
  writeU16(out, 0);
  writeU16(out, files.length);
  writeU16(out, files.length);
  writeU32(out, central.length);
  writeU32(out, centralOffset);
  writeU16(out, 0);
  return new Uint8Array(out);
}

function paragraph(text: string, size = 2400): string {
  return `<a:p><a:r><a:rPr lang="en-US" sz="${size}"/><a:t>${xmlEscape(text)}</a:t></a:r></a:p>`;
}

function slideXml(slide: SlideSpec, index: number): string {
  const bullets = slide.bullets.slice(0, 7).map((b) => paragraph(b, 2200)).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title ${index}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="7772400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>${paragraph(slide.title, 3600)}</p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body ${index}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="1600200"/><a:ext cx="7315200" cy="4572000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bullets}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

function buildPptx(slides: SlideSpec[]): Uint8Array {
  const safeSlides = slides.slice(0, 12).map((s, i) => ({
    title: s.title || `Slide ${i + 1}`,
    bullets: (s.bullets || []).slice(0, 7).map(String).filter(Boolean),
  }));
  if (safeSlides.length === 0) safeSlides.push({ title: "Presentation", bullets: ["Generated by Cerebras Connector."] });

  const overrides = safeSlides
    .map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    .join("");
  const slideIds = safeSlides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("");
  const rels = safeSlides
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`)
    .join("");

  const files: Array<{ path: string; data: string | Uint8Array }> = [
    {
      path: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${overrides}
</Types>`,
    },
    {
      path: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
    },
    {
      path: "docProps/core.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>Cerebras Connector Presentation</dc:title>
  <dc:creator>Cerebras Connector</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
</cp:coreProperties>`,
    },
    {
      path: "docProps/app.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Cerebras Connector</Application></Properties>`,
    },
    {
      path: "ppt/presentation.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>${slideIds}</p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
    },
    {
      path: "ppt/_rels/presentation.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    },
  ];

  safeSlides.forEach((slide, i) => files.push({ path: `ppt/slides/slide${i + 1}.xml`, data: slideXml(slide, i + 1) }));
  return makeZip(files);
}

// ============================================================================
// Native DOCX builder
// ============================================================================

interface DocxParagraph {
  text: string;
  heading?: 1 | 2 | 3;
}

function docxParagraphXml(p: DocxParagraph): string {
  const style = p.heading ? `<w:pPr><w:pStyle w:val="Heading${p.heading}"/></w:pPr>` : "";
  const size = p.heading === 1 ? 36 : p.heading === 2 ? 28 : p.heading === 3 ? 24 : 22;
  const bold = p.heading ? `<w:b/>` : "";
  return `<w:p>${style}<w:r><w:rPr>${bold}<w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${xmlEscape(p.text)}</w:t></w:r></w:p>`;
}

function buildDocx(paragraphs: DocxParagraph[]): Uint8Array {
  const safe = paragraphs.length > 0 ? paragraphs : [{ text: "Generated by Cerebras Connector." }];
  const body = safe.map(docxParagraphXml).join("");
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>
</w:document>`;

  const files: Array<{ path: string; data: string | Uint8Array }> = [
    {
      path: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`,
    },
    {
      path: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
    },
    {
      path: "docProps/core.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>Cerebras Connector Document</dc:title>
  <dc:creator>Cerebras Connector</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
</cp:coreProperties>`,
    },
    {
      path: "docProps/app.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Cerebras Connector</Application></Properties>`,
    },
    { path: "word/document.xml", data: document },
  ];
  return makeZip(files);
}

async function generateDocxArtifact(
  env: Env,
  input: { prompt: string; filename: string; mimeType?: string; requestUrl?: string },
): Promise<ArtifactResult & { generated_by: string; paragraph_count: number }> {
  const result = await askCerebras(env, {
    prompt:
      "Create a Word document body from this request. Output STRICT JSON only, no fences, in this shape: " +
      "{\"paragraphs\":[{\"text\":\"...\",\"heading\":1}]} — heading is optional (1, 2, or 3). " +
      "Use headings to structure sections. Plain paragraphs omit the heading field.\n\nREQUEST:\n" +
      input.prompt,
    system: "You are a document planner. Return valid JSON only.",
  });
  const parsed = extractJSON(result.content);
  const paragraphs = (parsed.paragraphs || []).map((p: any) => ({
    text: String(p.text || ""),
    heading: [1, 2, 3].includes(p.heading) ? (p.heading as 1 | 2 | 3) : undefined,
  })) as DocxParagraph[];
  const bytes = buildDocx(paragraphs);
  return {
    ...(await saveBinaryArtifact(env, {
      filename: input.filename.endsWith(".docx") ? input.filename : `${input.filename}.docx`,
      mimeType: input.mimeType || DOCX_MIME,
      bytes,
      requestUrl: input.requestUrl,
      preview: paragraphs.slice(0, 8).map((p) => (p.heading ? `# ${p.text}` : p.text)).join("\n"),
    })),
    generated_by: "cerebras_gemma_4_docx_builder",
    paragraph_count: paragraphs.length,
  };
}

// ============================================================================
// Native XLSX builder
// ============================================================================

interface XlsxSheet {
  name: string;
  rows: Array<Array<string | number>>;
}

function xlsxCellXml(value: string | number, col: number, row: number): string {
  const ref = `${columnLetter(col)}${row}`;
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${ref}"><v>${value}</v></c>`;
  }
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(value))}</t></is></c>`;
}

function columnLetter(i: number): string {
  let s = "";
  let n = i;
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

function sheetXml(sheet: XlsxSheet): string {
  const rows = sheet.rows
    .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => xlsxCellXml(v, c, r + 1)).join("")}</row>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rows}</sheetData>
</worksheet>`;
}

function buildXlsx(sheets: XlsxSheet[]): Uint8Array {
  const safe = sheets.length > 0 ? sheets : [{ name: "Sheet1", rows: [["Generated by Cerebras"]] }];
  const sheetEntries = safe.map((s, i) => ({
    id: i + 1,
    name: s.name || `Sheet${i + 1}`,
    file: `xl/worksheets/sheet${i + 1}.xml`,
    rid: `rId${i + 1}`,
  }));

  const overrides = sheetEntries
    .map((e) => `<Override PartName="/${e.file}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join("");
  const sheetTags = sheetEntries.map((e) => `<sheet name="${xmlEscape(e.name)}" sheetId="${e.id}" r:id="${e.rid}"/>`).join("");
  const rels = sheetEntries
    .map((e) => `<Relationship Id="${e.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${e.id}.xml"/>`)
    .join("");

  const files: Array<{ path: string; data: string | Uint8Array }> = [
    {
      path: "[Content_Types].xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  ${overrides}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`,
    },
    {
      path: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
    },
    {
      path: "docProps/core.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>Cerebras Connector Workbook</dc:title>
  <dc:creator>Cerebras Connector</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created>
</cp:coreProperties>`,
    },
    {
      path: "docProps/app.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Cerebras Connector</Application></Properties>`,
    },
    {
      path: "xl/workbook.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${sheetTags}</sheets>
</workbook>`,
    },
    {
      path: "xl/_rels/workbook.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    },
  ];
  safe.forEach((s, i) => files.push({ path: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) }));
  return makeZip(files);
}

async function generateXlsxArtifact(
  env: Env,
  input: { prompt: string; filename: string; mimeType?: string; requestUrl?: string },
): Promise<ArtifactResult & { generated_by: string; sheet_count: number }> {
  const result = await askCerebras(env, {
    prompt:
      "Create an Excel workbook from this request. Output STRICT JSON only, no fences, in this shape: " +
      "{\"sheets\":[{\"name\":\"Sheet1\",\"rows\":[[\"header A\",\"header B\"],[\"a1\",\"b1\"]]}]} — " +
      "rows is a 2D array of strings or numbers. Use 1-3 sheets unless asked otherwise.\n\nREQUEST:\n" +
      input.prompt,
    system: "You are a spreadsheet planner. Return valid JSON only.",
  });
  const parsed = extractJSON(result.content);
  const sheets = (parsed.sheets || []).slice(0, 5).map((s: any) => ({
    name: String(s.name || "Sheet"),
    rows: Array.isArray(s.rows)
      ? s.rows.slice(0, 1000).map((row: any) => (Array.isArray(row) ? row.slice(0, 100) : []))
      : [],
  })) as XlsxSheet[];
  const bytes = buildXlsx(sheets);
  return {
    ...(await saveBinaryArtifact(env, {
      filename: input.filename.endsWith(".xlsx") ? input.filename : `${input.filename}.xlsx`,
      mimeType: input.mimeType || XLSX_MIME,
      bytes,
      requestUrl: input.requestUrl,
      preview: sheets.map((s) => `[${s.name}] ${s.rows.length} rows`).join("\n"),
    })),
    generated_by: "cerebras_gemma_4_xlsx_builder",
    sheet_count: sheets.length,
  };
}

// ============================================================================
// Binary E2B pipeline — Gemma writes Python that prints base64 to stdout
// ============================================================================

const BINARY_FORMAT_HINTS: Record<string, string> = {
  pdf: "Use reportlab to build a multi-page PDF.",
  png: "Use Pillow (PIL.Image) to draw the image.",
  jpg: "Use Pillow (PIL.Image, save with format='JPEG').",
  jpeg: "Use Pillow (PIL.Image, save with format='JPEG').",
  gif: "Use Pillow to write a single-frame or animated GIF (Image.save with save_all=True for animations).",
  webp: "Use Pillow (save with format='WEBP').",
  bmp: "Use Pillow (save with format='BMP').",
  wav: "Use the standard library wave + struct (numpy optional) to synthesize PCM audio.",
  mp3: "Use pydub.AudioSegment (requires ffmpeg in the sandbox; if unavailable, fall back to WAV instead).",
  ogg: "Use pydub or soundfile.",
  zip: "Use zipfile.ZipFile with a BytesIO buffer.",
  tar: "Use tarfile with a BytesIO buffer.",
  gz: "Use gzip.compress.",
  mp4: "Use moviepy (ImageSequenceClip) or ffmpeg-python. NOTE: video generation may exceed sandbox limits — keep clips <5s and resolution <=512x512.",
  webm: "Use moviepy with codec='libvpx'. Keep clips <5s.",
  mov: "Use moviepy with codec='libx264'. Keep clips <5s.",
  ttf: "Synthesizing fonts is not practical — return an error message.",
  otf: "Synthesizing fonts is not practical — return an error message.",
};

async function generateBinaryArtifact(
  env: Env,
  input: { prompt: string; filename: string; mimeType?: string; requestUrl?: string },
): Promise<ArtifactResult & { generated_by: string; execution: unknown }> {
  const fileExt = ext(input.filename);
  const hint = BINARY_FORMAT_HINTS[fileExt] || "Use the standard Python library to produce the file bytes.";

  const codePrompt =
    `Write a Python 3 program that generates a ${fileExt.toUpperCase()} file matching this request, ` +
    `and prints ONLY the base64-encoded file bytes to stdout (no prefix, no suffix, no newlines beyond what base64 emits).\n\n` +
    `Format guidance: ${hint}\n\n` +
    `Template:\n` +
    `import base64, sys, io\n` +
    `buf = io.BytesIO()\n` +
    `# ... write your file bytes into buf ...\n` +
    `sys.stdout.write(base64.b64encode(buf.getvalue()).decode())\n\n` +
    `REQUEST:\n${input.prompt}`;

  const codeResult = await askCerebras(env, {
    prompt: codePrompt,
    system:
      "You generate executable Python that emits base64-encoded binary file content to stdout. " +
      "Output ONLY Python code — no markdown fences, no commentary. The code MUST end by writing " +
      "the base64 string to sys.stdout via sys.stdout.write(base64.b64encode(...).decode()).",
  });
  const code = stripMarkdownFence(codeResult.content);
  const execution = await executeCode(env, code, "python");
  if (execution.error || execution.exit_code !== 0) {
    throw new Error(
      `E2B binary generation failed: ${execution.error || execution.stderr || `exit ${execution.exit_code}`}`,
    );
  }
  const b64 = execution.stdout.trim();
  if (!b64) throw new Error("E2B program produced no output.");
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(b64);
  } catch (e) {
    throw new Error(`E2B output was not valid base64: ${e instanceof Error ? e.message : String(e)}`);
  }

  return {
    ...(await saveBinaryArtifact(env, {
      filename: input.filename,
      mimeType: input.mimeType,
      bytes,
      requestUrl: input.requestUrl,
      preview: `${input.filename} — ${bytes.length} bytes (${fileExt} via Gemma 4 + E2B Python)`,
    })),
    generated_by: "cerebras_gemma_4_plus_e2b_binary",
    execution: { exit_code: execution.exit_code, duration_ms: execution.duration_ms },
  };
}

async function generatePresentationArtifact(
  env: Env,
  input: { prompt: string; filename: string; mimeType?: string; requestUrl?: string },
): Promise<ArtifactResult & { generated_by: string; slide_count: number }> {
  const result = await askCerebras(env, {
    prompt:
      "Create content for a PowerPoint presentation from this request. Output STRICT JSON only, no markdown fences, in this shape: " +
      "{\"slides\":[{\"title\":\"Slide title\",\"bullets\":[\"short bullet\",\"short bullet\"]}]}. " +
      "Use 4 to 8 slides unless the request clearly asks for a different number. Keep bullets concise.\n\nREQUEST:\n" +
      input.prompt,
    system: "You are a presentation planner. Return valid JSON only.",
  });
  const parsed = extractJSON(result.content);
  const slides = (parsed.slides || []).map((s: any) => ({
    title: String(s.title || "Slide"),
    bullets: Array.isArray(s.bullets) ? s.bullets.map(String) : [],
  })) as SlideSpec[];
  const bytes = buildPptx(slides);
  return {
    ...(await saveBinaryArtifact(env, {
      filename: input.filename.endsWith(".pptx") ? input.filename : `${input.filename}.pptx`,
      mimeType: input.mimeType || PPTX_MIME,
      bytes,
      requestUrl: input.requestUrl,
      preview: slides.map((s, i) => `${i + 1}. ${s.title}`).join("\n"),
    })),
    generated_by: "cerebras_gemma_4_pptx_builder",
    slide_count: slides.length,
  };
}

/**
 * Smart router: pick the fastest path for each file type.
 *
 *   .pptx/.docx/.xlsx → native OOXML builder (no E2B, fast)
 *   text-like (md, csv, json, html, svg, source code, etc.) → Gemma writes content
 *   binary (pdf, png, jpg, gif, wav, mp3, zip, mp4, ...) → Gemma writes Python → E2B → base64
 *   useE2B=true forces the Python path even for text-like files (lets you transform data)
 */
export async function generateArtifact(
  env: Env,
  input: {
    prompt: string;
    filename: string;
    mimeType?: string;
    useE2B?: boolean;
    requestUrl?: string;
  },
): Promise<ArtifactResult & { generated_by: string; execution?: unknown }> {
  const fileExt = ext(input.filename);

  // Native OOXML fast paths
  if (fileExt === "pptx" || input.mimeType === PPTX_MIME) {
    return generatePresentationArtifact(env, input);
  }
  if (fileExt === "docx" || input.mimeType === DOCX_MIME) {
    return generateDocxArtifact(env, input);
  }
  if (fileExt === "xlsx" || input.mimeType === XLSX_MIME) {
    return generateXlsxArtifact(env, input);
  }

  // Binary files always need E2B
  if (BINARY_EXTENSIONS.has(fileExt)) {
    return generateBinaryArtifact(env, input);
  }

  // Explicit E2B path for text-like files (e.g. user wants data transformations)
  if (input.useE2B) {
    const codePrompt =
      "Write a Python 3 program that generates the requested file content and prints ONLY " +
      "that final file content to stdout. Do not print explanations, markdown fences, logs, " +
      "or filenames.\n\nREQUEST:\n" +
      input.prompt;
    const codeResult = await askCerebras(env, {
      prompt: codePrompt,
      system:
        "You are a precise code generator. Return only executable Python code. No markdown fences.",
    });
    const code = stripMarkdownFence(codeResult.content);
    const execution = await executeCode(env, code, "python");
    if (execution.error || execution.exit_code !== 0) {
      throw new Error(
        `E2B artifact generation failed: ${execution.error || execution.stderr || `exit ${execution.exit_code}`}`,
      );
    }
    return {
      ...(await saveArtifact(env, {
        filename: input.filename,
        mimeType: input.mimeType,
        content: execution.stdout,
        requestUrl: input.requestUrl,
      })),
      generated_by: "cerebras_gemma_4_plus_e2b",
      execution: { exit_code: execution.exit_code, duration_ms: execution.duration_ms },
    };
  }

  // Default: Gemma writes text-like content directly
  const formatNote = TEXT_EXTENSIONS.has(fileExt)
    ? `Format: ${fileExt.toUpperCase()}. Output must be valid ${fileExt.toUpperCase()}.`
    : "";
  const result = await askCerebras(env, {
    prompt:
      `Generate the requested file content. ${formatNote} Return ONLY the raw file content. ` +
      "Do not include explanations or markdown fences.\n\nREQUEST:\n" +
      input.prompt,
    system: "You create clean downloadable file content exactly as requested.",
  });
  return {
    ...(await saveArtifact(env, {
      filename: input.filename,
      mimeType: input.mimeType,
      content: stripMarkdownFence(result.content),
      requestUrl: input.requestUrl,
    })),
    generated_by: "cerebras_gemma_4",
  };
}

// ============================================================================
// generate_chart — convenience wrapper for matplotlib charts via E2B
// ============================================================================

const CHART_KINDS = ["bar", "line", "scatter", "pie", "histogram", "box", "heatmap", "area", "auto"] as const;
export type ChartKind = (typeof CHART_KINDS)[number];

export async function generateChart(
  env: Env,
  input: {
    description: string;
    kind?: ChartKind;
    filename?: string;
    requestUrl?: string;
  },
): Promise<ArtifactResult & { generated_by: string; chart_kind: string; execution: unknown }> {
  const filename = input.filename || "chart.png";
  const fileExt = ext(filename) || "png";
  if (!["png", "jpg", "jpeg", "svg", "pdf"].includes(fileExt)) {
    throw new Error(`Chart filename must end in .png, .jpg, .svg, or .pdf (got .${fileExt}).`);
  }

  const kindHint = input.kind && input.kind !== "auto"
    ? `Use a ${input.kind} chart.`
    : "Pick the chart type that best fits the data (bar, line, scatter, pie, histogram, etc.).";

  const isSvg = fileExt === "svg";
  const codePrompt =
    `Write a Python 3 program that uses matplotlib to render a chart from this description, then prints the ${fileExt.toUpperCase()} ` +
    `bytes as base64 to stdout. ${kindHint}\n\n` +
    `Template:\n` +
    `import matplotlib\nmatplotlib.use("Agg")\nimport matplotlib.pyplot as plt\n` +
    `import io, base64, sys\n` +
    `fig, ax = plt.subplots(figsize=(8, 5), dpi=130)\n` +
    `# ... build the chart on ax ...\n` +
    `ax.set_title("...")\n` +
    `plt.tight_layout()\n` +
    `buf = io.BytesIO()\n` +
    `fig.savefig(buf, format="${isSvg ? "svg" : fileExt}", bbox_inches="tight")\n` +
    `sys.stdout.write(base64.b64encode(buf.getvalue()).decode())\n\n` +
    `Style: clean, modern, white background, readable labels. Include a title and axis labels. ` +
    `Use a sensible palette. If you need data, invent a small realistic dataset that fits the description.\n\n` +
    `CHART DESCRIPTION:\n${input.description}`;

  const codeResult = await askCerebras(env, {
    prompt: codePrompt,
    system:
      "You generate matplotlib chart code that prints base64-encoded image bytes to stdout. " +
      "Output ONLY Python code — no markdown fences, no commentary. Always use matplotlib.use('Agg') " +
      "before importing pyplot. Always end with sys.stdout.write(base64.b64encode(buf.getvalue()).decode()).",
  });
  const code = stripMarkdownFence(codeResult.content);
  const execution = await executeCode(env, code, "python");
  if (execution.error || execution.exit_code !== 0) {
    throw new Error(
      `Chart generation failed: ${execution.error || execution.stderr || `exit ${execution.exit_code}`}`,
    );
  }
  const b64 = execution.stdout.trim();
  if (!b64) throw new Error("Chart generation produced no output.");
  const bytes = base64ToBytes(b64);

  return {
    ...(await saveBinaryArtifact(env, {
      filename,
      mimeType: inferMime(filename),
      bytes,
      requestUrl: input.requestUrl,
      preview: `Chart (${input.kind || "auto"}) — ${bytes.length} bytes`,
    })),
    generated_by: "cerebras_gemma_4_plus_matplotlib",
    chart_kind: input.kind || "auto",
    execution: { exit_code: execution.exit_code, duration_ms: execution.duration_ms },
  };
}

/** Inspect the supported file types — for the list_artifact_formats tool. */
export function listArtifactFormats() {
  return {
    native_fast: {
      description: "Built natively by the Worker (no E2B, no Python — fastest path)",
      extensions: ["pptx", "docx", "xlsx", ...TEXT_EXTENSIONS],
    },
    e2b_binary: {
      description: "Generated via Gemma 4 → Python → E2B sandbox → base64 → binary artifact",
      extensions: Array.from(BINARY_EXTENSIONS),
    },
    notes: [
      "Video formats (mp4, webm, mov) are best-effort and may exceed sandbox limits for long/HD clips.",
      "Animated GIFs are reliable for short loops.",
      "mp3 may fall back to wav if ffmpeg isn't available in the E2B template.",
      "Font generation (ttf/otf) is not practically supported.",
    ],
  };
}
