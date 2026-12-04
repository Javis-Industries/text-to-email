/**
 * telnyx-text-to-email
 *
 * A Cloudflare Worker that receives inbound SMS/MMS webhooks from a messaging
 * provider (Telnyx or Twilio), looks up a per-number route in Workers KV, and
 * either forwards the message to an email (via Mailgun) or auto-replies to the
 * sender (via whichever carrier delivered the message).
 *
 * Architecture overview:
 *   1. Inbound  — Two webhook entry points, one per carrier. Each parses its
 *                 provider-specific payload into a single normalized message
 *                 shape so all downstream logic is provider-agnostic.
 *   2. Routing  — The destination number is looked up in KV. The route decides
 *                 the action (forward_email | auto_reply). Email forwarding is
 *                 identical for both carriers since it only reads the
 *                 normalized message.
 *   3. Outbound — Auto-replies are sent back through the carrier that delivered
 *                 the inbound message (the number's owner). The provider is
 *                 carried on the normalized message, so no route-level config
 *                 is required to pick a sender.
 *
 * Normalized message shape (the contract between inbound parsing and the rest):
 *   {
 *     provider:    "telnyx" | "twilio",
 *     from:        string,            // E.164, or "(Unknown)" for display only
 *     fromForReply: string | null,    // E.164, null when not replyable
 *     to:          string,            // E.164
 *     text:        string,
 *     media:      [{ url, contentType }],
 *     occurredAt:  string (ISO),
 *   }
 */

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
} from "./email.js";

const ROUTE_KEY_PREFIX = "route:";
const E164_MIN_DIGITS = 8;
const E164_MAX_DIGITS = 15;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function okResponse() {
  return new Response("OK", { status: 200 });
}

// ---------------------------------------------------------------------------
// Phone number helpers
// ---------------------------------------------------------------------------

// Normalize to E.164 (digits only, prefixed with +). Returns null when invalid.
function normalizePhoneNumber(phoneNumber) {
  if (typeof phoneNumber !== "string") return null;
  const trimmed = phoneNumber.trim();
  if (!trimmed.startsWith("+")) return null;
  const digitsOnly = trimmed.replace(/\D/g, "");
  if (
    digitsOnly.length < E164_MIN_DIGITS ||
    digitsOnly.length > E164_MAX_DIGITS
  ) {
    return null;
  }
  return `+${digitsOnly}`;
}

// ---------------------------------------------------------------------------
// Inbound parsing — one normalizer per carrier
// ---------------------------------------------------------------------------

// Telnyx webhook: JSON body, event lives under data.event_type / data.payload.
// Only inbound "message.received" events are actionable. The payload is passed
// in already-parsed (the raw body was read once for signature verification).
function parseTelnyxInbound(payload) {
  const data = payload.data;
  if (
    !data ||
    data.event_type !== "message.received" ||
    data.payload.direction !== "inbound"
  ) {
    return null;
  }

  const messagePayload = data.payload;

  // Destination: Telnyx exposes `to` as an array of { phone_number } objects.
  const to =
    (Array.isArray(messagePayload.to) && messagePayload.to[0]?.phone_number) ||
    messagePayload.to?.phone_number ||
    messagePayload.to;

  return {
    provider: "telnyx",
    from: messagePayload?.from?.phone_number || "(Unknown)",
    fromForReply: normalizePhoneNumber(messagePayload?.from?.phone_number),
    to: normalizePhoneNumber(to),
    text: messagePayload.text || "(No text)",
    media: (messagePayload.media || []).map((item) => ({
      url: item.url,
      contentType: item.content_type,
    })),
    occurredAt: data.occurred_at,
  };
}

