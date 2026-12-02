# Text to Email

A Cloudflare Worker that receives inbound SMS/MMS from Telnyx **or** Twilio and
forwards each message to an email via Mailgun, or auto-replies to the sender via
the carrier that delivered it. Numbers can be split across the two carriers —
each number's webhook URL selects which carrier handles it.

## Prerequisites

- A Telnyx account and/or a Twilio account, each with an active SMS-capable
  phone number pointed at this Worker (see Webhook URLs below).
- A Mailgun account with a verified domain and API key for sending emails.
- A Cloudflare account to deploy the Worker.

## Webhook URLs

Point each carrier's inbound webhook at its own path:

| Carrier | Webhook URL                       |
| ------- | --------------------------------- |
| Telnyx  | `https://<worker>/telnyx`          |
| Twilio  | `https://<worker>/twilio`         |

## Environment variables

Set these as Worker secrets (or in `.dev.vars` for local dev, copied from
`.dev.vars.example`).

| Variable            | Used by                          |
| ------------------- | -------------------------------- |
| `MAILGUN_API_KEY`   | Mailgun email send (both carriers) |
| `MAILGUN_DOMAIN`    | Mailgun email send               |
| `FROM_EMAIL`        | Mailgun email send               |
| `TELNYX_API_KEY`      | Telnyx auto-replies              |
| `TELNYX_PUBLIC_KEY` | Telnyx webhook signature validation |
| `TWILIO_ACCOUNT_SID` | Twilio (auto-replies + media fetch) |
| `TWILIO_API_KEY_SID`  | Twilio (auto-replies + media fetch) |
| `TWILIO_API_KEY_SECRET` | Twilio (auto-replies + media fetch) |
| `TWILIO_AUTH_TOKEN` | Twilio webhook signature validation |

The Twilio variables are required when you have numbers on Twilio that use
`auto_reply` routes, and also when a `forward_email` route may receive MMS
images: Twilio media URLs require HTTP Basic auth, so the Worker needs the
Twilio credentials to fetch and attach incoming images. Telnyx media URLs are
publicly accessible, so no carrier credentials are needed to forward images
from Telnyx.

Twilio API calls (media fetch + replies) authenticate with an **API Key**
(SID + secret), not the account Auth Token, so the credential can be a
Restricted API Key scoped to only what this Worker needs: read the Messaging
Media subresource (image forwarding) and, if you also use `auto_reply` routes,
create/send Messages. Create a Restricted key in the Twilio Console under
Develop → Tools → API keys & tokens, granting the Messaging read permission
(for media) and the Messaging send permission (only if using `auto_reply`).

## Webhook signature validation

The Worker verifies that each inbound webhook genuinely came from the carrier
before acting on it, preventing forged requests from triggering unwanted email
or paid auto-replies. Validation is enabled by setting the carrier's
verification secret; if the secret is unset, validation is skipped (the request
is processed unchecked) so the Worker keeps working during a gradual rollout —
**set both to be protected.**

- **Telnyx** signs webhooks with Ed25519 public-key cryptography. The signature
  covers `<timestamp>|<rawBody>`. Verification uses only Telnyx's **public
  key** (Mission Control Portal → Account Settings → Keys & Credentials →
  Public Key sub-tab), stored as `TELNYX_PUBLIC_KEY` — a public key can only
  verify, never sign, so leaking it is harmless.
- **Twilio** signs webhooks with HMAC-SHA1 using the account **Auth Token** as
  the key, sent in the `X-Twilio-Signature` header. The Auth Token is required
  here specifically because Twilio signs with it — an API Key secret can't
  validate Twilio signatures. Store it as `TWILIO_AUTH_TOKEN`.

  The Auth Token is used **only** for this in-memory HMAC comparison and is
  never sent on any outbound request; the API Key handles all outbound Twilio
  API calls. This keeps the Auth Token off the network while still allowing
  signature validation. Note the residual risk: unlike the API Key, the Auth
  Token grants full account access if the Worker secret store is compromised.
  The mitigation is that it never leaves the Worker as an outbound credential —
  it stays in memory for the HMAC computation only.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Javis-Industries/telnyx-text-to-email)

## First-time setup

The deploy button provisions the Worker, but a few account-specific things
must be configured before it works. Follow in order:

1. **Deploy** — click the button above, connect your Cloudflare account, and
   deploy. This creates the Worker but it won't function until the steps below.

2. **Create + bind the KV namespace** — the Worker routes inbound messages
   through a Workers KV namespace. The `wrangler.jsonc` intentionally does not
   declare it (a namespace id is account-specific and would break the deploy
   button for others). In the Cloudflare dashboard: Workers & Pages → KV →
   Create namespace (any name). Then bind it to your Worker under the Worker's
   Settings → Bindings → Add → KV Namespace, using the variable name
   `NUMBER_TO_EMAIL`. Dashboard bindings persist across `wrangler deploy`.

