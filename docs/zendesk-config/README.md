# Zendesk Configuration Artefacts

Reference for the account-side Zendesk objects the milli-mála email-inspection
module depends on: one webhook, one gateway trigger, and — optionally — one
cloned acknowledgement trigger, per Zendesk account.

## 1. What these files are

Zendesk keeps the live configuration in its own database. Nothing in Zendesk is
version-controlled, reviewable in a pull request, or diffable. The JSON files in
this directory are the **intended state** of every account: the exact request
bodies that create those objects, with every environment-specific value replaced
by a `{{TEMPLATE_VARIABLE}}`.

That makes them the artefact ZCONF-01 requires — a reviewable, committed
description of what is supposed to exist in each account — and it makes drift
detectable (section 6).

| File | Applied with | Purpose |
| --- | --- | --- |
| `email-events-webhook.json` | `POST /api/v2/webhooks` | The delivery target. Trigger-driven (`conditional_ticket_events`), unauthenticated at the HTTP layer — origin is proven by the Zendesk-minted HMAC signing secret. |
| `email-events-trigger.json` | `POST /api/v2/triggers.json` | ZCONF-01. Fires the webhook on every ticket creation except tickets already tagged `split_ticket`. |
| `auto-reply-split-clone.json` | `POST /api/v2/triggers.json` | **One option** for the acknowledgement outcome (section 5), not a prescription. |

> **This README is the artefact reference. `RUNBOOK.md` is the procedure.**
> For the full per-account install — credentials, CC-settings snapshot,
> support-address inventory, TO/CC re-verification, acknowledgement decision and
> sign-off — follow `RUNBOOK.md` in this directory. Read this file to understand
> *what* the artefacts are; read the runbook to *install an account*.

The artefacts are deliberately account-agnostic. There is no per-account
directory and no account subdomain anywhere in this repo — see section 7.

### Why the webhook has no authentication

`email-events-webhook.json` sets `"authentication": null` on purpose. The
gateway proves the origin of a delivery by verifying the Zendesk-minted HMAC
signing secret (install step 3), not by a static bearer token stored in webhook
config — a value that would sit in Zendesk's admin UI, readable by every admin
on the account, and would still not prove which account sent the request.

The same reasoning is why `X-Milli-Mala-Account` is **never** the account
selector; section 4 spells that out.

### API constraints these files obey

JSON carries no comments, so the constraints that shaped these files are
recorded here. All three were hit on a real install; a violation is rejected at
`POST` time with a generic `"Payload is invalid"` that names no field.

| Constraint | Applies to | Consequence of breaking it |
| --- | --- | --- |
| `description` ≤ **255** characters | webhooks | `POST` fails with `Webhook description must be between 1 and 255 characters` |
| `description` ≤ **512** characters | triggers | `POST` fails with `Description must not exceed 512 characters` |
| `custom_headers` is a JSON **object** (`{"Name": "value"}`) | webhooks | An array of `{name, value}` pairs is rejected as `Payload is invalid`, with no indication that the header field is at fault |

That is why the descriptions in these files are short pointers back to this
README rather than the full rationale. **Keep them short.** If a constraint has
to be explained, explain it here and reference the section — a description that
grows past the limit turns into an install-time failure on the next account,
long after whoever lengthened it has moved on.

Condition objects also come back from `POST` with an explicit `"operator": "is"`
added wherever the artefact omitted it (`update_type`, `role`,
`ticket_is_public`). The committed artefacts carry that operator explicitly so
the drift diff in section 6 stays empty on a fresh install.

### The `split_ticket` tag holds all of this up

Every ticket the gateway creates carries the `split_ticket` tag at creation time
(SPLT-02, Phase 10). That tag is what makes the gateway trigger's loop guard
possible, and it is the only handle any acknowledgement exception has to
distinguish a split from an ordinary ticket. Nothing here works without it — do
not weaken, rename or conditionally-apply the tag without revisiting this
directory and the runbook.

## 2. Template variables

Substituted at apply time, per account.

| Variable | Appears in | Value comes from | Environment-specific |
| --- | --- | --- | --- |
| `{{ENDPOINT}}` | `email-events-webhook.json` | The gateway's public `/v1/email-events` URL for the environment being configured (staging or production). | Yes |
| `{{ACCOUNT_KEY}}` | `email-events-webhook.json`, `email-events-trigger.json` | The account key from the gateway's registry — the same string as `<KEY>` in `EMAIL_<KEY>_*` env vars. See section 4. | Yes |
| `{{WEBHOOK_ID}}` | `email-events-trigger.json` | The `id` returned by the webhook `POST`. This is why the webhook is created first. | Yes |
| `{{NOTIFICATION_SUBJECT}}` | `auto-reply-split-clone.json` | Copied **verbatim** from that account's own stock "Notify requester and CCs of received request" trigger. | Yes |
| `{{NOTIFICATION_BODY}}` | `auto-reply-split-clone.json` | Same source as above. Do not invent citizen-facing copy. | Yes |

