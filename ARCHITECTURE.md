# Architecture

_Last updated: 2026-09-02. Describes `main` as of island-is #40._

Milli-mála is a multi-tenant gateway for Zendesk integrations in the Icelandic public sector. It has two layers: a **platform** that authenticates requests, resolves tenants, holds credentials and writes audit entries, and **services** that run one integration each on top of it. One service exists in production, the archive service, and it is the reason the platform was built. This document explains how a request moves through the system, how tenants are isolated, where the extension points are, and what the system deliberately does not do.

Read [README.md](README.md) first for the short version and local setup. Read [OPERATIONS.md](OPERATIONS.md) for deploying and running it.

---

## 1. What it does

**The platform** solves the problems every Zendesk integration for an institution runs into: proving a request came from Zendesk or from an authorised app, telling institutions apart, holding credentials for the far system without exposing them, and keeping a record of what happened. It knows nothing about archives.

**The archive service** is the integration in production. An institution handles citizen correspondence in Zendesk and is obliged to file it in its official archive. The service receives a signed request naming a ticket, fetches the ticket from Zendesk, renders it to PDF, and uploads the PDF and any attachments into the institution's archive case. If the ticket has no case yet, it can ask the archive to create one and write the new case number back onto the ticket. Zendesk never sees archive credentials. Archive systems never see Zendesk credentials.

Two archive products are supported: **OneSystems** and **GoPro**. Twelve institutions are configured today. Eleven use archiving; Fjársýslan uses only ticket creation.

**The ticket-update service** is the platform's second service. It lets a Zendesk trigger update a ticket through the Zendesk API using a per-tenant OAuth client (Client Credentials grant) instead of a Basic-auth API token, which is the direction Zendesk is moving. The gateway makes the API call itself, so the access token never travels back through Zendesk's trigger machinery or its logs. It shares nothing with the archive service but the platform underneath it.

**The ticket-create service** is the third. It lets a system outside Zendesk — at first a web form's backend server — create a ticket in a tenant's brand, again through a per-tenant OAuth client of its own. The caller never holds Zendesk credentials: it holds only a milli-mála API key that can create tickets in one brand. Files are attached the same way: the caller uploads them through the gateway first and sends the returned tokens with the ticket. Þjóðskrá and Fjársýslan are set up for it.

**The user-update service** lets a system outside Zendesk update an end user, through its own per-tenant API key and OAuth client. Þjóðskrá is the first tenant set up for it. Users, unlike tickets, belong to the Zendesk account rather than to a brand, so it is the one service whose reach is not limited to the tenant's own brand (section 9).

Another service, email inspection, was built in mid-2026 and is not merged. The rest of this document describes the platform and the archive service as they run today.

---

## 2. Shape of the system

```
                         ┌──────────────────────────────────────┐
  Zendesk trigger ──────▶│  POST /v1/webhook      (HMAC signed) │
                         │                                      │      OneSystems
  Málaskrá app ─────────▶│  POST /v1/cases        (X-Api-Key)   │────▶    or
  (agent sidebar)        │  POST /v1/attachments  (X-Api-Key)   │       GoPro
                         │                                      │
  Zendesk trigger ──────▶│  POST /v1/tickets/update (HMAC)      │──┐
  Web form backend ─┬───▶│  POST /v1/tickets/create (X-Api-Key) │  │ Zendesk API
                    └───▶│  POST /v1/tickets/uploads (X-Api-Key)│  │
  Outside system ───────▶│  POST /v1/users/update  (X-Api-Key)  │  │
                         │                                      │◀─┘ (OAuth token)
  Operator ─────────────▶│  GET  /v1/audit        (Bearer)      │
  Load balancer ────────▶│  GET  /v1/health       (none)        │
                         └──────────────────────────────────────┘
                                   one Node.js container
                              ▲ reads ticket, writes result note
                              └──────── Zendesk API ────────────▶
```

One stateless container. No database, no queue, no cache. The only persistent state is an optional audit log written to a directory (see section 8).

---

## 3. Code layout

