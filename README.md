# Milli-mála

**A multi-tenant gateway for Zendesk integrations in the Icelandic public sector.**

_Last updated: 2026-09-02._

Icelandic public institutions handle citizen correspondence in Zendesk. Anything Zendesk needs to reach beyond itself, such as an archive, a case system, or another government service, runs into the same problems: proving a request really came from Zendesk, holding credentials for the far system without exposing them, telling institutions apart, and keeping an audit trail. Milli-mála solves those once. It receives signed events from Zendesk, resolves which institution they belong to, holds the credentials for both sides, runs the integration, and records what happened.

The shared part is the **platform**: HTTP handling, signature and key verification, tenant resolution, the Zendesk client, credential custody, audit logging. Integrations are **services** built on it.

**Archiving is the first service and the reason the platform exists.** Institutions are obliged to file citizen correspondence in their official archive. The archive service receives a request naming a ticket, fetches it from Zendesk, renders it to PDF, and uploads PDF and attachments into the institution's archive case. It can also create the case and write the case number back onto the ticket. Zendesk never sees archive credentials. Archives never see Zendesk credentials.

| | |
|---|---|
| Services | Archive and ticket update (production), ticket create, user update. Others are added under `src/services/` without touching the platform. |
| Archive backends | OneSystems, GoPro |
| Tenants | One per Zendesk brand. Twelve configured. |
| Production | One Node.js container on AWS ECS, run by Digital Iceland |
| Runtime dependency | jsPDF, and nothing else |
| Licence | Apache-2.0 |

## Documents

| Read this | When you want to |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Understand how a request moves through the system and why it behaves the way it does. |
| [OPERATIONS.md](OPERATIONS.md) | Deploy, roll back, add a tenant, rotate a secret, read the audit log, diagnose a failure. |

## Endpoints

