import type { Env } from "./types";
import { askCerebras } from "./subagent";
import { executeCode } from "./code-exec";

const PREFIX = "artifact:";
const MAX_ARTIFACT_CHARS = 240_000;
const MAX_ARTIFACT_BYTES = 800_000;
const DEFAULT_TTL_SECONDS = 60 * 60 * 24;
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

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
    case "md":
      return "text/markdown; charset=utf-8";
    case "csv":
      return "text/csv; charset=utf-8";
    case "json":
      return "application/json; charset=utf-8";
    case "html":
      return "text/html; charset=utf-8";
    case "pptx":
      return PPTX_MIME;
    default:
      return "text/plain; charset=utf-8";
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
  if (ext(input.filename) === "pptx" || input.mimeType === PPTX_MIME) {
    return generatePresentationArtifact(env, input);
  }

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
      execution: {
        exit_code: execution.exit_code,
        duration_ms: execution.duration_ms,
      },
    };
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
