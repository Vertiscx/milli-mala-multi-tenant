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

```bash
sed -e "s|{{NOTIFICATION_SUBJECT}}|$ZD_ACK_SUBJECT|g" \
    -e "s|{{NOTIFICATION_BODY}}|$ZD_ACK_BODY|g" \
    auto-reply-split-clone.json > /tmp/ack-trigger.json

curl -sS -u "$ZD_AUTH" -X POST \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/triggers.json" \
  -H 'Content-Type: application/json' \
  -d @/tmp/ack-trigger.json | jq '.trigger.id'
```

The acknowledgement copy is usually multi-line HTML, which `sed` handles badly.
Paste it into `/tmp/ack-trigger.json` in an editor instead, or splice it in with
`jq --rawfile`. Either way it must match the account's stock trigger exactly.

> **Copy the `Current user` condition from the account, do not trust ours.**
> The public conditions reference does not document the `Current user`
> condition; `role` is the field name observed in trigger exports. Before
> POSTing, read the account's own stock trigger and copy its condition object,
> changing only the value from `end_user` to `agent`:
>
> ```bash
> curl -sS -u "$ZD_AUTH" "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/triggers.json?page[size]=100" \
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

   Expect exactly one invocation for that ticket.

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
STRIP='del(.id, .created_at, .updated_at, .created_by_id, .updated_by_id,
           .position, .raw_title, .url)'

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
