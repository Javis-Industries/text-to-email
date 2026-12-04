/**
 * Email composition for forwarded SMS.
 *
 * The built-in layout is used when a route has no template (or the template
 * is missing or rejected). A custom layout is an HTML fragment stored in KV
 * with a fixed set of placeholders. Message fields are HTML-escaped before
 * they are substituted. {{media}} is the only raw HTML, and this Worker
 * generates it.
 */

const DEFAULT_FROM_NAME = "SMS Alerts";
const MAX_TEMPLATE_LENGTH = 50_000;
const MAX_SUBJECT_LENGTH = 200;
const MAX_FROM_NAME_LENGTH = 80;

const ALLOWED_PLACEHOLDERS = new Set([
  "from",
  "to",
  "received_at",
  "text",
  "media",
]);

function placeholderPattern() {
  return /\{\{\s*([^}]+?)\s*\}\}/g;
}

// Markup that does not belong in an email fragment: active content, external
// stylesheets, and redirects. Static <img src="https://..."> logos are allowed.
const UNSAFE_TEMPLATE =
  /<\s*(script|iframe|object|embed|link|base|meta)\b|javascript\s*:|@import\b|\son[a-z]+\s*=/i;

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildDefaultHtml(fields) {
  return `<h2>New SMS Received</h2>
<p><strong>From:</strong> ${fields.from}</p>
<p><strong>Received at:</strong> ${fields.received_at}</p>
<p><strong>Message:</strong> ${fields.text}</p>
${fields.media}`;
}

export function buildDefaultText(fields) {
  return `New SMS Received\nFrom: ${fields.from}\nReceived at: ${fields.received_at}\nMessage: ${fields.text}`;
}

// Returns an error string when the fragment cannot be used.
export function validateTemplate(html) {
  if (typeof html !== "string") return "template must be a string";
  if (!html.trim()) return "template is empty";
  if (html.length > MAX_TEMPLATE_LENGTH) return "template is too large";
  if (UNSAFE_TEMPLATE.test(html)) return "template contains disallowed markup";

  const unknown = new Set();
  for (const match of html.matchAll(placeholderPattern())) {
    if (!ALLOWED_PLACEHOLDERS.has(match[1])) unknown.add(match[1]);
  }
  if (unknown.size > 0) {
    return `unknown placeholders: ${[...unknown].join(", ")}`;
  }
  return null;
}

export function renderHtmlTemplate(template, escapedFields, mediaHtml) {
  return template.replace(placeholderPattern(), (_, name) => {
    if (name === "media") return mediaHtml;
    return escapedFields[name] ?? "";
  });
}

export function renderSubject(subjectTemplate, fields) {
  const fallback = `New SMS from ${sanitizeHeaderValue(fields.from)}`;
  if (subjectTemplate == null || subjectTemplate === "") return fallback;
  if (typeof subjectTemplate !== "string") return fallback;
  if (subjectTemplate.length > MAX_SUBJECT_LENGTH) return fallback;

  let unknown = false;
  const rendered = subjectTemplate.replace(placeholderPattern(), (_, name) => {
    if (name === "media" || !ALLOWED_PLACEHOLDERS.has(name)) {
      unknown = true;
      return "";
    }
    return fields[name] ?? "";
  });
  if (unknown) return fallback;

  const singleLine = sanitizeHeaderValue(rendered);
  if (!singleLine) return fallback;
  return singleLine.slice(0, MAX_SUBJECT_LENGTH);
}

export function renderFromHeader(fromName, fromEmail) {
  const fallback = `${DEFAULT_FROM_NAME} <${fromEmail}>`;
  if (fromName == null || fromName === "") return fallback;
  if (typeof fromName !== "string") return fallback;

  const trimmed = fromName.trim();
  if (!trimmed || trimmed.length > MAX_FROM_NAME_LENGTH) return fallback;
  if (/[\r\n<>]/.test(trimmed)) return fallback;
  return `${trimmed} <${fromEmail}>`;
}

// Plain-text alternative for a custom HTML template. The default layout keeps
// its own text builder so the stock email stays stable.
export function htmlToPlainText(html) {
  const withBreaks = html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|h[1-6]|tr|li)\s*>/gi, "\n")
    .replace(/<img\b[^>]*\balt\s*=\s*"([^"]*)"[^>]*>/gi, "$1")
    .replace(/<img\b[^>]*\balt\s*=\s*'([^']*)'[^>]*>/gi, "$1")
    .replace(/<[^>]+>/g, "");

  const decoded = withBreaks.replace(
    /&(#x?[0-9a-f]+|[a-z]+);/gi,
    (entity, body) => {
      if (body[0] === "#") {
        const hex = body[1] === "x" || body[1] === "X";
        const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return entity;
        return String.fromCodePoint(code);
      }
      const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
      return named[body.toLowerCase()] ?? entity;
    },
  );

  return decoded
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sanitizeHeaderValue(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

const TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function templateKey(templateId) {
  if (typeof templateId !== "string" || !TEMPLATE_ID_PATTERN.test(templateId)) {
    return null;
  }
  return `template:${templateId}`;
}