// Twilio webhook: form-encoded body. Actionable messages are simply inbound
// messages; Twilio has no event-type envelope to filter on. The form is passed
// in already-parsed (the body was read once for signature verification).
function parseTwilioInbound(form) {

  // Twilio lists media as MediaUrl0..N with parallel MediaContentType0..N.
  const media = [];
  let i = 0;
  while (form.has(`MediaUrl${i}`)) {
    media.push({
      url: form.get(`MediaUrl${i}`),
      contentType: form.get(`MediaContentType${i}`) || "",
    });
    i += 1;
  }

  return {
    provider: "twilio",
    from: form.get("From") || "(Unknown)",
    fromForReply: normalizePhoneNumber(form.get("From")),
    to: normalizePhoneNumber(form.get("To")),
    text: form.get("Body") || "(No text)",
    media,
    // Twilio doesn't send a server timestamp; use receipt time on the Worker.
    occurredAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Webhook signature verification — one verifier per carrier
// ---------------------------------------------------------------------------

// Verify a Telnyx webhook's Ed25519 signature. Telnyx signs
// `<timestamp>|<rawBody>` with its account private key; the matching public key
// (base64, from Mission Control → API Keys → Public Key) is stored as
// TELNYX_PUBLIC_KEY. Public-key crypto means no shared secret: the public key
// can't be used to sign anything, only to verify.
//
// Returns true when the signature is valid. When TELNYX_PUBLIC_KEY is not
// configured, verification is skipped (returns true) so deployments that haven't
// set the key keep working — set the key to enable protection.
async function verifyTelnyxSignature(request, rawBody, publicKeyBase64) {
  if (!publicKeyBase64) return true;
  const signature = request.headers.get("telnyx-signature-ed25519");
  const timestamp = request.headers.get("telnyx-timestamp");
  if (!signature || !timestamp) {
    console.error("Telnyx webhook missing signature/timestamp headers");
    return false;
  }
  try {
    const signedPayload = new TextEncoder().encode(`${timestamp}|${rawBody}`);
    const sigBytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    const pubKeyBytes = Uint8Array.from(atob(publicKeyBase64), (c) =>
      c.charCodeAt(0),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      pubKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", key, sigBytes, signedPayload);
  } catch (error) {
    console.error("Telnyx signature verification error:", error);
    return false;
  }
}

// Verify a Twilio webhook's HMAC-SHA1 signature. Twilio signs the full webhook
// URL with all POST parameters (sorted by name, name+value appended with no
// delimiter) using the account Auth Token as the HMAC key, base64-encoding the
// result into X-Twilio-Signature.
//
// The Auth Token is required here specifically because Twilio signs with it —
// an API Key secret cannot validate Twilio webhook signatures. The Auth Token
// is used ONLY for this in-memory HMAC comparison and is never sent on any
// outbound request; the API Key (TWILIO_API_KEY_SID/SECRET) still handles all
// outbound media fetches and replies, keeping the Auth Token off the wire.
//
// Returns true when the signature is valid. When TWILIO_AUTH_TOKEN is not
// configured, verification is skipped (returns true) so deployments that haven't
// set the token keep working — set the token to enable protection.
async function verifyTwilioSignature(request, formData, authToken) {
  if (!authToken) return true;
  const signature = request.headers.get("X-Twilio-Signature");
  if (!signature) {
    console.error("Twilio webhook missing X-Twilio-Signature header");
    return false;
  }
  try {
    // Signature is over the full URL + sorted POST params (name+value, no delim).
    let data = request.url;
    const params = {};
    for (const [key, value] of formData.entries()) {
      params[key] = value;
    }
    for (const key of Object.keys(params).sort()) {
      data += key + params[key];
    }
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(authToken),
      { name: "HMAC", hash: "SHA-1" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(data),
    );
    const expected = btoa(
      String.fromCharCode(...new Uint8Array(mac)),
    );
    return expected === signature;
  } catch (error) {
    console.error("Twilio signature verification error:", error);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Routing — KV lookup keyed by destination number
// ---------------------------------------------------------------------------

async function getRoute(env, toPhone) {
  if (!toPhone) return null;
  const raw = await env.NUMBER_TO_EMAIL.get(`${ROUTE_KEY_PREFIX}${toPhone}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error("Invalid route config JSON:", error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Email composition + Mailgun send (carrier-independent)
// ---------------------------------------------------------------------------

// Load a custom HTML fragment for this route. Missing and rejected templates
// return null so the caller can send the built-in layout instead.
async function loadCustomTemplate(env, templateId) {
  if (templateId == null || templateId === "") return null;
  const key = templateKey(templateId);
  if (!key) {
    console.error(`Invalid email template id: ${templateId}`);
    return null;
  }
  const html = await env.NUMBER_TO_EMAIL.get(key);
  if (html == null) {
    console.error(`Email template not found: ${key}`);
    return null;
  }
  const error = validateTemplate(html);
  if (error) {
    console.error(`Email template ${key} rejected: ${error}`);
    return null;
  }
  return html;
}

function buildForwardedEmail(env, route, message, friendlyDate, mediaHtml, templateHtml) {
  const plain = {
    from: message.from,
    to: message.to,
    received_at: friendlyDate,
    text: message.text,
  };
  const escaped = {
    from: escapeHtml(plain.from),
    to: escapeHtml(plain.to),
    received_at: escapeHtml(plain.received_at),
    text: escapeHtml(plain.text),
  };

  const html = templateHtml
    ? renderHtmlTemplate(templateHtml, escaped, mediaHtml)
    : buildDefaultHtml({ ...escaped, media: mediaHtml });

  return {
    from: renderFromHeader(route.from_name, env.FROM_EMAIL),
    subject: renderSubject(route.subject, plain),
    html,
    text: templateHtml ? htmlToPlainText(html) : buildDefaultText(plain),
  };
}

// Send an email via Mailgun with the SMS details and any embedded media.
async function sendMailgunEmail(env, toEmail, email) {
  if (!toEmail) {
    console.error("Missing recipient email for forward_email route");
    return;
  }

  const mailgunData = {
    from: email.from,
    to: toEmail,
    subject: email.subject,
    html: email.html,
    text: email.text,
    "o:tag": "sms_forward",
  };

  const formData = new URLSearchParams(mailgunData);
  const mailgunResponse = await fetch(
    `https://api.mailgun.net/v3/${env.MAILGUN_DOMAIN}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa("api:" + env.MAILGUN_API_KEY)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formData,
    },
  );

  if (!mailgunResponse.ok) {
    console.error("Mailgun error:", await mailgunResponse.text());
  }
}

// ---------------------------------------------------------------------------
// Outbound replies — one sender per carrier
// ---------------------------------------------------------------------------

// Reply via Telnyx using the number that received the inbound as the sender.
async function sendTelnyxReply(env, fromNumber, toNumber, replyText) {
  if (!env.TELNYX_API_KEY) {
    console.error("Missing TELNYX_API_KEY for auto_reply route");
    return;
  }
  const telnyxResponse = await fetch("https://api.telnyx.com/v2/messages", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.TELNYX_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromNumber,
      to: toNumber,
      text: replyText,
    }),
  });

  if (!telnyxResponse.ok) {
    console.error("Telnyx reply error:", await telnyxResponse.text());
  }
}

// Reply via Twilio. Auth is an API Key (SID + secret) as HTTP Basic; the
// Account SID still travels in the request URL path.
async function sendTwilioReply(env, fromNumber, toNumber, replyText) {
  if (
    !env.TWILIO_ACCOUNT_SID ||
    !env.TWILIO_API_KEY_SID ||
    !env.TWILIO_API_KEY_SECRET
  ) {
    console.error(
      "Missing TWILIO_ACCOUNT_SID/TWILIO_API_KEY_SID/TWILIO_API_KEY_SECRET for auto_reply",
    );
    return;
  }
  const twilioResponse = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(
          `${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`,
        )}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        From: fromNumber,
        To: toNumber,
        Body: replyText,
      }),
    },
  );

  if (!twilioResponse.ok) {
    console.error("Twilio reply error:", await twilioResponse.text());
  }
}

