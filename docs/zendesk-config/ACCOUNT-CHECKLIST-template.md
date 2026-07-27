# Per-Account Verification Checklist — TEMPLATE

> **This template is committed. A filled copy is not.**
>
> A filled checklist carries the account's subdomain, its webhook and trigger
> ids, its settings inventory and the names of the people who own its
> credentials. That combination is exactly what should not be in a public
> repository, so keep the filled copy **outside the repo**. For this project:
> `.planning/phases/08-zendesk-configuration-runbook/accounts/<key>-checklist.md`,
> which is git-excluded.
>
> **A filled copy never contains a secret value** — not an API token, not a
> signing secret, not a password. It records only the *fact* that a secret was
> provisioned, by whom, and when. Secret values travel to Digital Iceland devops
> via the established secure channel and nowhere else.

Copy this file once per Zendesk account. Fill every blank. The account is not
installed until every PASS/FAIL line reads PASS.

Procedure: `RUNBOOK.md` in `docs/zendesk-config/`. Artefact reference:
`README.md` in the same directory.

---

## 1. Identity

| Field | Value | How to get it |
| --- | --- | --- |
| Account key | `________` | Chosen in runbook step 1. Lowercase, stable. |
| Zendesk subdomain | `________` | The account's own subdomain. |
| Date completed | `________` | The day the last PASS was recorded. |
| Operator | `________` | Who ran the install. |
| Environment | `________` | staging / production. |

## 2. Recorded ids

These three lines are a **contract**. Plan 08-03's automated verification greps
`^gateway_trigger_id:` to fetch the live trigger and assert the loop guard is
still present, so keep the key spelling exact and one id per line. Prose
elsewhere in this checklist may repeat them.

```
gateway_trigger_id: ________
webhook_id: ________
ack_trigger_id: ________
```

| Field | Value | How to get it |
| --- | --- | --- |
| Gateway trigger position | `________` | Runbook step 5. Must be last in the create-time set. |
| What runs after it | `________` | Same listing. `none` is the expected answer. |
| Acknowledgement configuration | `A / B / C` | Runbook step 6. Circle one. |
| Why that configuration | `________` | One or two sentences. |

## 3. CC and follower settings snapshot

Record all seven. They change the shape of the data the gateway reads, so a
snapshot is the only way to explain later behaviour.

They are visible in Admin Center → Objects and rules → Tickets → Settings →
**CCs and followers**, and all seven are also readable from the API, which is
faster and copy-pasteable:

```bash
curl -sS -u "$ZD_AUTH" "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/account/settings.json" \
  | jq '{
      allow_ccs:                    .settings.active_features.allow_ccs,
      end_users_may_add_ccs:        .settings.tickets.comment_email_ccs_allowed,
      cc_blocklist:                 .settings.tickets.cc_blacklist,
      allow_followers:              .settings.tickets.ticket_followers_allowed,
      collaboration_enabled:        .settings.tickets.follower_and_email_cc_collaborations,
      ccd_agent_becomes_follower:   .settings.tickets.agent_email_ccs_become_followers,
      ccd_end_user_comments_public: .settings.tickets.email_comments_public
    }'
```

Note the API spelling: the blocklist is `cc_blacklist`, and an **empty string is
the "no entries" value** — not `null` and not an empty array. Record it as
`(empty)` rather than leaving the row blank, so a filled checklist is
distinguishable from an unfinished one.

| Setting | Value |
| --- | --- |
| Allow CCs (`allow_ccs`) | `on / off` |
| Allow end users to add CCs to requests (`comment_email_ccs_allowed`) | `on / off` |
| CCs and followers blocklist — **contents** (`cc_blacklist`) | `________` |
| Allow followers (`ticket_followers_allowed`) | `on / off` |
| Allow light agents to be added to tickets (`follower_and_email_cc_collaborations`) | `on / off` |
| Automatically make a CCed agent a follower (`agent_email_ccs_become_followers`) | `on / off` |
| Make email comments from CCed end users public (`email_comments_public`) | `on / off` |