### The trap: `{{ticket.id}}` is not a template variable

The gateway trigger's payload is a JSON-encoded **string** containing two
double-brace tokens:

```json
"{\"ticket_id\": \"{{ticket.id}}\", \"account\": \"{{ACCOUNT_KEY}}\"}"
```

- `{{ACCOUNT_KEY}}` — ours. Substitute it at apply time.
- `{{ticket.id}}` — a **Zendesk placeholder**, expanded by Zendesk at delivery
  time. It must survive into the live trigger *verbatim*. Substituting it, or
  running a blanket `{{...}}` replacement over the file, silently breaks every
  delivery.

Substitute by name, never by pattern:

```bash
sed -e "s|{{ENDPOINT}}|$ZD_ENDPOINT|g" \
    -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" \
    -e "s|{{WEBHOOK_ID}}|$ZD_WEBHOOK_ID|g" \
    email-events-trigger.json > /tmp/trigger.json
```

## 3. Apply order

Order is forced by a real dependency: the trigger references the webhook's `id`,
which only exists after the webhook is created, and the signing secret only
exists once the webhook is fully created.

The applying credential is an **admin** API credential, used once at install.
It is **not** the runtime gateway credential — that one is documented in
`RUNBOOK.md` and lives in the deployment's secret store. Set up the shell first:

```bash
export ZD_SUBDOMAIN='<the account subdomain>'      # never committed
export ZD_AUTH='admin@example.org/token:<api-token>'
export ZD_ACCOUNT_KEY='<registry key for this account>'
export ZD_ENDPOINT='https://<gateway-host>/v1/email-events'
```

### Step 1 — create the webhook

```bash
sed -e "s|{{ENDPOINT}}|$ZD_ENDPOINT|g" \
    -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" \
    email-events-webhook.json > /tmp/webhook.json

curl -sS -u "$ZD_AUTH" -X POST \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/webhooks" \
  -H 'Content-Type: application/json' \
  -d @/tmp/webhook.json | tee /tmp/webhook-created.json | jq '.webhook.id'
```

Record the returned `id` — it is `{{WEBHOOK_ID}}` for the next step and belongs
in the account checklist.

```bash
export ZD_WEBHOOK_ID="$(jq -r '.webhook.id' /tmp/webhook-created.json)"
```

### Step 2 — read the signing secret

```bash
curl -sS -u "$ZD_AUTH" \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/webhooks/$ZD_WEBHOOK_ID/signing_secret" \
  | jq -r '.signing_secret.secret'
```

Provision the value straight into the deployment's secret store as
`EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET`. Do not write it down anywhere else — the
secret can be re-read from this endpoint at any time, so there is never a reason
to copy it into a document, a ticket or a chat message.

### Step 3 — create the gateway trigger

```bash
sed -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" \
    -e "s|{{WEBHOOK_ID}}|$ZD_WEBHOOK_ID|g" \
    email-events-trigger.json > /tmp/trigger.json

curl -sS -u "$ZD_AUTH" -X POST \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/triggers.json" \
  -H 'Content-Type: application/json' \
  -d @/tmp/trigger.json | jq '.trigger.id'
```

### Step 4 — configure the acknowledgement

This is runbook step 6, and the mechanism is the **operator's choice** — see
section 5. If the chosen route is "widen the received-request path", this
directory supplies the clone:

**Do not use `sed` for this one.** The acknowledgement copy is multi-line and
often HTML, and `sed` mangles both. Copy it out of the account's own stock
trigger and splice it in with `jq`, which quotes it correctly:

```bash
# $ZD_STOCK_ACK_ID is the account's stock "received request" trigger,
# found with the jq one-liner in the callout above.
SUBJ=$(jq -r ".triggers[] | select(.id == $ZD_STOCK_ACK_ID) | .actions[0].value[1]" /tmp/triggers.json)
jq -r ".triggers[] | select(.id == $ZD_STOCK_ACK_ID) | .actions[0].value[2]" /tmp/triggers.json > /tmp/ack-body.txt

jq --arg s "$SUBJ" --rawfile b /tmp/ack-body.txt \
   '.trigger.actions[0].value = ["requester_id", $s, ($b | rtrimstr("\n"))] | {trigger: .trigger}' \
   auto-reply-split-clone.json > /tmp/ack-trigger.json

curl -sS -u "$ZD_AUTH" -X POST \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/triggers.json" \
  -H 'Content-Type: application/json' \
  -d @/tmp/ack-trigger.json | jq '.trigger.id'
```

