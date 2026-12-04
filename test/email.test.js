import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDefaultHtml,
  buildDefaultText,
  escapeHtml,
  htmlToPlainText,
  renderFromHeader,
  renderHtmlTemplate,
  renderSubject,
  templateKey,
  validateTemplate,
} from "../src/email.js";

const escaped = {
  from: escapeHtml("+15551212"),
  to: escapeHtml("+15559999"),
  received_at: escapeHtml("12/2/2026, 9:00:00 AM CST"),
  text: escapeHtml("hello"),
};

describe("default email", () => {
  it("keeps the barebones layout", () => {
    const html = buildDefaultHtml({ ...escaped, media: "" });
    assert.equal(
      html,
      `<h2>New SMS Received</h2>
<p><strong>From:</strong> +15551212</p>
<p><strong>Received at:</strong> 12/2/2026, 9:00:00 AM CST</p>
<p><strong>Message:</strong> hello</p>
`,
    );
    assert.equal(
      buildDefaultText({
        from: "+15551212",
        received_at: "12/2/2026, 9:00:00 AM CST",
        text: "hello",
      }),
      "New SMS Received\nFrom: +15551212\nReceived at: 12/2/2026, 9:00:00 AM CST\nMessage: hello",
    );
  });

  it("escapes message text in the default html", () => {
    const html = buildDefaultHtml({
      ...escaped,
      text: escapeHtml("<script>alert(1)</script>"),
      media: "",
    });
    assert.equal(html.includes("<script>"), false);
    assert.match(html, /&lt;script&gt;/);
  });
});

describe("custom template", () => {
  const branded = `<p><img src="https://cdn.example/logo.png" alt="Javis" width="160"></p>
<p>{{text}}</p>
{{media}}
<p>Email support@example.com</p>`;

  it("accepts a branding fragment and substitutes placeholders", () => {
    assert.equal(validateTemplate(branded), null);
    const html = renderHtmlTemplate(
      branded,
      { ...escaped, text: escapeHtml("a < b & c") },
      '<p><img src="data:image/png;base64,abc" alt="MMS Image"></p>',
    );
    assert.match(html, /cdn\.example\/logo\.png/);
    assert.match(html, /a &lt; b &amp; c/);
    assert.match(html, /data:image\/png;base64,abc/);
    assert.match(html, /support@example\.com/);
  });

  it("rejects active content, external stylesheets, and unknown placeholders", () => {
    assert.equal(
      validateTemplate('<script>alert(1)</script>{{text}}'),
      "template contains disallowed markup",
    );
    assert.equal(
      validateTemplate('<link rel="stylesheet" href="https://evil">{{text}}'),
      "template contains disallowed markup",
    );
    assert.equal(
      validateTemplate('<p style="color:red" onclick="alert(1)">{{text}}</p>'),
      "template contains disallowed markup",
    );
    assert.equal(
      validateTemplate("<p>{{body}}</p>"),
      "unknown placeholders: body",
    );
  });

  it("rejects an empty or oversized template", () => {
    assert.equal(validateTemplate("   "), "template is empty");
    assert.equal(validateTemplate("x".repeat(50_001)), "template is too large");
  });

  it("builds a plain-text alternative from the rendered html", () => {
    const html = renderHtmlTemplate(
      branded,
      { ...escaped, text: escapeHtml("Need help & soon") },
      '<p><img src="data:image/png;base64,abc" alt="MMS Image"></p>',
    );
    const text = htmlToPlainText(html);
    assert.match(text, /Need help & soon/);
    assert.match(text, /MMS Image/);
    assert.match(text, /support@example\.com/);
    assert.equal(text.includes("<p>"), false);
  });
});

describe("subject and from name", () => {
  const fields = {
    from: "+15551212",
    to: "+15559999",
    received_at: "today",
    text: "line\nbreak",
  };

  it("uses the stock subject and sender when unset", () => {
    assert.equal(renderSubject(undefined, fields), "New SMS from +15551212");
    assert.equal(
      renderFromHeader(undefined, "alerts@example.com"),
      "SMS Alerts <alerts@example.com>",
    );
  });

  it("renders a custom subject on one line", () => {
    assert.equal(
      renderSubject("SMS from {{from}}", fields),
      "SMS from +15551212",
    );
    assert.equal(
      renderSubject("Note: {{text}}", fields),
      "Note: line break",
    );
  });

  it("falls back when the subject or from name is unsafe", () => {
    assert.equal(
      renderSubject("Hello {{body}}", fields),
      "New SMS from +15551212",
    );
    assert.equal(
      renderFromHeader("Bad\nName", "alerts@example.com"),
      "SMS Alerts <alerts@example.com>",
    );
    assert.equal(
      renderFromHeader("Javis Industries", "alerts@example.com"),
      "Javis Industries <alerts@example.com>",
    );
  });
});

describe("template keys", () => {
  it("accepts a short id and rejects path-like values", () => {
    assert.equal(templateKey("javis"), "template:javis");
    assert.equal(templateKey("../other"), null);
    assert.equal(templateKey(""), null);
  });
});