> **Blocklist gotcha — reach for this when someone reports "the gateway is lying
> about who was CC'd".** A blocklisted address is stripped from `email_ccs` but
> **stays in `original_recipients`**. The gateway derives TO by subtraction, so a
> blocklisted CC gets filed under TO. The split itself is still created
> correctly — every recipient is still handled — only the Icelandic `Til:` /
> `Afrit:` grouping in the ticket body is wrong for that address.

## 4. `email_ccs` shape re-verification

Zendesk's `email_ccs` array is **mixed**: some entries are plain address strings
and some are numeric user IDs. Confirm the shape on this account rather than
assuming it.

1. Send one real multi-recipient test email to this account: **2 TO + 1 CC**,
   mixing a support address and an end-user address. Write down the exact TO and
   CC headers you sent *before* you look at the audit — the whole point of this
   group is comparing Zendesk's view against the real header, and it is not a
   comparison if you read the audit first and reconstruct what you must have
   sent.
2. Fetch the first audit. Note `-g` on `curl`: without it, the `[ ]` in
   `page[size]` is parsed as a glob range and the request is refused with
   `bad range in URL`.

   ```bash
   curl -gsS -u "$ZD_AUTH" \
     "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/tickets/$TICKET_ID/audits?page[size]=1" \
     | jq '.audits[0].via.source | {from, to}'
   ```

   > **`original_recipients` is under `via.source.from`, not `.to`.** Fetching
   > `.via.source.to` alone — the obvious thing to do, since that is where
   > `email_ccs` lives — returns half the data, and the missing half is the one
   > the TO reconstruction subtracts from. `.to` carries the single support
   > address that received the mail plus `email_ccs`; `.from` carries the
   > sender and the full `original_recipients` list, **including the sender's
   > own address**.

| Field | Value |
| --- | --- |
| `email_ccs` entries that are strings | `________` |
| `email_ccs` entries that are numeric user IDs | `________` |
| `original_recipients` entry count | `________` |
| `CC = email_ccs (IDs resolved)` reproduces the real CC header | **PASS / FAIL** |
| `TO = original_recipients − CC − sender` reproduces the real TO header | **PASS / FAIL** |

Record the raw **structure only** — no citizen addresses in this file.

## 5. Support-address inventory

```bash
curl -sS -u "$ZD_AUTH" \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/recipient_addresses" \
  | jq '.recipient_addresses[] | {id, email, brand_id, default}'
```

| Field | Value |
| --- | --- |
| Total support addresses | `________` |
| Addresses mapping to a **non-default** brand (list) | `________` |
| Every address resolves to a `brand_id` | **PASS / FAIL** |

An address that cannot be mapped to a brand is a **permanently skipped
recipient** — SPLT-08 fails closed rather than guessing a brand. If any address
fails, fix the mapping before go-live.

## 6. Acknowledgement verification — per brand, PASS/FAIL

Not an observation: a gate. **Exactly one acknowledgement is a PASS. Zero is a
FAIL. Two is a FAIL.** Trigger conditions can be brand-scoped, so an account
with five brands is five checks — and five PASSes.

Repeat this block for **each brand** on the account.