// Dispatch the auto-reply to the carrier that delivered the inbound message.
// `fromNumber` is the receiving number (message.to), `toNumber` the sender.
async function sendReply(env, message, replyText) {
  const fromNumber = message.to;
  const toNumber = message.fromForReply;
  if (message.provider === "twilio") {
    await sendTwilioReply(env, fromNumber, toNumber, replyText);
  } else {
    await sendTelnyxReply(env, fromNumber, toNumber, replyText);
  }
}

// ---------------------------------------------------------------------------
// Media handling — fetch image attachments and embed them in the email
// ---------------------------------------------------------------------------

// Fetch each image attachment and convert it to a base64 data URI for inline
// embedding. Non-image attachments are skipped. Carrier-agnostic: works off
// the normalized media list. The media type is reduced to a token so a
// hostile Content-Type cannot break out of the <img> tag.
function imageMediaType(value) {
  if (typeof value !== "string") return null;
  const match = /^image\/[a-z0-9.+-]+/i.exec(value.trim());
  return match ? match[0].toLowerCase() : null;
}

async function processMedia(media, provider, env) {
  let mediaHtml = "";
  // Twilio media URLs require HTTP Basic auth since July 2023; a plain fetch
  // returns 401 and the image is silently dropped. Authenticate with a Twilio
  // API Key (SID + secret) — preferred over the account Auth Token so the
  // credential can be a Restricted key scoped to just media read. The Account
  // SID is not part of Basic auth here; the MediaUrl already embeds it.
  // Telnyx media URLs are publicly accessible, so no auth is needed.
  const twilioAuth =
    provider === "twilio" && env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET
      ? `Basic ${btoa(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`)}`
      : null;
  for (const item of media) {
    if (!item.url) continue;
    // Prefer the content type from the webhook; when absent (Twilio sometimes
    // omits it) fall back to the response Content-Type after fetching.
    const contentType = imageMediaType(item.contentType);
    if (item.contentType && !contentType) continue;
    try {
      const response = await fetch(
        item.url,
        twilioAuth ? { headers: { Authorization: twilioAuth } } : {},
      );
      if (!response.ok) continue;
      const resolvedType =
        contentType || imageMediaType(response.headers.get("Content-Type"));
      if (!resolvedType) continue;

      const arrayBuffer = await response.arrayBuffer();
      const base64Image = btoa(
        new Uint8Array(arrayBuffer).reduce(
          (data, byte) => data + String.fromCharCode(byte),
          "",
        ),
      );
      const dataUri = `data:${resolvedType};base64,${base64Image}`;
      mediaHtml += `<img src="${dataUri}" alt="" style="display:block;max-width:100%;margin-top:12px;border:0;">`;
    } catch (error) {
      console.error("Failed to fetch media:", error);
      mediaHtml += `<p style="margin:12px 0 0;font-size:13px;line-height:20px;color:#6B7280;">Failed to load ${escapeHtml(item.url)}</p>`;
    }
  }
  return mediaHtml;
}

// ---------------------------------------------------------------------------
// Worker entry point — path-routed inbound webhooks
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    // Route by path so each carrier dashboard points at its own webhook URL.
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, ""); // trim trailing slash

    let message;
    try {
      if (path === "/telnyx") {
        // Telnyx: read raw JSON body once (needed for signature verification),
        // verify the Ed25519 signature, then parse.
        const rawBody = await request.text();
        const verified = await verifyTelnyxSignature(
          request,
          rawBody,
          env.TELNYX_PUBLIC_KEY,
        );
        if (!verified) {
          console.error("Rejected Telnyx webhook: invalid signature");
          return new Response("Invalid signature", { status: 403 });
        }
        message = parseTelnyxInbound(JSON.parse(rawBody));
      } else if (path === "/twilio") {
        // Twilio: read form body once, verify the HMAC-SHA1 signature against
        // the Auth Token, then parse.
        const form = await request.formData();
        const verified = await verifyTwilioSignature(
          request,
          form,
          env.TWILIO_AUTH_TOKEN,
        );
        if (!verified) {
          console.error("Rejected Twilio webhook: invalid signature");
          return new Response("Invalid signature", { status: 403 });
        }
        message = parseTwilioInbound(form);
      } else {
        return new Response("Not found", { status: 404 });
      }
    } catch (error) {
      console.error("Inbound parse error:", error);
      return okResponse();
    }

    // Non-actionable events (e.g. Telnyx status updates) normalize to null.
    if (!message) return okResponse();

    if (!message.to) {
      console.error("Missing or invalid destination phone number in payload");
      return okResponse();
    }

    // Look up the route for the number that received the message.
    const route = await getRoute(env, message.to);
    if (!route) {
      console.error(
        `No route configured for destination number: ${message.to}`,
      );
      return okResponse();
    }

    // Dispatch on route mode. Email forwarding is carrier-independent; replies
    // are sent through the carrier that delivered the inbound message.
    if (route.mode === "auto_reply") {
      if (!route.reply_text) {
        console.error("Missing reply_text for auto_reply route");
        return okResponse();
      }
      if (!message.fromForReply) {
        console.error("Cannot auto-reply due to invalid phone format");
        return okResponse();
      }
      await sendReply(env, message, route.reply_text);
    } else if (route.mode === "forward_email") {
      if (!route.email) {
        console.error(
          `Missing email in forward_email route for: ${message.to}`,
        );
        return okResponse();
      }
      const date = new Date(message.occurredAt);
      const friendlyDate = date.toLocaleString("en-US", {
        timeZone: "America/Chicago",
        timeZoneName: "short",
      });
      const mediaHtml = await processMedia(
        message.media,
        message.provider,
        env,
      );
      const templateHtml = await loadCustomTemplate(env, route.template);
      const email = buildForwardedEmail(
        env,
        route,
        message,
        friendlyDate,
        mediaHtml,
        templateHtml,
      );
      await sendMailgunEmail(env, route.email, email);
    } else {
      console.error(`Unsupported route mode: ${route.mode}`);
    }

    return okResponse();
  },
};