3. **Set the secrets** — under the Worker's Settings → Variables and Secrets,
   add the variables from the table above. At minimum: the Mailgun triple
   (`MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `FROM_EMAIL`). Add the Telnyx and/or
   Twilio credentials for whichever carriers you use, including
   `TELNYX_PUBLIC_KEY` / `TWILIO_AUTH_TOKEN` for webhook signature validation
   (see that section — strongly recommended).

4. **Point your carrier webhooks** — in each carrier's console, set the inbound
   webhook URL to `https://<worker>.<your-subdomain>.workers.dev/telnyx` (or
   `/twilio`).

5. **Add routes** — put a KV entry under the key `route:<E.164>` (e.g.
   `route:+11234567890`) for each number, with a JSON value selecting
   `forward_email` or `auto_reply` (see "Mapping Numbers to Email" below).

## Mapping Numbers to Email

Phone numbers and emails are mapped in [Workers KV](https://developers.cloudflare.com/kv/).
Each inbound message is looked up by its destination number (the number that
received the SMS/MMS) under the key `route:<E.164>`, e.g. `route:+11234567890`.
The route value is JSON describing what to do with messages to that number.

Two route modes are supported:

| Mode             | Value                                            | Behavior                                                                 |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------ |
| `forward_email`  | `{"mode":"forward_email","email":"jdoe@acme.com"}`| Forward the message (with any MMS images) to `email` via Mailgun.         |
| `auto_reply`     | `{"mode":"auto_reply","reply_text":"Thanks!"}`    | Reply to the sender with `reply_text` via the carrier that delivered it. |

A `forward_email` route with only `email` uses the built-in layout: a short
HTML note with the sender, the time, the message, and any images. The subject
is `New SMS from <sender>` and the From name is `SMS Alerts`.

## Customizing the forwarded email

Branding is optional and lives in the same KV namespace. Add any of these
fields to a `forward_email` route:

| Field       | What it changes                                                                 |
| ----------- | ------------------------------------------------------------------------------- |
| `template`  | Id of an HTML fragment stored at `template:<id>`. Shared by any route that names it. |
| `subject`   | Subject line. May include placeholders.                                        |
| `from_name` | Display name on the From header. The address stays `FROM_EMAIL`.               |

```json
{"mode":"forward_email","email":"jdoe@acme.com","template":"javis","subject":"SMS for Javis from {{from}}","from_name":"Javis Industries"}
```

The `template:javis` value is the HTML fragment itself, not JSON:

```html
<p><img src="https://cdn.example/logo.png" alt="Javis Industries" width="160"></p>
<h2>New SMS received</h2>
<p><strong>From:</strong> {{from}}</p>
<p><strong>Received at:</strong> {{received_at}}</p>
<p>{{text}}</p>
{{media}}
<p>Questions about this message? Email support@example.com.</p>
```

Placeholders:

| Token             | Inserts                                              |
| ----------------- | ---------------------------------------------------- |
| `{{from}}`        | Sender number                                        |
| `{{to}}`          | Your number                                          |
| `{{received_at}}` | Timestamp in America/Chicago                         |
| `{{text}}`        | SMS body                                             |
| `{{media}}`       | MMS images, or nothing when the message has none    |

`{{from}}`, `{{to}}`, `{{received_at}}`, and `{{text}}` are HTML-escaped.
`{{media}}` is HTML produced by the Worker. A logo or support sentence is
ordinary static HTML in the fragment, so it is the same on every message.

Template ids are 1–64 characters: letters, digits, `_`, and `-`. The fragment
is limited to 50,000 characters. `<script>`, iframes, `<link>`, `<meta>`,
`<base>`, `javascript:` URLs, `@import`, and inline event handlers are
rejected. If the id is unknown, the fragment is missing, or those checks fail,
the Worker logs the reason and sends the built-in layout instead. `subject`
and `from_name` are checked on their own: a bad value falls back to the
built-in subject or `SMS Alerts`, and a valid one still applies when the
HTML template falls back.

The plain-text part of a custom email is the template with tags removed, so
the support line is included there too. Routes that do not set `template`
keep the original plain-text body.

Email forwarding is carrier-independent (Mailgun only). Auto-replies are sent
back through the carrier that delivered the inbound message — the receiving
number's webhook path (`/` or `/telnyx` for Telnyx, `/twilio` for Twilio) selects
which carrier sends the reply, so no route-level carrier config is needed.

| Key                  | Value                                                |
| -------------------- | ---------------------------------------------------- |
| `route:+11234567890` | `{"mode":"forward_email","email":"jdoe@acme.com"}`   |
| `route:+18005551212` | `{"mode":"auto_reply","reply_text":"Leave a message"}`|
| `template:javis`     | HTML fragment referenced by `"template":"javis"`     |