`--rawfile` reads the body as a literal string, so placeholders such as
`{{ticket.id}}` inside the copy survive untouched — the same trap as section 2,
in a place where the copy is citizen-facing and a mangled placeholder ships to a
real person. `rtrimstr("\n")` drops the newline `jq -r` adds on output; without
it the clone's body differs from the stock trigger's by a trailing blank line.

> **Copy the `Current user` condition from the account, do not trust ours.**
> The public conditions reference does not document the `Current user`
> condition; `role` is the field name observed in trigger exports. Before
> POSTing, read the account's own stock trigger and copy its condition object,
> changing only the value from `end_user` to `agent`:
>
> ```bash
> # -g stops curl parsing the [ ] in page[size] as a glob range
> curl -gsS -u "$ZD_AUTH" "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/triggers.json?page[size]=100" \
>   | jq '.triggers[] | select(.title | test("received request")) | .conditions.all'
> ```

## 4. Account key contract

**The literal in the trigger payload's `account` field is the same string as the
`<KEY>` in the gateway's `EMAIL_<KEY>_*` environment variables.** That identity
is the entire contract between this artefact and the running service. There is
no discovery, no fallback and no fuzzy match: the gateway looks the key up in
its registry, and if it is not there the delivery is rejected.

A mismatch produces **a 401 and no other symptom**. No ticket is created, no
split happens, nothing appears in the account beyond a failed invocation. If
installs "silently do nothing", check this first.

Note also what the key is *not*. The `X-Milli-Mala-Account` custom header on the
webhook is belt-and-braces context that travels alongside the payload literal —
it is **never** the account selector. Neither is `x-zendesk-account-id`. Anyone
can POST this endpoint with any header they like, so every claim of account
identity is attacker-controlled until the HMAC signature verifies against that
account's secret. An unresolvable or mismatched account fails closed with a
single neutral 401 that does not reveal whether the named account exists.

## 5. Verification

Do these on the account, after applying. All three ZCONF-01 checks are live
checks; there is no offline substitute.

1. **Positive — a real ticket fires the webhook.** Create or email in a real
   ticket, then:

   ```bash
   curl -sS -u "$ZD_AUTH" \
     "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/webhooks/$ZD_WEBHOOK_ID/invocations" \
     | jq '.invocations[0] | {status, created_at}'
   ```

   Expect exactly one invocation for that ticket — but note that this list
   carries **no ticket id**, so on an account with any live traffic it cannot
   tell you which entry was yours. `RUNBOOK.md` step 7b has the per-ticket
   version, which reads `request.payload` from each invocation's `attempts`.

2. **Follow-ups fire too.** Reply by email to a closed ticket, which creates a
   follow-up ticket carrying via "System - ticket follow-up" rather than mail.
   Run the same check. This is why the trigger is deliberately not
   channel-conditioned (SPLT-07) — a follow-up that is not inspected is a
   dropped inquiry.

3. **Negative — the loop guard holds.** Create a ticket already tagged
   `split_ticket` and confirm **zero** new invocations. If this test fires, the
   tag exemption is not live and every split will be split again.

4. **Acknowledgement — exactly one.** A split must produce the institution's
   normal new-request acknowledgement to the requester **exactly once**. Zero is
   an install failure and two is an install failure, whichever trigger
   configuration the account chose. Verify by counting mail in the requester's
   mailbox, not by reading trigger definitions. `RUNBOOK.md` carries the
   procedure; the three known-good configurations are:

   - **Accept the stock proactive trigger as-is.** "Notify requester of new
     proactive ticket" carries `Current user Is (agent)` and therefore already
     fires on API-created splits. Zero config change; the operator must read
     that trigger's wording and confirm it is acceptable to a citizen.
   - **Exclude splits from the proactive trigger, then apply the clone.** Add
     `Tags | Contains none of the following | split_ticket` to the account's
     proactive trigger, then apply `auto-reply-split-clone.json`. The proactive
     trigger is an account-owned object, so that one condition is applied by
     hand — it is documented here as prose, never as a fourth JSON file.
   - **Exclude splits from the proactive trigger, then use a dedicated split
     notification** with wording written for the multi-recipient case.

   Applying the clone **without** excluding splits from the proactive trigger
   sends two emails. That is the most likely way to fail this check.

   The rationale, for anyone tempted to suppress the notification: someone who
   emails several institutions at once should get the same acknowledgement from
   each that they would have received had they emailed each one separately. If
   the volume bothers a sender, the remedy is for them not to email several
   institutions. The gateway never composes an acknowledgement itself — its
   responsibility ends at making the split look like a normal inbound ticket.