| Field | Value |
| --- | --- |
| Brand | `________` |
| Which configuration was chosen | `A: proactive accepted as-is / B: proactive excluded + received-request widened or cloned / C: proactive excluded + dedicated split notification` |
| Why | `________` |
| Split ticket used for the test | `________` |
| Acknowledgement emails the requester actually received | `________` |
| Which trigger produced each (from the ticket's **Events** view) | `________` |
| **Result** | **PASS (exactly one) / FAIL** |

On FAIL, go back to runbook step 6 — the usual cause is half of configuration B
or C applied. The account is **not installed** until this passes.

Then do the same for a **real inbound email** to the same brand, and record the
delta, so any difference in wording is known here rather than discovered by a
citizen:

| Field | Value |
| --- | --- |
| Inbound-email acknowledgement wording matches the split's | `yes / no` |
| If no, the difference | `________` |
| Difference judged acceptable by | `________` |

## 7. Tag-mutating create triggers

List every create-time trigger that adds or removes tags (`remove_tags`, or
`set_tags`, which replaces the whole list and therefore removes too).

| Trigger id | Title | Tags added / removed |
| --- | --- | --- |
| `________` | `________` | `________` |

| Check | Result |
| --- | --- |
| No create-time trigger removes `split_ticket` | **PASS / FAIL** |

A trigger that strips `split_ticket` defeats the gateway trigger's loop guard
and every acknowledgement exception at once.

## 8. Rate limits

Read the account's **actual** plan limit from the `Zendesk-RateLimit-*` response
headers — do not assume it.

```bash
curl -sSI -u "$ZD_AUTH" \
  "https://$ZD_SUBDOMAIN.zendesk.com/api/v2/users/me.json" | grep -i ratelimit
```

| Field | Value |
| --- | --- |
| Account rate limit (400 or 700 req/min) | `________` |
| Update Ticket endpoint limit | `100/min` (fixed) |

The Update Ticket budget is **shared** with agents working in the interface,
with the account's own triggers and automations, and with the existing archive
service on the same account. The gateway is one consumer among several.

## 9. Sharing agreements

| Field | Value |
| --- | --- |
| Sharing agreements between this account and other gateway accounts | `present / absent` |
| If present, list | `________` |

Absent is expected and fine. It must be **recorded**, not assumed — a sharing
agreement changes how tickets propagate between accounts.

## 10. `external_id` availability

| Check | Result |
| --- | --- |
| Nothing else on this account writes ticket `external_id` | **PASS / FAIL** |
| If something does, what | `________` |

SPLT-06 uses `external_id` as the primary idempotency lookup. A second writer
means duplicate splits, or splits suppressed that should have been created.

## 11. Credentials

**No secret values in this section. Names, dates and facts only.**

| Field | Value |
| --- | --- |
| API token owner — name | `________` |
| API token owner — Zendesk address | `________` |
| Date token minted | `________` |
| Date ECS secrets provisioned | `________` |
| Provisioned by | `________` |
| Liveness check (`GET /api/v2/users/me.json` returns 200) | **PASS / FAIL** |

> **Minting deadline: 2026-10-27.** After that date, existing accounts can no
> longer create new API tokens at all. If this account's token is not minted
> before then, it cannot be onboarded without the OAuth migration.

Environment variables provisioned for this account (names only):

```
EMAIL_<KEY>_ZENDESK_SUBDOMAIN
EMAIL_<KEY>_ZENDESK_EMAIL
EMAIL_<KEY>_ZENDESK_API_TOKEN
EMAIL_<KEY>_ZENDESK_WEBHOOK_SECRET
```

| Field | Value |
| --- | --- |
| `<KEY>` used (upper-snake form of the account key) | `________` |
| Account key appended to `EMAIL_ACCOUNTS` | `yes / no` |

## 12. Install verification results

The live checks from runbook step 7.

| Check | Invocations observed | Result |
| --- | --- | --- |
| 7b — a real ticket fires the webhook | `________` (expect 1) | **PASS / FAIL** |
| 7c — a follow-up on a closed ticket fires | `________` (expect 1) | **PASS / FAIL** |
| 7d — a ticket pre-tagged `split_ticket` fires nothing | `________` (expect 0) | **PASS / FAIL** |
| Post-install drift diff (webhook + gateway trigger) empty | — | **PASS / FAIL** |

`POST /api/v2/webhooks/test` is **not** one of these checks and does not
substitute for any of them — it signs with Zendesk's public static test secret
and proves nothing about real signature verification.

---

**Sign-off:** `________`  **Date:** `________`