```
src/
  index.ts                  Node HTTP server. Production entry point.
  worker.ts                 Cloudflare Worker entry point. NOT production (see section 10).
  tenants.config.ts         The tenant list. Secrets come from env vars.

  platform/                 Shared foundation. Knows nothing about archiving.
    env.ts                  requireEnv / optionalNumberEnv — fail fast at boot
    config.ts               Instance settings: port, log level, audit secret
    tenant.ts               Tenant lookup + validation + SSRF and secret-strength guards
    zendesk.ts              Zendesk REST client: read ticket, comments, users, attachments; write fields.
                            Signs in with an API token (Basic) or OAuth (own per-brand token cache)
    fileAuditStore.ts       Directory-backed audit store
    logger.ts               Structured JSON to stdout
    http/routes.ts          Route table type + matcher
    types.ts                Shared types (TenantConfig, EndpointConfig, AuditStore, ...)

  services/archive/         The archive capability. May import platform; platform never imports it.
    routes.ts               The three POST routes and their handlers
    webhook.ts              /v1/webhook: verify signature + freshness, then documentTicket()
    cases.ts                /v1/cases: manual documentation or case creation from Málaskrá
    attachments.ts          /v1/attachments: forward attachments only
    documentTicket.ts       Orchestrator for the webhook path
    pipeline/               The stages the orchestrator composes:
      fetch.ts                get ticket + comments + users + attachments; brand cross-check
      render.ts               PDF
      caseNumber.ts           read the case-number field, or fall back to ZD-<ticket>
      createFlow.ts           create a case when the field is empty (OneSystems and GoPro)
      deliver.ts              upload PDF + attachments to the archive
      finalize.ts             failure bookkeeping
      audit.ts                audit entry writer
    postResultToTicket.ts   Writes an internal note + custom fields back to the ticket
    docClient.ts            THE adapter switch. Only place that branches on endpoint type.
    onesystems.ts           OneSystems adapter (upload + createCase)
    gopro.ts                GoPro adapter (Tickets v1: upload + createCase, case lookups)
    pdf.ts                  jsPDF rendering
    inlineImages.ts         Images pasted into the text: draw, send separately, or report
    types.ts                Archive-only types (DocClient, DocumentationOutcome, ...)

  services/ticketUpdate/    The ticket-update capability. Independent of archive.
    handler.ts              /v1/tickets/update: verify signature + freshness, then update via the Zendesk API
    oauthClient.ts          Zendesk OAuth (Client Credentials) token fetch + per-tenant in-memory cache
    types.ts                The Zendesk OAuth token response

  services/ticketCreate/    The ticket-create capability. Independent of archive and ticketUpdate.
    handler.ts              /v1/tickets/create: verify API key + Idempotency-Key, restrict fields, create via the Zendesk API
    uploads.ts              /v1/tickets/uploads: verify API key, upload one file to Zendesk, return its upload token
    oauthClient.ts          Zendesk OAuth token fetch + its own per-tenant cache (separate client from ticketUpdate's)
    types.ts                The Zendesk OAuth token response, request shape

  services/userUpdate/      The user-update capability. Independent of every other service.
    handler.ts              /v1/users/update: verify API key, find the user by id or email, require an end user, update via the Zendesk API
    oauthClient.ts          Zendesk OAuth token fetch + its own per-tenant cache (scope users:read users:write)
    types.ts                The Zendesk OAuth token response, request and result shapes
```

The rule that keeps this honest: `platform/` never imports from `services/`, and services do not import each other. `services/ticketUpdate/` was added without touching the platform beyond one optional field on `TenantConfig`; it duplicates the twenty lines of signature verification rather than reaching into the archive service for them. `services/ticketCreate/` likewise keeps its own copy of the OAuth token client — it uses a different OAuth client, and a shared per-brand cache would let the two services' tokens overwrite each other.

---

## 4. Request lifecycle

Every POST goes through the same gate in `src/index.ts` before any handler runs:

1. Body is read with a 1 MB cap and parsed as JSON.
2. `brand_id` is required. It is the tenant key.
3. The tenant is looked up and validated. Unknown or invalid tenant returns a neutral `400 Invalid request` so the endpoint does not enumerate tenants.
4. The route handler runs with the resolved `TenantConfig`.

Then, per endpoint:

**`/v1/webhook`** (Zendesk trigger, on ticket solved or closed)
1. Verify the Zendesk HMAC-SHA256 signature over `timestamp + body` with the tenant's webhook secret. Constant-time compare.
2. Reject if the timestamp is more than five minutes from now. Replay protection.
3. Fetch the ticket. **Brand cross-check:** if the ticket's `brand_id` does not equal the tenant's, return 403. This is what stops one institution's webhook from archiving another institution's ticket.
4. Fetch comments, the users named in them, side conversations (only if the tenant's `pdf.includeSideConversations` is true), and attachments. Attachment downloads are restricted to `zendesk.com` and `zdassets.com` hosts and are capped by count and total size. Skipped files are reported, never silently dropped. Images pasted into the text (`<img>` in the HTML) are fetched the same way, but only from what the PDF will show: internal notes and side conversations only when the tenant includes them.
5. Render the PDF. Internal notes are included only if the tenant's `pdf.includeInternalNotes` is true. Side conversations, with every message in them, get their own section after the ticket's conversation only if `pdf.includeSideConversations` is true. For such a tenant a failure to read side conversations fails the request like a failed comments fetch (500, Zendesk retries, nothing created yet); the PDF is never filed without them.
   Pasted images are decided one by one before the PDF is drawn:
   - **PNG or JPEG that jsPDF can read:** drawn where it was pasted, scaled down to the column and to one page.
   - **Downloaded but not drawable** (GIF, WebP, HEIC, damaged, or over 10 MB): an italic placeholder in the PDF, e.g. `[Mynd: logo.gif – vistuð sem sérstakt skjal: mynd-2-logo.gif]`, and the file is sent to the archive with the attachments under that numbered name.
   - **No file** (download refused or failed, a `cid:` reference Zendesk did not resolve, or a limit reached): a placeholder, e.g. `[Mynd: image.png – tókst ekki að sækja]`, and an entry in the result note's failed-attachment list.

   Limits per request: 50 images and 50 MB downloaded; images sent separately share the 50-file, 100 MB attachment limits.
6. Decide the case number. See section 5.
7. Upload PDF and attachments to the archive.
8. Write an audit entry and post an internal note back to the ticket with the outcome. If configured, stamp status and last-export custom fields.

**`/v1/cases`** (Málaskrá app, agent-initiated)
Same as webhook from step 3 on, but authenticated by `X-Api-Key` against the tenant's Málaskrá key, and the agent chooses explicitly: document into an existing `case_number`, or `create` a new case with a template and kennitala (`create.onesystems`), or a template GUID and an optional full 10-digit kennitala (`create.gopro`; the case is named after its template). The `create` namespace must match the endpoint's backend. Responds with a fixed seven-value outcome envelope: `documented`, `create_failed`, `orphan_case`, `validation`, `auth`, `brand_mismatch`, `gopro_create_unsupported`.

**`/v1/attachments`** (Málaskrá app)
Authenticated by `X-Api-Key`. Forwards attachments to an existing case. No PDF.

**`/v1/tickets/update`** (Zendesk trigger, ticket-update service)
The one route that does not use the shared gate above, because its payload puts `brand_id` inside `ticket` rather than at the top level. It resolves the tenant and verifies the signature itself, against that tenant's own `services.ticketUpdate.webhookSecret` — a different secret from the archive webhook's, since Zendesk issues one per webhook target. Then it fetches or reuses a cached OAuth access token for the tenant, `PUT`s the fields to `tickets/{id}.json`, and retries once with a fresh token if Zendesk rejects the cached one with 401. The response carries no ticket content.

**`/v1/tickets/create`** (a system outside Zendesk, ticket-create service)
Like ticket update, it resolves the tenant from `ticket.brand_id` itself. Then:
1. Check `X-Api-Key` against the tenant's `services.ticketCreate.apiKey` (SHA-256, constant-time compare) — 401 on mismatch.
2. Require an `Idempotency-Key` header (1–255 characters, no control characters) — 400 otherwise.
3. Prepare the ticket: drop `assignee_id`, `requester_id`, `submitter_id`, `organization_id` and `comment.author_id`, and set `brand_id` to the tenant's own brand. Every other field passes through as the caller sends it, `group_id` and `ticket_form_id` included. The tenants share one Zendesk account, so the dropped fields are the ones that could attach a ticket to another institution's agents or users. Dropped fields are logged and listed in the response; they never stop the ticket being created.
4. `POST` to `tickets.json` with the tenant's OAuth token, passing the caller's `Idempotency-Key` through. On 401, retry once with a fresh token and the same key — nothing was created.

Responses: 201 with `{ success, ticket_id, brand_id, dropped_fields }`; 409 if Zendesk reports the key was already used with a different body; 422 if Zendesk refuses the ticket as invalid (an invalid field, or an expired upload token), which can never succeed unchanged; 502 for any other Zendesk error; 500 if the call itself fails (e.g. a timeout after sending). Creating twice is not harmless the way updating twice is, so the idempotency key is what makes a 5xx safe here: the caller retries with the same key, and within two hours Zendesk returns the original ticket instead of creating another. Zendesk's validation messages can repeat submitted values, so only its error code and the names of the offending fields are logged, never the messages.

`comment.uploads`, if sent, must be a list of at most 10 upload tokens. Anything else is a 400 before Zendesk is called, not a dropped field: dropping it would create the ticket without the citizen's attachments.

**`/v1/tickets/uploads`** (the same caller, ticket-create service)
Uploads one file for a ticket the caller is about to create, because getting a Zendesk upload token needs Zendesk credentials the caller does not hold. The body is the raw file, so `brand_id`, `filename` and an optional `token` (to add the file to an earlier upload) come in the query string.
1. Resolve the tenant from `brand_id` and check `X-Api-Key` against `services.ticketCreate.apiKey`, as for create.
2. Check the filename (an extension, no path separators or control characters), the `Content-Type` and the optional token — all **before** the body is read, so an unauthenticated caller never gets a file read. A declared `Content-Length` over 20 MB is refused at once; a body that turns out larger is refused as it is read. Either way the answer is 413.
3. `POST` the bytes to Zendesk's `/api/v2/uploads` with the ticket-create OAuth token, retrying once with a fresh token on 401.
4. Return only `{ success, token }` — never Zendesk's attachment details.

Responses: 201; 413 for a file over 20 MB; 422 if Zendesk refuses the file; 502 for any other Zendesk error; 500 if the call itself fails. Nothing is attached to anything until a ticket uses the token, so a failed upload is simply repeated. The token lasts 60 minutes. A create retried with the same `Idempotency-Key` and the same tokens returns the original ticket even after the tokens have expired (Zendesk replays its stored response), while expired tokens in a new request are refused with 422. The filename is never logged: it can carry a citizen's name or kennitala.

**`/v1/users/update`** (a system outside Zendesk, user-update service)
Like ticket create, it resolves the tenant from `user.brand_id` itself. Then:
1. Check `X-Api-Key` against the tenant's `services.userUpdate.apiKey` (SHA-256, constant-time compare) — 401 on mismatch.
2. Require exactly one of `user.id` (a positive integer or digit string) or `user.email` — 400 otherwise. Neither is sent to Zendesk as a change.
3. Prepare the fields: drop `role`, `custom_role_id`, `organization_id`, `organization`, `suspended`, `verified`, `external_id`, `identities`, `moderator`, `ticket_restriction`, `agent_brand_ids`, `default_group_id`, `only_private_comments`, `signature` and `shared_phone_number` — everything that changes who the user is or what they can do. The rest passes through. Nothing left to send is a 400.
4. Find the user with the tenant's OAuth token: by id, `GET users/{id}.json`; by email, `GET users/search.json?query=email:<email>`, keeping only results whose email equals the one sent, ignoring case, because a search can return near-matches. No match is 404, more than one is 409.
5. Require `role` to be `end-user`. The OAuth client acts as an admin, so Zendesk itself would let an agent or admin be changed; this check is what stops it. A non-end user gets the same 404 as a missing one, so the endpoint never reveals agents.
6. `PUT` the fields to `users/{id}.json`. Every Zendesk call retries once with a fresh token on 401.

Responses: 200 with `{ success, user_id, brand_id, dropped_fields }`; 404, 409 as above; 422 if Zendesk refuses the change; 429 with Zendesk's `Retry-After` passed on when Zendesk rate-limits the call (it allows five updates of one user per minute); 502 for any other Zendesk error; 500 if a call itself fails. An update is safe to repeat, so a 5xx can be retried as is. A user created moments ago — for instance by `/v1/tickets/create` — took about six seconds to appear in the email search on the test account, so a 404 for a brand-new user is worth one retry, or the caller can use the id. Emails, names and phone numbers are never logged.

---

## 5. Case numbers and the failure rules

This is the part of the system that carries the most domain knowledge. The rules are:

| Situation | Behaviour |
|---|---|
| Ticket's case-number field is populated | Use it. Validate length and characters. Upload. |
| Field is empty, template and kennitala fields present | **Create** a case (OneSystems, or GoPro from a template GUID), **stamp** the new number on the ticket, **then** upload. |
| Field is empty, template or kennitala missing | **422**, nothing created, nothing uploaded. Internal note explains which field is missing. There is no `ZD-<ticket id>` fallback for GoPro: GoPro rejects case numbers it doesn't know. |
| Case was created but stamp or upload then failed | **207** with the created case number in the body and the audit entry. Never a 5xx. |
| Any failure before a case is created | **500**. Zendesk retries. Safe because nothing was minted. |

Why stamp before upload: Zendesk retries failed webhooks. If the case number is already on the ticket when the retry arrives, the retry takes the populated-field path and cannot create a second case. This is the only duplicate-mint guard, which is why a tenant without a configured `caseNumberFieldId` is refused on the create path.

Why 422 and 207 instead of 500: a 5xx makes Zendesk retry. Retrying a request that can never succeed is noise. Retrying a request that already created a case would create another one.

---

## 6. Tenants

A tenant is one Zendesk brand. Brands on the same Zendesk account share custom-field IDs, so several institutions on the Digital Iceland account use the same three field IDs.

Tenant shape (`src/platform/types.ts`):

```
brand_id, name
zendesk:   subdomain, webhookSecret, and email + apiToken OR oauth: { clientId, clientSecret }
services.archive:
  endpoints:  { <name>: { type, baseUrl, appKey | username+password, field IDs } }
  malaskra:   { apiKey }
  pdf:        { companyName, locale, includeInternalNotes, includeSideConversations }
services.ticketUpdate (optional):
  webhookSecret, oauth: { clientId, clientSecret }
services.ticketCreate (optional):
  apiKey, oauth: { clientId, clientSecret }
services.userUpdate (optional):
  apiKey, oauth: { clientId, clientSecret }
```

The service sections are optional and independent. `services.ticketUpdate` is built only when all three of its environment variables are set: unset means the tenant does not use the service and `/v1/tickets/update` returns a neutral 400 for its brand, so a service no tenant has provisioned cannot stop the container — and with it archiving — from booting. Set partly, it still fails at boot, naming the missing variable.

Tenants are declared in `src/tenants.config.ts` with every secret read from an environment variable named `<TENANT>_<FIELD>`. Validation at boot rejects:

- a missing required variable (the container does not start),
- a Zendesk subdomain containing anything but letters, digits and hyphens,
- an archive `baseUrl` that is not HTTPS or that points at a private or loopback address,
- a secret shorter than 32 characters or made of one repeated character,
- a user-update key equal to the same tenant's ticket-create key (they are separate so either can be revoked alone),
- two tenants sharing a Málaskrá, TR or user-update key (**only when loaded from JSON; the production path in `src/index.ts` bypasses this check**, so uniqueness is an operational rule until the guard moves into the store constructor),
- a field ID that is not a positive integer.

The Zendesk credentials and `webhookSecret` are required only for a tenant with `services.archive`: the archive service's Zendesk client and webhook signature check are the only things that use them. A tenant without archive needs just the subdomain, and if it does set either secret anyway, the strength rule above still applies.

The archive's Zendesk client signs in one of two ways, chosen in the tenant's block: `email` + `apiToken` (Basic), or `oauth` (a Confidential OAuth client, Client Credentials grant). Zendesk no longer issues new API tokens, so a new archive tenant uses `oauth`; Þjóðskrá is the first. A tenant with both is rejected at boot, so it is always clear which one is in use. With OAuth:

- The token is requested with the scopes `tickets:read tickets:write users:read`, the least the archive needs: reading the ticket, comments and comment authors, stamping fields and posting the result note. A tenant with `pdf.includeSideConversations` also requests `side_conversations:read`, which `tickets:read` does not cover. Only those tenants request it, because Zendesk refuses the whole token request (400 `invalid_scope`) when a client asks for a scope it isn't allowed. It is cached per brand in `platform/zendesk.ts`, separately from the other services' caches, and a 401 gets one retry with a fresh token.
- **Attachments are downloaded without any `Authorization` header.** Zendesk answers an OAuth token with 403 on attachment URLs, while the URL itself works without auth as long as the account setting "Allow secure downloads" is off. If that setting is ever turned on, attachment downloads fail; they are listed in the result note and audit entry as with any other failed download, and the PDF is still filed.
- The result note's author is the user the OAuth client acts as, not an API-token user.

A request for one tenant can only ever read that tenant's Zendesk and write to that tenant's archive. The one exception is deliberate: users belong to the Zendesk account rather than to a brand, so `/v1/users/update` can change any end user on the tenant's account, including one another institution on the same account also deals with (section 9).

---

## 7. The adapter seam

`src/services/archive/docClient.ts` is 31 lines and is the only code that branches on endpoint `type`. Everything above it programs against:

```ts
interface DocClient {
  uploadDocument(params): Promise<unknown>
}
// optional, detected at runtime:
createCase(params): Promise<{ caseNumber, caseTemplate }>
```

Adding a third archive product means one new adapter file, one new branch in the factory, one new value in the `type` union, and a validation clause for its credentials. Nothing in the pipeline changes.

---

## 8. Audit log

Every documentation attempt writes two entries, keyed for two query shapes:

```
audit:<brand_id>:<timestamp>:<ticket_id>     newest-first per tenant
ticket:<brand_id>:<ticket_id>:<timestamp>    history of one ticket
```

Entries hold ticket ID, brand, outcome, case number and source, duration, PDF size, failed attachments. No ticket content, no kennitala. TTL is 90 days.

`GET /v1/audit?brand_id=&ticket_id=&limit=` reads them, authenticated by `Authorization: Bearer <AUDIT_SECRET>`.

**Known limitation.** The production store is `FileAuditStore`, which writes files under `AUDIT_DIR` inside the container. Unless that directory is on a mounted volume, the log is lost on every redeploy. The `AuditStore` interface is three methods; a durable implementation is the recommended next change.

---

## 9. Security boundaries

| Boundary | Enforcement |
|---|---|
| Request is really from Zendesk | HMAC-SHA256 over timestamp + body, five-minute window |
| Request is really from Málaskrá | Per-tenant API key, SHA-256 then constant-time compare |
| Request to create a ticket is really from the tenant's own system | Per-tenant API key (`services.ticketCreate.apiKey`), SHA-256 then constant-time compare |
| A created ticket stays in its own brand and isn't attached to other institutions' people | Brand forced to the tenant's own; assignee, requester, submitter, organization and comment-author IDs dropped. `group_id` and `ticket_form_id` are not restricted — they are passed as the caller sends them |
| A retried create does not duplicate the ticket | `Idempotency-Key` required and passed to Zendesk |
| Request to update a user is really from the tenant's own system | Its own per-tenant API key (`services.userUpdate.apiKey`), SHA-256 then constant-time compare; must differ from the ticket-create key |
| Agents and admins cannot be changed through the gateway | Only users whose `role` is `end-user` are updated; others get the same 404 as a missing user |
| An updated user cannot be given new powers or identities | `role`, `custom_role_id`, organisation, suspension, verification, `external_id`, identities and the other agent-only fields are always dropped; `email` is only a lookup key |
| **Not enforced: which end users a tenant may update** | **Deliberate.** Users are account-wide, and the tenants on one account share them. Any tenant with a user-update key can update any end user on its account, including citizens other institutions on that account deal with. Only tenants trusted with that reach should be given the key. |
| Uploads are only accepted from the tenant's own system | Same per-tenant ticket-create API key, checked before the file is read |
| An upload cannot exhaust memory | 20 MB per file, enforced from `Content-Length` and while reading |
| Uploaded files never travel back out | Only the upload token is returned, never Zendesk's attachment URL |
| Ticket belongs to this tenant | Brand cross-check, 403 on mismatch, 403 if brand absent |
| Outbound to archive only where configured | HTTPS only, private ranges blocked, at config validation |
| Outbound to Zendesk only | Attachment URLs must be on `zendesk.com` or `zdassets.com` |
| An archive OAuth token can do no more than the archive needs | Requested with `tickets:read tickets:write users:read` only, plus `side_conversations:read` for a tenant that includes side conversations; never sent to attachment URLs |
| No secret leakage in responses | Fixed error strings; upstream bodies are capped before logging |
| No PII in audit | Metadata only |
| Weak or placeholder secrets | Rejected at boot |

The container runs as a non-root user, exposes port 8080, and has one runtime dependency (jsPDF).

---

## 10. What is not production

- **`src/worker.ts` and `KvTenantStore`.** A Cloudflare Workers runtime exists and is kept in sync by a runtime-parity test. It is not deployed anywhere. Production is the Node container on AWS ECS at Digital Iceland. Treat the Worker path as an experiment that may be removed.
- **`entrypoint.sh` and `TENANTS_JSON`.** The entrypoint writes an optional `TENANTS_JSON` env var to a file, but `src/index.ts` loads tenants from `tenants.config.ts`, not from that file. This is a leftover.

---

## 11. Known gaps

In priority order.

1. **Audit log is not durable** on ECS (section 8).
2. **Tenants are code.** Each new institution is a PR, a review, seven secrets, and a deploy.
3. **No retry or queue.** The gateway depends on Zendesk's retry behaviour. Adequate at current volume; not adequate if an archive is down for an hour under high load.
4. **The Worker runtime doubles the maintenance surface** for no production benefit.
5. **Pipeline files carry heavy refactor-era comments** referencing planning documents that are not in this repository.

---

## 12. Tests

35 files, 848 tests, `npm test`. Highlights:

- `tests/integration.runtime-parity.test.ts` runs the same requests through the Node and Worker entry points and asserts identical responses.
- `tests/cases.contract.test.ts` pins the `/v1/cases` envelope.
- `tests/pipeline.guards.test.ts` covers the case-number rules in section 5.
- `tests/tenants.config.test.ts` checks the real tenant list loads with placeholder secrets.
- `tests/ticketUpdate.test.ts` covers the ticket-update route: signature and freshness rejection, the OAuth token cache, and the 401 retry.
- `tests/ticketCreate.test.ts` covers the ticket-create route: API key and Idempotency-Key checks, the restricted fields, the 401 retry, the 409, 422 and 502 mappings, the `comment.uploads` check, and that no submitted values reach the logs.
- `tests/ticketCreate.uploads.test.ts` covers the upload route: every check runs before the body is read, the bytes reach Zendesk unchanged, the 20 MB cap, the token chaining, the error mappings, and that the filename is never logged.
- `tests/zendesk.oauth.test.ts` covers the archive's Zendesk client in OAuth mode: the token request and scope, the per-brand cache and its expiry, the single 401 retry for reads and writes, attachment downloads without auth, the `createZendeskClient` choice between OAuth and Basic, and the fetch step end to end for an OAuth tenant.
- `tests/sideConversations.test.ts` covers side conversations in the PDF: the list calls and their pagination (a `next_page` off the API base is refused), the `side_conversations:read` scope requested only when the option is on, the fetch step calling nothing when it is off and failing loudly when it is on and Zendesk refuses, the PDF section (including long side conversations running over several pages), and the config validation.
- `tests/inlineImages.test.ts` covers pasted images: the `<img>` parsing, format detection by the file's first bytes, each of the three outcomes and their placeholders, the host check and limits, that images in hidden internal notes are never downloaded, and drawing in comments, internal notes and side conversations.
- `tests/userUpdate.test.ts` covers the user-update route: the key and identifier checks, lookup by id and by email (exact, case-insensitive matches only; 404, 409), that agents and admins are never updated, the dropped fields, the 401 retries, the 422, 429 (with `Retry-After`) and 502 mappings, and that no email, name or phone number reaches the logs.

CI runs tests on Node 20 and 22 on every PR, plus CodeQL.