> **Do not use `POST /api/v2/webhooks/test` as install verification.**
> That endpoint signs its request with Zendesk's public, static test secret. It
> proves the gateway is reachable and nothing whatsoever about real signature
> verification — a gateway with the wrong secret provisioned passes it happily.

## 6. Drift check

Zendesk config can be edited in the Admin Center by anyone with admin rights, at
any time, with no record in this repo. The drift check is how anyone proves the
live config still matches what was reviewed.

Fetch both objects, strip the server-assigned fields, and diff against the
committed artefact with this account's values substituted:

```bash
# Server-assigned fields, plus any key the API simply omits when it is null
# (`authentication` is the one that matters — see the note below).
STRIP='del(.id, .created_at, .updated_at, .created_by, .created_by_id,
           .updated_by_id, .position, .raw_title, .url, .category_id,
           .default) | with_entries(select(.value != null))'

# Webhook
curl -sS -u "$ZD_AUTH" "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/webhooks/$ZD_WEBHOOK_ID" \
  | jq -S ".webhook | $STRIP" > /tmp/live-webhook.json

sed -e "s|{{ENDPOINT}}|$ZD_ENDPOINT|g" -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" \
    email-events-webhook.json | jq -S ".webhook | $STRIP" > /tmp/want-webhook.json

diff -u /tmp/want-webhook.json /tmp/live-webhook.json

# Gateway trigger
curl -sS -u "$ZD_AUTH" "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/triggers/$ZD_TRIGGER_ID.json" \
  | jq -S ".trigger | $STRIP" > /tmp/live-trigger.json

sed -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" -e "s|{{WEBHOOK_ID}}|$ZD_WEBHOOK_ID|g" \
    email-events-trigger.json | jq -S ".trigger | $STRIP" > /tmp/want-trigger.json

diff -u /tmp/want-trigger.json /tmp/live-trigger.json
```

Three of those deletions are not obvious, and every one of them was a
false-positive hunk on a real install:

- `created_by` — the **webhook** API returns `created_by`, not the
  `created_by_id` the ticket-shaped endpoints use. Stripping only
  `created_by_id` leaves it in the diff.
- `category_id` and `default` — the **trigger** API assigns both on create.
  They describe where the trigger sits in the Admin Center, not what it does.
- `with_entries(select(.value != null))` — `email-events-webhook.json` sets
  `"authentication": null` deliberately, to state that the webhook has no
  HTTP-layer authentication. Zendesk stores that as "no authentication" and
  **omits the key entirely** on read, so without the null-drop the artefact's
  own documentation of intent shows up as drift.

Empty diffs mean live config matches the reviewed artefact. Any hunk touching
`conditions.all` is serious: the `current_tags not_includes split_ticket`
condition is the loop guard, and losing it produces unbounded fan-out with no
error anywhere.

Run this immediately after install (a GET-after-POST diff also catches API-side
normalisation of the condition operators), and again whenever a split
misbehaves. It is manual today. It is an obvious candidate for a `scripts/`
helper later — that helper is deliberately **not** built in this phase; three
accounts and two objects do not justify it yet.

## 7. Secret hygiene

- **Never** paste a signing secret or an API token into a ticket, a pull
  request, an issue, a chat message, or any file in this repo. The signing
  secret can be re-read from `GET /api/v2/webhooks/{id}/signing_secret` (or the
  Admin Center "Reveal secret" control) whenever it is needed, so copying it is
  never necessary. It is deliberately **not** returned by
  `GET /api/v2/webhooks`, which is what makes exporting a webhook safe.
- **Never** commit a concrete account subdomain. Every URL example above uses
  `$ZD_SUBDOMAIN`, and the accounts themselves are referred to by role — "the
  reference sandbox account", "the production account" — rather than by label.
  A subdomain reveals which Zendesk instance an institution runs and is a
  ready-made phishing target, which is exactly why `src/tenants.config.ts` keeps
  subdomains in environment variables rather than in code. The same rule applies
  to these documents.
- **Never** commit a real account key, gateway hostname, webhook id or trigger
  id. Those belong in the per-account checklist in `RUNBOOK.md`'s records, kept
  outside this repo.
- Rotating the signing secret (`POST /api/v2/webhooks/{id}/signing_secret/reset`)
  has **no overlap window** — the new secret applies to new deliveries
  immediately, and deliveries signed with the old one are answered 401.
  Zendesk does not retry a 401, so those events are lost. Rotate in a quiet
  window and sweep for unsplit tickets afterwards. `RUNBOOK.md` carries the
  procedure.
