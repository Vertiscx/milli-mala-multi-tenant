# Zendesk Account Install Runbook

Per-account procedure for installing the milli-mála email-inspection module on
one Zendesk account, and the credential documentation that goes with it.

`README.md` in this directory is the **artefact reference** — what the committed
JSON files are and what each template variable means. This file is the
**procedure** — what an operator does, in order, and what they record afterwards.

## Table of Contents

- [Scope and prerequisites](#scope-and-prerequisites)
- [Step 1 — Choose the account key](#step-1--choose-the-account-key)
- [Step 2 — Create the webhook](#step-2--create-the-webhook)
- [Step 3 — Read the signing secret](#step-3--read-the-signing-secret)
- [Step 4 — Create the gateway trigger](#step-4--create-the-gateway-trigger)
- [Step 5 — Position the trigger](#step-5--position-the-trigger)
- [Step 6 — Configure the acknowledgement](#step-6--configure-the-acknowledgement)
- [Step 7 — Verify the install](#step-7--verify-the-install)
- [Step 8 — Run the per-account checklist](#step-8--run-the-per-account-checklist)
- [Drift check](#drift-check)

## Scope and prerequisites

**What this installs, per Zendesk account:**

| Object | Created by | Recorded as |
| --- | --- | --- |
| One webhook (`conditional_ticket_events`) | Step 2 | `webhook_id` |
| One signing secret (Zendesk-minted, per webhook) | Step 3 | provisioned, never written down |
| One gateway trigger | Step 4 | `gateway_trigger_id` |
| One acknowledgement configuration (A, B or C) | Step 6 | `ack_configuration`, `ack_trigger_id` |
| One API token | Credentials section | owner name + mint date |
| Four environment variables | Credentials section | names in PRs, values via the secure channel |

**Access required:**

- Zendesk **admin** on the target account, for steps 1–8.
- Whoever provisions ECS secrets for the deployment — the signing secret from
  step 3 and the API token both need to reach them.
- A test end-user mailbox you can read, for step 7's acknowledgement test.

Zendesk admin access is needed **only at install**. The credential the running
gateway uses is a separate, long-lived API token documented in the
[Credentials](#credentials-api-token-and-its-owner) section below; it is not the
admin credential you use here.

Set up the shell once. Nothing here is committed:

```bash
export ZD_ADMIN_SUBDOMAIN='<the account subdomain>'
export ZD_AUTH="admin@example.org/token:<api-token>"
export ZD_ACCOUNT_KEY='<the account key from step 1>'
export ZD_ENDPOINT='https://<gateway-host>/v1/email-events'
```

## Step 1 — Choose the account key

Pick a lowercase, stable, human-meaningful key for this Zendesk account. It is
used **verbatim in three places**, and all three must agree:

1. The gateway trigger payload's `account` field (`{{ACCOUNT_KEY}}` in
   `email-events-trigger.json`).
2. The webhook's `X-Milli-Mala-Account` header (`{{ACCOUNT_KEY}}` in
   `email-events-webhook.json`).
3. The `<KEY>` segment of the gateway's `EMAIL_<KEY>_*` environment variables,
   in upper-snake form (`vinnueftirlit` → `EMAIL_VINNUEFTIRLIT_ZENDESK_SUBDOMAIN`).

> **A mismatch surfaces only as a 401, with no other symptom.** No ticket is
> created, no split happens, nothing appears in the account beyond a failed
> webhook invocation. The gateway deliberately does not say *which* account it
> failed to resolve — that would be an account oracle. If an install "silently
> does nothing", check the key in all three places first.

The key is chosen once and never changed: changing it means editing the trigger,
the webhook and the deployment's environment in the same window.

Record:

```
account_key: <the key>
```

## Step 2 — Create the webhook

Substitute `{{ENDPOINT}}` and `{{ACCOUNT_KEY}}` into `email-events-webhook.json`
and POST it. Substitute **by name, never by pattern** — a blanket `{{...}}`
replacement would destroy the Zendesk placeholder in the trigger artefact (see
README §2).

```bash
sed -e "s|{{ENDPOINT}}|$ZD_ENDPOINT|g" \
    -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" \
    email-events-webhook.json > /tmp/webhook.json

curl -sS -u "$ZD_AUTH" -X POST \
  "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/webhooks" \
  -H 'Content-Type: application/json' \
  -d @/tmp/webhook.json | tee /tmp/webhook-created.json | jq '.webhook.id'

export ZD_WEBHOOK_ID="$(jq -r '.webhook.id' /tmp/webhook-created.json)"
```

Record:

```
webhook_id: <id>
```

## Step 3 — Read the signing secret

The signing secret is **per webhook** and only exists once the webhook fully
exists — which is why the webhook is created before anything else.

```bash
curl -sS -u "$ZD_AUTH" \
  "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/webhooks/$ZD_WEBHOOK_ID/signing_secret" \
  | jq -r '.signing_secret.secret'
```

The same value is available in Admin Center → Apps and integrations → Webhooks →
the webhook → **Reveal secret**.

> **Hand this value straight to whoever provisions the ECS secret, and nowhere
> else.** Never paste a signing secret into a ticket, a pull request, a chat
> message, a commit, or anything under `.planning/`. It can be re-read from this
> endpoint at any time, so there is never a reason to copy it into a document.
> It is deliberately not returned by `GET /api/v2/webhooks`, which is what makes
> exporting a webhook definition safe.

It is provisioned as `EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET` — see
[Environment variables](#environment-variables).

## Step 4 — Create the gateway trigger

Substitute `{{WEBHOOK_ID}}` and `{{ACCOUNT_KEY}}` into
`email-events-trigger.json` and POST it.

```bash
sed -e "s|{{ACCOUNT_KEY}}|$ZD_ACCOUNT_KEY|g" \
    -e "s|{{WEBHOOK_ID}}|$ZD_WEBHOOK_ID|g" \
    email-events-trigger.json > /tmp/trigger.json

curl -sS -u "$ZD_AUTH" -X POST \
  "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/triggers.json" \
  -H 'Content-Type: application/json' \
  -d @/tmp/trigger.json | tee /tmp/trigger-created.json | jq '.trigger.id'

export ZD_TRIGGER_ID="$(jq -r '.trigger.id' /tmp/trigger-created.json)"
```

Record:

```
gateway_trigger_id: <id>
```

**Then immediately GET it back and diff it** against the substituted artefact,
using the `jq` filter in README §6 (Drift check). Run the trigger half of that
diff now, before doing anything else.

The round-trip was probe-confirmed on the reference sandbox account on
2026-07-27: `current_tags not_includes split_ticket` and the webhook JSON body
containing `{{ticket.id}}` both survive POST→GET verbatim, with no operator
normalisation and no placeholder expansion. So this diff is a **regression
check**, not an open question.

It is still mandatory on every account. The loop guard is the one condition whose
loss is silent: a gateway trigger without `current_tags not_includes
split_ticket` fires on the gateway's own splits, and every split is split again,
with no error raised anywhere.

## Step 5 — Position the trigger

Put the gateway trigger **last** in the account's create-time trigger set, so it
sees the ticket's final tag state.

```bash
curl -sS -u "$ZD_AUTH" \
  "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/triggers.json?active=true&page[size]=100" \
  | jq -r '.triggers[] | select(.conditions.all[]?.field == "update_type" and .conditions.all[]?.value == "Create")
           | "\(.position)\t\(.id)\t\(.title)"' | sort -n
```

Reposition via Admin Center → Objects and rules → Business rules → Triggers, or
`PUT /api/v2/triggers/reorder.json`.

Then review that list for **any create-time trigger that removes tags**:

```bash
curl -sS -u "$ZD_AUTH" \
  "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/triggers.json?active=true&page[size]=100" \
  | jq -r '.triggers[] | select(.actions[]?.field == "remove_tags" or .actions[]?.field == "set_tags")
           | "\(.id)\t\(.title)\t\(.actions | map(select(.field=="remove_tags" or .field=="set_tags")))"'
```

`set_tags` **replaces** the whole tag list, so it removes tags too. A create-time
trigger that strips `split_ticket` defeats the loop-guard exemption and every
acknowledgement exception in step 6 at the same time. Record what you find in the
checklist; if one exists, it must be narrowed before this account goes live.

Record:

```
gateway_trigger_position: <position>
runs_after_gateway_trigger: <none | list>
```

## Step 6 — Configure the acknowledgement

### The requirement

**Every split ticket must acknowledge its requester exactly as a directly-emailed
ticket would — exactly once.**

A citizen who emails several institutions at once should receive the same
acknowledgement from each institution that they would have received had they
emailed each one separately. That is the whole rationale, and it is the reason
suppression is not on the table: if the volume of acknowledgements bothers a
sender, the remedy is for them not to email several institutions at once.

- **Zero acknowledgements is an install failure.**
- **Two acknowledgements is an install failure.**

Step 7's positive test in a real mailbox — not the trigger configuration you
chose — is what proves this account is correct.

### Why an exception is needed at all

Probe-confirmed on the reference sandbox account, 2026-07-27 (tickets 169 and
170). Do not re-derive this:

- The stock **"Notify requester and CCs of received request"** trigger requires
  `Current user Is (end user)`. API-created splits are authored by the
  authenticating agent, so this trigger can **never** match a split.
- This is not a defect in how the split is built. `requester_id`, `submitter_id`
  and the first comment's `author_id` are all verified set to the original end
  user. Only `Current user` remains the API user, because it is bound to whoever
  authenticates. Setting `submitter_id` has no effect on it (ticket 170).
- Meanwhile the stock **"Notify requester of new proactive ticket"** trigger
  carries `Current user Is (agent)` and therefore **already fires on splits**
  (confirmed, ticket 169). The account already has one acknowledgement path live
  before you touch anything — so adding a second path without closing the first
  sends two emails.

The condition object for `Current user` is
`{"field": "role", "operator": "is", "value": "end_user"}` on the stock
received-request trigger — confirmed by a live export of that trigger from the
reference sandbox account — so the agent-side form is
`{"field": "role", "operator": "is", "value": "agent"}`. That field name is not
in Zendesk's public conditions reference, so the robust path remains the one in
README §4: read the account's own stock trigger and copy its condition object,
changing only `end_user` to `agent`.

### Three complete configurations — choose one, apply all of it

Each of the following is a **whole, sufficient answer** that lands on exactly one
acknowledgement. They are **not** a menu of edits to mix. Half of B, or half of
C, produces either silence or two emails — that is precisely how an account ends
up failing step 7.

**Configuration A — accept the proactive trigger as it stands.**

Change nothing. "Notify requester of new proactive ticket" already fires on
splits, so the outcome is already met. This is the cheapest option, and it is
valid **only** if the operator has read the wording a citizen would actually
receive under that trigger and judged it acceptable as an acknowledgement of an
emailed inquiry. Record that judgement, with the wording reviewed.

**Configuration B — proactive excluded, received-request path widened.**

Both halves are required:

1. Add `Tags | Contains none of the following | split_ticket` to the stock
   "Notify requester of new proactive ticket" trigger. That trigger is an
   account-owned object, so this one condition is applied by hand in the Admin
   Center — it is documented here as prose, never as a committed JSON file.
2. Install the received-request path for splits: apply
   `auto-reply-split-clone.json` (copy the account's own stock received-request
   subject and body **verbatim** into `{{NOTIFICATION_SUBJECT}}` and
   `{{NOTIFICATION_BODY}}`; conditions are `Tags contains split_ticket` +
   `Current user is (agent)`), **or** widen the account's existing
   received-request trigger to the same effect.

The exclusion alone silences splits entirely. The clone alone sends two emails.

**Configuration C — proactive excluded, dedicated split notification.**

Both halves are required:

1. The same `Tags | Contains none of the following | split_ticket` exclusion on
   the proactive trigger.
2. A notification trigger whose wording is written specifically for the
   multi-recipient case, if the institution wants one.

Same rule: both halves, or the outcome is wrong.

### Record the decision

```
ack_configuration: <A | B | C>
ack_trigger_id: <id of the trigger that produced the acknowledgement>
ack_rationale: <why this account took this option>
```

### What survives every option

- **All three key off the `split_ticket` tag.** SPLT-02 (Phase 10) guarantees
  every split carries that tag at creation time. The tag is the seam this entire
  step depends on, and the same seam the gateway trigger's loop guard uses —
  nobody may weaken, rename or conditionally apply it without revisiting this
  runbook and README.
- **The gateway never composes or sends an acknowledgement.** The notification
  comes from the account's own Zendesk trigger. Our responsibility ends at making
  the split look like a normal inbound email ticket so that trigger fires.
- **Step 7 proves it, not the configuration.** Count mail in a real mailbox.

> **OAuth note — a migration opportunity, not an option today.** Impersonation
> would make splits author as the end user and remove this step entirely, but
> `X-On-Behalf-Of` returns HTTP 400 under API-token auth (probe 4, 2026-07-27).
> Revisit this step at the OAuth migration; it is unavailable in v3.0.

## Step 7 — Verify the install

Four live checks. There is no offline substitute for any of them.

### 7a — Acknowledgement positive test (exactly once)

1. Create a split-shaped ticket on this account: tagged `split_ticket`, a
   **public** first comment, `requester_id` set to a test end user whose mailbox
   you can read, created via the API as the authenticating agent (this is what
   makes `Current user` an agent, exactly as a real split does).
2. Open the ticket's **Events** view in the agent interface and read which
   notification triggers fired.
3. Check the test end user's inbox.

**Exactly one acknowledgement email is a PASS. Zero is a FAIL. Two is a FAIL.**
On a failure, go back to step 6 — a failure here almost always means half of
configuration B or C was applied.

Record which trigger produced the email. Trigger conditions can be brand-scoped,
so an account with five brands is five checks and five PASSes.

### 7b — Positive: a real ticket fires the webhook

Email in or create a normal ticket, then:

```bash
curl -sS -u "$ZD_AUTH" \
  "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/webhooks/$ZD_WEBHOOK_ID/invocations" \
  | jq '.invocations[0] | {status, created_at}'
```

Expect exactly one invocation for that ticket.

### 7c — Positive: follow-ups fire too

Reply by email to a **closed** ticket. That creates a follow-up ticket whose via
channel is "System - ticket follow-up" rather than mail. Run the same
`invocations` check and expect an invocation. The gateway trigger is deliberately
not channel-conditioned (SPLT-07): a follow-up that is not inspected is a dropped
inquiry.

### 7d — Negative: the loop guard holds

Create a ticket already tagged `split_ticket` and confirm **zero** new
invocations via the same `invocations` endpoint. If this fires, the tag exemption
is not live and every split will be split again.

> **Do not use `POST /api/v2/webhooks/test` as install verification.** It is the
> obvious thing to reach for at exactly this point, and it proves nothing that
> matters: it signs its request with Zendesk's public, static test secret, so it
> demonstrates the gateway is reachable and says nothing whatsoever about real
> signature verification. A gateway with the wrong secret provisioned passes it
> happily.

## Step 8 — Run the per-account checklist

Fill a copy of `ACCOUNT-CHECKLIST-template.md` for this account. It captures the
account-specific facts the gateway's behaviour actually depends on: the CC and
follower settings, the blocklist contents, the real `email_ccs` shape, the
support-address inventory, per-brand acknowledgement PASS/FAIL, tag-mutating
triggers, rate limits, sharing agreements, `external_id` availability, and the
recorded ids from steps 1–6.

**The filled copy is not committed.** It carries subdomains, ids, settings and
owner names, so it is kept outside this repo — for this project, under the
git-excluded `.planning/phases/08-zendesk-configuration-runbook/accounts/`
directory. See the checklist template's own header for the rule; it never
contains a secret value, only the fact that a secret was provisioned and when.

An account is not installed until its checklist is filled and every PASS/FAIL
line reads PASS.

## Drift check

Zendesk config can be edited in the Admin Center by anyone with admin rights, at
any time, with no record in this repo. README §6 carries the copy-pasteable
`curl` + `jq` diff for both the webhook and the gateway trigger.

Run it:

- **immediately after install** (the GET-after-POST diff in step 4),
- **before each ship window**,
- **after any Zendesk admin change** to triggers or to CC and follower settings,
- **whenever a split misbehaves**.

Any diff hunk touching `conditions.all` is serious: losing
`current_tags not_includes split_ticket` produces unbounded fan-out with no error
anywhere.

---

# Credentials, storage and rotation

Everything below is about the **runtime** credential the gateway uses, not the
admin credential used once during the install steps above.

## Credentials: API token and its owner

A Zendesk API token **has no scopes**. It inherits the full permissions of the
user whose email address is paired with it. There is no restricted role and no
dedicated service user in this deployment: the token belongs to a named admin,
so the gateway's runtime credential carries admin permissions.

This is an **accepted, recorded risk**, not an oversight. The rationale: the
gateway is an internal Digital Iceland deployment, access to the service and its
secret store is admin-only, and Zendesk offers no token-scoping mechanism to use
instead. It is written down here so nobody re-derives the analysis or "fixes" it
with a mechanism Zendesk does not have.

Two consequences follow, and both are operational:

- **The checklist records who owns the token, per account.** Rotation and
  offboarding both depend on that name. A token whose owner has left is a live
  admin credential nobody is responsible for.
- **The grant is already known if scoping ever arrives.** The gateway's runtime
  calls are exactly:

  | Call | Used for |
  | --- | --- |
  | `GET /api/v2/tickets/{id}/audits` | reading the original email's TO/CC via `email_ccs` |
  | `POST /api/v2/tickets.json` | creating the split ticket |
  | `PUT /api/v2/tickets/{id}.json` | tagging and linking the source ticket |
  | `POST /api/v2/uploads.json` | re-uploading attachments onto the split |
  | `GET /api/v2/recipient_addresses` | mapping support addresses to brands |

  None of those needs admin. When OAuth becomes available, that list is the
  grant to request.

### How values travel

**Code and variable NAMES travel in pull requests. Variable VALUES are delivered
to Digital Iceland devops via the established secure channel — never committed,
never emailed, never pasted into tickets.** This applies to the API token, the
signing secret, and the account subdomain alike.

## Dated deadlines

Zendesk is retiring API-token authentication. These are calendar facts, not
background:

| Date | What happens |
| --- | --- |
| 2026-07-28 | Tokens unused for 30 days auto-deactivate (and are deleted 60 days later). Accounts **created on or after** this date cannot use API tokens at all. |
| **2026-10-27** | **Existing accounts can no longer create new API tokens.** Every account this gateway will ever serve must have its token minted before this date. |
| 2027-04-30 | All remaining API tokens are permanently deactivated. OAuth migration is mandatory by then. |

Two consequences, spelled out:

1. **Mint close to go-live, but before 2026-10-27.** After that date the option
   is gone for accounts that do not already hold a token — including accounts
   added to the gateway later. If an institution is even a candidate, mint its
   token before the deadline.
2. **Run a scheduled liveness check** so a token provisioned ahead of go-live is
   not auto-deactivated by the 30-day inactivity rule before it is ever used:

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' \
     -u "$EMAIL_ACCT_AUTH" \
     "https://$EMAIL_ACCT_SUBDOMAIN.zendesk.com/api/v2/users/me.json"
   ```

   Expect `200`. Anything else means the runtime credential is not usable, and
   the gateway will fail every split on that account. Schedule it weekly, per
   account, for the whole window between minting and go-live — and keep it
   running afterwards as a cheap credential health check.

> **The OAuth migration is not a drop-in string swap.** OAuth's API-created
> token path caps `expires_in` at 48 hours and requires refresh handling, so the
> migration adds a token lifecycle the gateway does not have today. Budget it as
> work, not as a config change.

## Environment variables

The email-inspection module is **account-keyed**, following the same
`<SCOPE>_ZENDESK_*` convention as the brand-scoped tenants in
`src/tenants.config.ts`. `<KEY>` is the upper-snake form of the account key from
step 1 (`vinnueftirlit` → `VINNUEFTIRLIT`).

| Variable | Required | Secret | Value comes from |
| --- | --- | --- | --- |
| `EMAIL_ACCOUNTS` | yes | no | Comma-separated roster of account keys the module serves. One entry per installed account (step 1). |
| `EMAIL_<KEY>_ZENDESK_SUBDOMAIN` | yes | no (but never committed) | The account's Zendesk subdomain. |
| `EMAIL_<KEY>_ZENDESK_EMAIL` | yes | no (but never committed) | The token owner's Zendesk address. The `/token` suffix is added in code — do not include it in the value. |
| `EMAIL_<KEY>_ZENDESK_API_TOKEN` | yes | **yes** | The API token minted for that owner (see the deadlines above). |
| `EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET` | yes | **yes** | Zendesk-minted, read in install step 3 from `GET /api/v2/webhooks/{id}/signing_secret`. |

> **These are separate from the brand-scoped tenant variables in
> `src/tenants.config.ts`.** Never reuse a tenant's Zendesk credential for the
> email service, or vice versa. They have different owners, different rotation
> cadences, and different blast radii — a shared credential means rotating one
> silently breaks the other.

Adding an account is: append its key to `EMAIL_ACCOUNTS`, provision its four
variables, restart. No code change.

## Storage

- Both secrets are provisioned as **ECS secrets** by DevOps.
- Never committed. Never placed in a `.env` file inside the repo. Never written
  into `.planning/`. Never included in a pull request in any form.
- Neither secret exists in git in any form, in any branch, at any point in
  history. If one ever lands there, treat it as disclosed: rotate immediately
  using the procedures below, then clean up.

## Rotation

### Rotating the signing secret

> **HAZARD — there is no overlap window.** The new secret applies to new
> requests from the moment of the reset. Deliveries signed with the old secret
> fail verification, the gateway answers **401**, and **Zendesk does not retry a
> 401** — those events are lost outright, with no dead-letter and no replay.
> A rotation during traffic silently drops inbound tickets on the floor.

1. Rotate in a **quiet window** (outside the institution's service hours), and
   tell whoever is on call.
2. Reset:

   ```bash
   curl -sS -u "$ZD_AUTH" -X POST \
     "https://$ZD_ADMIN_SUBDOMAIN.zendesk.com/api/v2/webhooks/$ZD_WEBHOOK_ID/signing_secret/reset" \
     | jq -r '.signing_secret.secret'
   ```

3. Hand the new value to DevOps; update `EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET`.
4. Redeploy or restart the service so the new value is loaded.
5. Verify with a live check: create a ticket and confirm one successful
   invocation (install step 7b).
6. **Sweep** the rotation window for tickets that should have been split and
   were not — anything created between the reset and the restart. Split them by
   hand or re-trigger them.

**Known limitation, deliberately not built:** zero-loss rotation would require
the gateway to accept a second, previous secret per account (an
`EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET_PREVIOUS` checked as a fallback during an
overlap window). That is not implemented in v3.0. The quiet window plus the
sweep is the accepted mitigation.

### Rotating the API token

Note that this procedure is the **opposite shape** to the signing secret: two
API tokens are valid simultaneously, so this rotation genuinely **does** have an
overlap window. Do not generalise the signing-secret hazard onto it — and do not
generalise this one back the other way.

1. **Mint the new token first**, on the same owner account, in Admin Center →
   Apps and integrations → APIs → Zendesk API → Tokens. (Before 2026-10-27 —
   after that date, no new tokens can be created at all.)
2. Hand the value to DevOps; update `EMAIL_<KEY>_ZENDESK_API_TOKEN`.
3. Redeploy or restart.
4. Verify with the liveness check above — expect `200` from
   `GET /api/v2/users/me.json`.
5. **Only then delete the old token.** Both are valid until you do, so there is
   no lost-traffic window; deleting first is the only way to create one.
6. Record the new mint date and owner in the account checklist.

If the owner is leaving the organisation, rotation is not enough — the token
must be re-minted under a new owner, and the checklist updated with the new
name, before their account is deactivated.

## Gateway implementation notes (handoff to Phase 9)

These are **requirements on the code**, not operator instructions. They are
written here so Phase 9 does not have to rediscover them.

### The static test secret must be rejected by literal denylist

Zendesk signs `POST /api/v2/webhooks/test` requests with a public, static test
secret:

```
dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==
```

It is 44 characters long, so it **passes** a `MIN_SECRET_LENGTH`-32 check while
being documented publicly. SKEL-02's config validator must reject it by
**literal denylist**, not by length. It is never a valid production value for
`EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET`.

This is the one item in this phase that becomes a code requirement.

### Account resolution and signature verification are one gate

- The **account key in the trigger payload** is the registry key — the same
  string as `<KEY>` in the environment variables.
- `x-zendesk-account-id` is a numeric Zendesk account id in a **different key
  space**; it needs a numeric→key map before it could ever be the primary
  selector.
- **`X-Milli-Mala-Account` must never be the selector.** It is a custom header
  an attacker can set at will; it is belt-and-braces context only.
- Whichever field carries the account identity, it is **untrusted until that
  account's HMAC verification passes**. So resolution and verification are a
  single gate: unknown account, bad signature and stale timestamp all fail
  closed with **one neutral 401** that reveals nothing about which accounts
  exist (SKEL-01). A distinguishable "unknown account" response is an account
  oracle.

### Zendesk's retry behaviour

| Condition | Zendesk's behaviour |
| --- | --- |
| Response timeout | 12-second timeout, retried 5× |
| `409 Conflict` | retried 3× |
| `429` / `503` | retried **only** when `Retry-After` is under 60 s |
| `401 Unauthorized` | **never retried** |

The last row is why the signing-secret rotation hazard above is a **data-loss**
hazard rather than a latency blip, and why the gateway must not answer 401 for
anything it could plausibly retry-succeed on.
