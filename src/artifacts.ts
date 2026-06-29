import type { Env } from "./types";
import { askCerebras } from "./subagent";
import { runPythonAndReadFile } from "./code-exec";

const PREFIX = "artifact:";
const MAX_TEXT_CHARS = 240_000;
const MAX_BINARY_BYTES = 8_000_000;
const DEFAULT_TTL_SECONDS = 60 * 60 * 24;
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const E2B_BINARY_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "pdf", "zip"]);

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
}

function cleanFilename(filename: string): string {
  const cleaned = filename
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned || "artifact.txt";
}

function ext(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "" : filename.slice(dot + 1).toLowerCase();
}

function inferMime(filename: string, fallback?: string): string {
  if (fallback) return fallback;
  switch (ext(filename)) {
    case "md":
      return "text/markdown; charset=utf-8";
    case "csv":
      return "text/csv; charset=utf-8";
    case "json":
      return "application/json; charset=utf-8";
    case "html":
      return "text/html; charset=utf-8";
    case "svg":
      return "image/svg+xml; charset=utf-8";
    case "pptx":
      return PPTX_MIME;
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "zip":
      return "application/zip";
    default:
      return "text/plain; charset=utf-8";
  }
}

function artifactUrl(origin: string | undefined, id: string): string {
  if (!origin) return `/artifact/${id}`;
  return `${new URL(origin).origin}/artifact/${id}`;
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

export async function saveArtifact(
  env: Env,
  input: { filename: string; content: string; mimeType?: string; requestUrl?: string; ttlSeconds?: number },
): Promise<ArtifactResult> {
  const content = input.content;
  if (!content.trim()) throw new Error("Artifact content is empty.");
  if (content.length > MAX_TEXT_CHARS) {
    throw new Error(`Artifact is too large (${content.length} chars; max ${MAX_TEXT_CHARS}).`);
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
    download_url: artifactUrl(input.requestUrl, id),
    expires_in_seconds: ttl,
    preview: content.slice(0, 1000),
  };
}

async function saveBinaryArtifact(
  env: Env,
  input: { filename: string; bytes: Uint8Array; mimeType?: string; requestUrl?: string; preview?: string },
): Promise<ArtifactResult> {
  if (input.bytes.length === 0) throw new Error("Artifact content is empty.");
  if (input.bytes.length > MAX_BINARY_BYTES) {
    throw new Error(`Artifact is too large (${input.bytes.length} bytes; max ${MAX_BINARY_BYTES}).`);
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
  const ttl = DEFAULT_TTL_SECONDS;
  await env.OAUTH_KV.put(`${PREFIX}${id}`, JSON.stringify(record), { expirationTtl: ttl });

  return {
    id,
    filename: record.filename,
    mime_type: record.mime_type,
    size_chars: input.bytes.length,
    download_url: artifactUrl(input.requestUrl, id),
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

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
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
    const name = utf8(file.path);
    const data = typeof file.data === "string" ? utf8(file.data) : file.data;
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
  <p:cSld><p:spTree>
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
  </p:spTree></p:cSld>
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
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${overrides}</Types>`,
    },
    {
      path: "_rels/.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    },
    {
      path: "docProps/core.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>Cerebras Connector Presentation</dc:title><dc:creator>Cerebras Connector</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created></cp:coreProperties>`,
    },
    {
      path: "docProps/app.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Cerebras Connector</Application></Properties>`,
    },
    {
      path: "ppt/presentation.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000" type="screen4x3"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    },
    {
      path: "ppt/_rels/presentation.xml.rels",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    },
  ];

  safeSlides.forEach((slide, i) => files.push({ path: `ppt/slides/slide${i + 1}.xml`, data: slideXml(slide, i + 1) }));
  return makeZip(files);
}

async function generatePptxArtifact(
  env: Env,
  input: { prompt: string; filename: string; mimeType?: string; requestUrl?: string },
): Promise<ArtifactResult & { generated_by: string; slide_count: number }> {
  const result = await askCerebras(env, {
    prompt:
      "Create PowerPoint slide content from this request. Output STRICT JSON only, no markdown fences, exactly: " +
      "{\"slides\":[{\"title\":\"Slide title\",\"bullets\":[\"short bullet\",\"short bullet\"]}]}. " +
      "Use 4 to 8 slides unless the request says otherwise.\n\nREQUEST:\n" +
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

function e2bFormatHint(fileExt: string): string {
  switch (fileExt) {
    case "png":
      return "Create a PNG image. Prefer Pillow or matplotlib. Save to OUTPUT_PATH.";
    case "jpg":
    case "jpeg":
      return "Create a JPEG image. Prefer Pillow. Save to OUTPUT_PATH as JPEG/RGB.";
    case "gif":
      return "Create a GIF image. Prefer Pillow. Animated GIFs are allowed but keep them short. Save to OUTPUT_PATH.";
    case "webp":
      return "Create a WebP image. Prefer Pillow. Save to OUTPUT_PATH.";
    case "svg":
      return "Create a valid SVG text file. Write the SVG XML to OUTPUT_PATH.";
    case "pdf":
      return "Create a PDF. Prefer matplotlib.backends.backend_pdf.PdfPages or reportlab if available. Save to OUTPUT_PATH.";
    case "zip":
      return "Create a ZIP archive using Python's standard zipfile module. Save to OUTPUT_PATH.";
    default:
      return "Create the requested file and save it to OUTPUT_PATH.";
  }
}

async function generateE2BArtifact(
  env: Env,
  input: { prompt: string; filename: string; mimeType?: string; requestUrl?: string },
): Promise<ArtifactResult & { generated_by: string; execution: unknown }> {
  const fileExt = ext(input.filename);
  const outputPath = `/tmp/${cleanFilename(input.filename)}`;
  const codeResult = await askCerebras(env, {
    prompt:
      "Write a complete Python 3 program that creates the requested artifact file inside an E2B sandbox.\n" +
      `OUTPUT_PATH = ${JSON.stringify(outputPath)}\n` +
      `Requested file type: .${fileExt}\n` +
      `Format guidance: ${e2bFormatHint(fileExt)}\n\n` +
      "Rules:\n" +
      "- The program MUST save the final file exactly at OUTPUT_PATH.\n" +
      "- Do not require user input.\n" +
      "- Keep files small enough for quick download: images <= 1024x1024, GIFs <= 3 seconds.\n" +
      "- You may use common packages such as matplotlib and Pillow if available.\n" +
      "- If making an SVG, write UTF-8 SVG text to OUTPUT_PATH.\n" +
      "- Print a one-line success summary only after saving the file.\n\n" +
      `USER REQUEST:\n${input.prompt}`,
    system:
      "You generate executable Python for E2B. Return ONLY Python code, no markdown fences, no commentary.",
  });
  const execution = await runPythonAndReadFile(env, stripMarkdownFence(codeResult.content), outputPath);
  if (execution.error || execution.exit_code !== 0 || !execution.bytes) {
    throw new Error(
      `E2B artifact generation failed: ${execution.error || execution.stderr || `exit ${execution.exit_code}`}`,
    );
  }

  return {
    ...(await saveBinaryArtifact(env, {
      filename: input.filename,
      mimeType: input.mimeType,
      bytes: execution.bytes,
      requestUrl: input.requestUrl,
      preview: `${input.filename} generated via E2B (${execution.bytes.length} bytes). ${execution.stdout.slice(0, 300)}`,
    })),
    generated_by: "cerebras_gemma_4_plus_e2b_file",
    execution: {
      exit_code: execution.exit_code,
      duration_ms: execution.duration_ms,
      stdout: execution.stdout.slice(0, 1000),
      stderr: execution.stderr.slice(0, 1000),
    },
  };
}

export async function generateArtifact(
  env: Env,
  input: {
    prompt: string;
    filename: string;
    mimeType?: string;
    requestUrl?: string;
  },
): Promise<ArtifactResult & { generated_by: string; slide_count?: number }> {
  if (ext(input.filename) === "pptx" || input.mimeType === PPTX_MIME) {
    return generatePptxArtifact(env, input);
  }
  if (E2B_BINARY_EXTENSIONS.has(ext(input.filename))) {
    return generateE2BArtifact(env, input);
  }

  const result = await askCerebras(env, {
    prompt:
      "Generate the requested file content. Return ONLY the raw file content. " +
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