| Method | Path | Called by | Auth |
|---|---|---|---|
| `POST` | `/v1/webhook` | Zendesk trigger | Zendesk HMAC-SHA256 signature |
| `POST` | `/v1/cases` | Málaskrá sidebar app | `X-Api-Key` |
| `POST` | `/v1/attachments` | Málaskrá sidebar app | `X-Api-Key` |
| `POST` | `/v1/tickets/update` | Zendesk trigger | Zendesk HMAC-SHA256 signature |
| `POST` | `/v1/tickets/create` | A system outside Zendesk (e.g. a web form's backend) | `X-Api-Key`, plus a required `Idempotency-Key` |
| `POST` | `/v1/tickets/uploads` | The same caller, for files to attach to the ticket it creates | `X-Api-Key` |
| `POST` | `/v1/users/update` | A system outside Zendesk | `X-Api-Key` (its own, not ticket create's) |
| `GET` | `/v1/audit` | Operator | `Authorization: Bearer <AUDIT_SECRET>` |
| `GET` | `/v1/health` | Load balancer | none |

Every archive POST (`/v1/webhook`, `/v1/cases`, `/v1/attachments`) carries the same three fields. `brand_id` selects the tenant; `doc_endpoint` selects which of that tenant's archives to file into.

```json
{
  "ticket_id": "12345",
  "brand_id": "11037960588818",
  "doc_endpoint": "onesystems"
}
```

`/v1/cases` additionally takes exactly one of `case_number` (file into an existing case) or `create` (create a case first). With `case_number` on a OneSystems endpoint it also accepts an optional `folder_id`, the item ID of a folder inside that case to file into. Its response is a fixed envelope with an `outcome` of `documented`, `orphan_case`, `create_failed`, `validation`, `auth`, `brand_mismatch` or `gopro_create_unsupported`. See [ARCHITECTURE.md](ARCHITECTURE.md#5-case-numbers-and-the-failure-rules) for what each means and why.

`/v1/tickets/update` belongs to a different service and takes a different shape: `brand_id` sits **inside** `ticket`, alongside the ticket id and whatever fields are to be set.

```json
{
  "ticket": {
    "id": "12345",
    "brand_id": "11037960588818",
    "status": "solved"
  }
}
```

It updates the ticket through the Zendesk API using a per-tenant OAuth client (Client Credentials grant) rather than the tenant's Basic-auth API token, so the access token never travels back through Zendesk's own trigger machinery. Everything in `ticket` except `id` and `brand_id` is forwarded to Zendesk as the fields to set. It is signed with its own webhook secret, independent of the archive webhook's — Zendesk generates one signing secret per webhook target and never lets it be set to a chosen value.

`/v1/tickets/create` creates a ticket for a caller outside Zendesk, such as a web form's backend server. Only `ticket.brand_id` is required: it selects the tenant, and the ticket is always created in that tenant's own brand. Any other Zendesk ticket field can be sent and is passed through.

```json
{
  "ticket": {
    "brand_id": 30303665547154,
    "subject": "...",
    "requester": { "name": "...", "email": "..." },
    "comment": { "html_body": "..." },
    "group_id": 1234
  }
}
```

The caller sends the tenant's API key in `X-Api-Key` and its own submission ID in `Idempotency-Key`; Zendesk ignores a repeat of the same key within two hours, so a retried request returns the original ticket rather than creating a second one. Because all brands share one Zendesk account, a few fields are always dropped: `assignee_id`, `requester_id`, `submitter_id`, `organization_id` and `comment.author_id`. Everything else, `group_id` and `ticket_form_id` included, is passed to Zendesk as sent. A dropped field never stops the ticket being created. The response is `201` with `{ success, ticket_id, brand_id, dropped_fields }`. A ticket Zendesk refuses as invalid returns `422` and must not be retried unchanged; a `502` or `500` can be retried with the same `Idempotency-Key`.

To attach files, the caller first uploads each one to `/v1/tickets/uploads` and then lists the returned tokens in `comment.uploads` (at most 10). The upload body is the raw file, not JSON, so everything else goes in the query string and headers:

```bash
curl -X POST "https://milli-mala.tooling.island.is/v1/tickets/uploads?brand_id=30303665547154&filename=ums%C3%B3kn.pdf" \
  -H "X-Api-Key: $KEY" -H "Content-Type: application/pdf" --data-binary @umsókn.pdf
# 201 { "success": true, "token": "6bk3gql82em5nmf" }
```

Files are capped at 20 MB. A token is valid for 60 minutes, so upload just before creating the ticket. If the create has to be retried, retry it with the same key and the same tokens; never upload again for a retry.

`/v1/users/update` updates an end user for a caller outside Zendesk. `user.brand_id` selects the tenant, and exactly one of `user.id` (the Zendesk user ID) or `user.email` says which user; every other field in `user` is what to change.

```json
{
  "user": {
    "brand_id": 30303665547154,
    "email": "jon@example.is",
    "name": "...",
    "phone": "+354...",
    "user_fields": { "...": "..." }
  }
}
```

By email the gateway uses Zendesk's user search and accepts only one exact match (ignoring letter case); a user created moments ago can take a few seconds to appear there, so a `404` for a brand-new user is worth one retry after about ten seconds, or use `user.id`. The user must be an end user: a user that doesn't exist and an agent or admin both get `404 User not found`. Fields that would change who the user is or what they can do (`role`, `custom_role_id`, `organization_id`, `organization`, `suspended`, `verified`, `external_id`, `identities`, `moderator`, `ticket_restriction`, `agent_brand_ids`, `default_group_id`, `only_private_comments`, `signature`, `shared_phone_number`) are always dropped, and `email` is only ever the lookup key. The response is `200` with `{ success, user_id, brand_id, dropped_fields }`; `409` if the email matches more than one user, `422` if Zendesk refuses the change, and `429` with `Retry-After` when the user has been updated too often (Zendesk allows five updates per user per minute). Users belong to the Zendesk account, not to a brand, so a tenant with this service can update any end user on its account; see [ARCHITECTURE.md](ARCHITECTURE.md#9-security-boundaries).

After every documentation attempt the gateway posts an internal note on the ticket with the result, and stamps custom fields if the tenant has them configured.

## Local development

Requires Node.js 20 or later.

```bash
npm ci
npm test              # 848 tests, about a second
npm run typecheck
```

To run the server locally you need a `.env` with every variable in [.env.example](.env.example) populated, because the tenant list in `src/tenants.config.ts` reads all of them at boot and refuses to start if any is missing. For most development work the tests are the faster loop; they use fixture secrets.

```bash
cp .env.example .env    # fill in values
npm run dev             # tsx --watch on port 8080
curl localhost:8080/v1/health
```
