# Operations

_Last updated: 2026-09-02._

How milli-mála is deployed and run in production, and what to do when something needs changing or has gone wrong. Written for whoever is on the technical side day to day, and for Digital Iceland DevOps who run the platform.

---

## 1. Where it runs

| | |
|---|---|
| Runtime | One Docker container, Node.js 20 on Alpine, non-root user |
| Host | AWS ECS, cluster `tooling-prod`, service `prod-milli-mala-multi-tenant`, region `eu-west-1` |
| Image registry | ECR `821090935708.dkr.ecr.eu-west-1.amazonaws.com/milli-mala-multi-tenant` |
| Public URL | `https://milli-mala.tooling.island.is` |
| Health | `GET /v1/health` returns `{"status":"ok", ...}` |
| Port | 8080 |
| Logs | Structured JSON on stdout, one line per event, `brand_id` on every line |
| Secrets | AWS Parameter Store, injected as environment variables |
| Deploy source | `main` of `island-is/milli-mala-multi-tenant` |

The Cloudflare Workers entry point in the repository is **not** deployed anywhere. Ignore it operationally.

## 2. Who does what

| Role | Owns |
|---|---|
| Integration maintainers (currently Vertis) | Priorities, institution relationships, tenant onboarding, secret hand-offs, triage, PRs, deploy requests |
| Digital Iceland DevOps | The ECS service, Parameter Store, pressing the deploy button, rollback |
| Repository reviewers | Approving PRs into this repository |
| Institution admins | Their Zendesk brand: webhook, trigger, Málaskrá app install |

## 3. Deploying

### How the pipeline behaves today

`.github/workflows/deploy.yml` in the upstream repository builds the image, pushes it to ECR, registers a new ECS task definition with that tag, updates the service, and waits for it to stabilise.

It has three triggers. Only one works for our workflow:

| Trigger | Result |
|---|---|
| `workflow_dispatch` on `main` | **Works.** This is how every production deploy has happened. |
| Pull request merged into `main` | **Fails** when the PR came from a fork. GitHub does not expose the OIDC secret to fork-originated events, so the job runs under the runner's default role and is denied `ecs:DescribeTaskDefinition`. Every merged fork PR shows a red "Build and Deploy" run. That red run is expected and means nothing was deployed. |
| Push of a `v*` tag | Untested. |

Consequence: **merging to upstream `main` does not put code in production.** Someone must run the workflow by hand afterwards.

### Deploy procedure

1. Confirm the upstream `main` commit you want is merged and CI is green.
2. If the change adds a tenant or a new environment variable, confirm with DevOps that the values are in Parameter Store **before** step 3. A missing variable crashes the container at boot for every tenant, not just the new one.
3. Ask DevOps to run **Actions, Build and Deploy, Run workflow** on `main` with the image tag left blank. Or, if you have permission, run it yourself:
   ```bash
   gh workflow run deploy.yml -R island-is/milli-mala-multi-tenant --ref main
   gh run watch -R island-is/milli-mala-multi-tenant
   ```
4. The first attempt fails more often than it should for reasons unrelated to the change. If it fails, read the log before assuming a config problem. A rerun usually succeeds.
5. Verify:
   ```bash
   curl https://milli-mala.tooling.island.is/v1/health
   ```
   then send one real ticket through for the tenant you changed, and check the internal note appears on the ticket and the document appears in the archive.

### Rollback

Each image is tagged with the short commit SHA. To roll back, run the same workflow with **image tag** set to the previous SHA. The build step is skipped and the service is pointed at the old image.

```bash
gh run list -R island-is/milli-mala-multi-tenant --workflow "Build and Deploy" --status success
gh workflow run deploy.yml -R island-is/milli-mala-multi-tenant --ref main -f image_tag=<previous sha>
```

Rollback does not touch Parameter Store. If the rollback target predates a tenant, that tenant's variables are simply unused.

## 4. Configuration

Two layers.

**Instance settings**, read by `src/platform/config.ts`:

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Listen port | `8080` |
| `LOG_LEVEL` | `info`, `debug`, `error` | `info` |
| `AUDIT_SECRET` | Bearer token for `/v1/audit`. Empty disables the endpoint. | empty |
| `AUDIT_DIR` | Where audit entries are written | `./audit-data` |

**Tenant settings**, read by `src/tenants.config.ts`. Every tenant has this set, prefixed with its name:

| Variable | Required | Notes |
|---|---|---|
| `<T>_ZENDESK_SUBDOMAIN` | yes | **Bare subdomain only**, for example `digitaliceland`. Not the hostname. A value with a dot fails validation and the tenant returns 400 on every request. |
| `<T>_ZENDESK_EMAIL` | archive tenants on an API token | The API user. Needs ticket-write scope for the case-number stamp and the result note. |
| `<T>_ZENDESK_API_TOKEN` | archive tenants on an API token | 32+ characters. Zendesk tokens are 40. |
| `<T>_ARCHIVE_OAUTH_CLIENT_ID`, `<T>_ARCHIVE_OAUTH_CLIENT_SECRET` | archive tenants on OAuth | In place of the email and API token, which Zendesk no longer issues. A Confidential OAuth client used only for archiving, scoped `tickets:read`, `tickets:write` and `users:read` (plus `side_conversations:read` if the tenant includes side conversations, section 5e). Secret 32+ characters. Section 5d. |
| `<T>_ZENDESK_WEBHOOK_SECRET` | archive tenants | Shown once by Zendesk when the webhook is created. 32+ characters. |
| `<T>_ONESYSTEMS_BASE_URL` and `<T>_ONESYSTEMS_APP_KEY` | OneSystems tenants | HTTPS, public hostname, **no trailing slash**. |
| `<T>_GOPRO_BASE_URL`, `<T>_GOPRO_API_KEY`, optional `<T>_GOPRO_ORIGIN` | GoPro tenants | Base URL is the services root (`https://<host>/<instance>/services`). API key is the GoPro WebKey, 16+ characters. Origin defaults to `Zendesk`. WebKeys expire one year after creation — set a renewal reminder. |
| `<T>_MALASKRA_API_KEY` | yes | Generate fresh: `openssl rand -hex 24`. Must be unique across tenants. The same value goes into the Málaskrá app's secure setting for that brand. |
| `<T>_TICKET_UPDATE_WEBHOOK_SECRET` | opt-in | Shown once by Zendesk when that webhook is created. 32+ characters. **Not the same value as `<T>_ZENDESK_WEBHOOK_SECRET`** — Zendesk generates one signing secret per webhook target and never lets it be chosen. |
| `<T>_ZENDESK_OAUTH_CLIENT_ID`, `<T>_ZENDESK_OAUTH_CLIENT_SECRET` | opt-in | Credentials of a Zendesk OAuth client (Client Credentials grant) on that tenant's account, scoped `tickets:write`. Secret 32+ characters. |
| `<T>_TICKET_CREATE_API_KEY` | opt-in | The key the tenant's ticket-create caller (e.g. a web form's backend) sends in `X-Api-Key`. Generate fresh: `openssl rand -hex 24`. **Unique per tenant**: whoever holds it can create tickets in that brand. The same value goes to the team running the caller. |
| `<T>_TICKET_CREATE_OAUTH_CLIENT_ID`, `<T>_TICKET_CREATE_OAUTH_CLIENT_SECRET` | opt-in | A Zendesk OAuth client used only for ticket creation, separate from the ticket-update one. Secret 32+ characters. |
| `<T>_USER_UPDATE_API_KEY` | opt-in | The key the tenant's user-update caller sends in `X-Api-Key`. Generate fresh: `openssl rand -hex 24`. Must differ from the same tenant's ticket-create key and from every other tenant's. Whoever holds it can update **any end user on the tenant's Zendesk account** (section 5c). |
| `<T>_USER_UPDATE_OAUTH_CLIENT_ID`, `<T>_USER_UPDATE_OAUTH_CLIENT_SECRET` | opt-in | A Zendesk OAuth client used only for user updates, scoped `users:read` and `users:write`. Secret 32+ characters. |
| `<T>_TEMPLATE_FIELD_ID`, `<T>_KENNITALA_FIELD_ID`, `<T>_CASE_NUMBER_FIELD_ID` | optional | Numeric Zendesk custom-field IDs. Not secrets. Account-level, so every brand on the same Zendesk account uses the same three numbers. Without `CASE_NUMBER_FIELD_ID` the webhook will not create cases. |

The full list with current tenants is [.env.example](.env.example).

The three ticket-update variables are opt-in per tenant. All three unset means the tenant has no `services.ticketUpdate` section and `/v1/tickets/update` returns 400 for its brand — the container starts normally. **Some but not all three set is a boot failure** naming the missing variable, so a typo or a half-finished rollout is loud rather than silently leaving the service switched off. The three ticket-create variables and the three user-update variables work the same way.

A tenant without the archive service needs only `<T>_ZENDESK_SUBDOMAIN` plus the variables of the services it uses. `<T>_ZENDESK_SUBDOMAIN` itself is always required, so adding such a tenant still means provisioning it before deploying.

Validation runs at boot. The container refuses to start on a missing required variable, a subdomain with invalid characters, a non-HTTPS or private-address archive URL, a short or repeated-character secret, or a non-integer field ID. The error names the variable.

## 5. Adding a tenant

End to end, in the order that avoids the two common mistakes (deploying before secrets exist, and confusing subdomain with hostname).

1. **Collect from the institution:** brand ID, which archive product, the archive base URL and credential, whether internal notes should be included in the PDF, and whether side conversations should be (section 5e).
2. **Zendesk side, done by the institution admin or by you with admin access:**
   - Create the webhook: Admin Center, Apps and integrations, Webhooks. URL `https://milli-mala.tooling.island.is/v1/webhook`, method POST, JSON. Enable the signing secret and copy it.
   - Create the trigger. Body:
     ```json
     { "ticket_id": "{{ticket.id}}", "brand_id": "{{ticket.brand.id}}", "doc_endpoint": "onesystems" }
     ```
     **The trigger must be one-shot.** The gateway writes a note back onto the ticket, which re-evaluates triggers. Use a marker tag the trigger requires and removes in the same run, for example condition "tag `malaskra_doc_pending` present", actions "notify webhook" and "remove tag `malaskra_doc_pending`". A trigger on a bare condition like "status is solved" loops in production.
   - If the tenant uses case creation from the webhook, the template field must be stamped by an earlier trigger, before the archive trigger fires.
   - Install the Málaskrá app on the brand and set its API key secure setting to the value you will generate in step 4.
3. **Code:** open a PR adding the tenant block to `src/tenants.config.ts` and the variable names to `.env.example`. The existing blocks are the template. Run `npm test`; the config test loads the real list with placeholder values.
4. **Secrets:** prepare the variable block, fill in the values, and send it to DevOps through a secure channel (Bitwarden Send). Never paste secrets into a PR, an issue, a chat, or a planning note. Ask DevOps to confirm the values are in Parameter Store.
5. **Deploy** as in section 3, only after step 4 is confirmed.
6. **Verify** with one real ticket on the new brand.

## 5a. Enabling the ticket-update service for a tenant

`/v1/tickets/update` is a separate service from archiving and is enabled per tenant.

1. **Zendesk side:** create an OAuth client (Admin Center, Apps and integrations, APIs, OAuth clients) on the tenant's account, note the client ID and secret. Then create a second webhook pointing at `https://milli-mala.tooling.island.is/v1/tickets/update`, enable its signing secret and copy it — it is a different value from the archive webhook's. The trigger body puts `brand_id` inside `ticket`:
   ```json
   { "ticket": { "id": "{{ticket.id}}", "brand_id": "{{ticket.brand.id}}", "status": "solved" } }
   ```
   The same one-shot marker-tag discipline as the archive trigger applies.
2. **Code:** add the `services.ticketUpdate` section to the tenant block in `src/tenants.config.ts` and the three variable names to `.env.example`.
3. **Secrets:** send all three values to DevOps as in section 5 step 4 and confirm they are in Parameter Store before deploying. Provision the three together: a deployment carrying only one or two of them fails to boot.
4. **Deploy**, then verify with one real ticket.

## 5b. Enabling ticket creation for a tenant

`/v1/tickets/create` lets a system outside Zendesk — a web form's backend server, typically — create tickets in one brand. It is enabled per tenant.

1. **Zendesk side:** create an OAuth client (Admin Center, Apps and integrations, APIs, OAuth clients) on the tenant's account, used only for ticket creation. Note the client ID and secret.
2. **API key:** generate one with `openssl rand -hex 24`. It must be unique to this tenant.
3. **Code:** in the tenant's block in `src/tenants.config.ts`, add `...ticketCreateSection('<T>', env)` to its `services`. `group_id` and `ticket_form_id` are not restricted: whatever the caller sends is passed to Zendesk. Add the three variable names to `.env.example`. If the tenant is new and has no archive, its block needs only `zendesk.subdomain` besides this section.
4. **Secrets:** send the three values to DevOps as in section 5 step 4, and the API key also to the team running the caller. Confirm they are in Parameter Store before deploying.
5. **The caller** sends `X-Api-Key` and its own submission ID in `Idempotency-Key` with every request, and escapes citizens' input before putting it in `html_body`. A retry with the same `Idempotency-Key` within two hours returns the original ticket instead of creating another. A `422` means Zendesk refused the ticket and must not be retried unchanged; a `502` or `500` is retried with the same key and body.
6. **Attachments, if the form has them.** Before creating the ticket, the caller uploads each file to `POST /v1/tickets/uploads?brand_id=<brand>&filename=<url-encoded name>` with the same `X-Api-Key`, the file's MIME type as `Content-Type`, and the raw file bytes as the body. Each upload returns `{ success, token }`; the tokens (at most 10) go in `comment.uploads` on the create call. The rules the caller must follow:
   - Files are capped at **20 MB**; check the size in the form as well.
   - A token is valid for **60 minutes**, so upload when the citizen submits, right before the create call.
   - A failed upload is simply repeated. A failed create is retried with the **same** `Idempotency-Key` **and the same tokens** — never upload again for a retry, or Zendesk sees a different request under the same key and the gateway returns 409. Within two hours this is safe even after the tokens expire.
   - If no create has succeeded and the tokens are over 60 minutes old, start again: upload again and create with a **new** `Idempotency-Key`.
7. **Ingress:** the load balancer in front of the service must accept request bodies of at least 20 MB on `/v1/tickets/uploads`. Confirm this with DevOps before the first deploy that carries uploads.
8. **Deploy**, check that `POST /v1/tickets/create` and `POST /v1/tickets/uploads` answer 400 or 401 (not 404), then make one real submission: confirm the ticket lands in the right brand and group, a requester new to Zendesk is created, any uploaded file is attached to the first comment, and re-sending the same `Idempotency-Key` does not create a second ticket.

## 5c. Enabling user updates for a tenant

`/v1/users/update` lets a system outside Zendesk update an end user. It is enabled per tenant. **Users belong to the Zendesk account, not to a brand**: a tenant with this service can update any end user on its account, including citizens another institution on the same account deals with. Agents and admins can never be changed, and fields that would change who a user is or what they can do are always dropped, but which end users may be changed is not restricted. Enable it only for a tenant trusted with that reach.

1. **Zendesk side:** create an OAuth client (Admin Center, Apps and integrations, APIs, OAuth clients) on the tenant's account, kind **Confidential**, used only for user updates. Restrict its scopes to `users:read` and `users:write`. Note the client ID and secret.
2. **API key:** generate one with `openssl rand -hex 24`. It must differ from the tenant's ticket-create key.
3. **Code:** in the tenant's block in `src/tenants.config.ts`, add `...userUpdateSection('<T>', env)` to its `services`, and add the three variable names to `.env.example`.
4. **Secrets:** send the three values to DevOps as in section 5 step 4, and the API key also to the team running the caller. Confirm they are in Parameter Store before deploying.
5. **The caller** sends `X-Api-Key` and `{ "user": { "brand_id", "id" or "email", …fields } }`. A `404` for a user created in the last few seconds is retried once after about ten seconds (Zendesk's search needs a moment), or the caller uses the user's ID. A `429` is retried after the `Retry-After` seconds. A `422` is not retried.
6. **Deploy**, check that `POST /v1/users/update` answers 400 or 401 (not 404), then update one real test user: by email and by ID, and confirm an agent's email gets `404` and nothing changes.

## 5d. Archiving with OAuth instead of an API token

Zendesk no longer lets new API tokens be created, so a new archive tenant signs in to Zendesk with an OAuth client. Existing tenants keep their API tokens until they are moved over; the steps are the same.

1. **Zendesk side:** create an OAuth client (Admin Center, Apps and integrations, APIs, OAuth clients) on the tenant's account, kind **Confidential**, used only for archiving. Restrict its scopes to `tickets:read`, `tickets:write` and `users:read`, and add `side_conversations:read` if the tenant includes side conversations (section 5e). Note the client ID and secret; the full secret is shown only once.
2. **Check "Allow secure downloads" is off** (in Admin Center; search for "secure downloads"). The gateway downloads attachments without a token, because Zendesk refuses OAuth tokens on attachment URLs. With the setting on, every attachment download fails: the PDF is still filed, and the note on the ticket lists the missing files.
3. **Code:** in the tenant's block in `src/tenants.config.ts`, replace `email` and `apiToken` with
   ```ts
   oauth: {
     clientId: requireEnv('<T>_ARCHIVE_OAUTH_CLIENT_ID', env),
     clientSecret: requireEnv('<T>_ARCHIVE_OAUTH_CLIENT_SECRET', env)
   },
   ```
   and swap the variable names in `.env.example`. Keeping both is a boot failure.
4. **Secrets:** send the two values to DevOps as in section 5 step 4. For a tenant moving over, ask DevOps to remove `<T>_ZENDESK_EMAIL` and `<T>_ZENDESK_API_TOKEN` once it is deployed, and revoke the old API token in Zendesk.
5. **Deploy**, then archive one real test ticket with an attachment. The result note now shows the OAuth client's user as its author.

## 5e. Including side conversations in the PDF

Side conversations are left out of the PDF unless the tenant opts in, the same way as internal notes. No new environment variables.

1. **Zendesk side:** side conversations need the Collaboration add-on on the tenant's account. For a tenant on OAuth (section 5d), allow the archive OAuth client the `side_conversations:read` scope **before** deploying: once the option is on, the gateway requests that scope, and Zendesk refuses the whole token request if the client isn't allowed it, which stops all archiving for the tenant. A tenant on an API token needs nothing more.
2. **Code:** in the tenant's block in `src/tenants.config.ts`, set `includeSideConversations: true` in `pdf`. Every archive tenant sets it explicitly; `false` is the default.
3. **Deploy**, then archive one real ticket that has a side conversation and check the PDF has a "Hliðarsamtöl" section with every message.

With the option on, a failure to read side conversations fails the archiving request (500, Zendesk retries) rather than filing a PDF without them. The PDF holds only their text: files attached inside a side conversation are not forwarded to the archive.

## 6. Rotating a secret

No code change. DevOps updates the value in Parameter Store and restarts the service. For the Málaskrá key, update the app's secure setting on the brand at the same time. For the webhook secret, regenerate it in Zendesk first, then update Parameter Store, then restart. Requests signed with the old secret fail with 401 in between, and Zendesk retries them.

## 7. Reading the audit log

```bash
export S=<AUDIT_SECRET>
curl -H "Authorization: Bearer $S" "https://milli-mala.tooling.island.is/v1/audit?brand_id=<brand>&limit=20"
curl -H "Authorization: Bearer $S" "https://milli-mala.tooling.island.is/v1/audit?brand_id=<brand>&ticket_id=<id>"
```

Entries carry event, outcome, case number and its source, duration, PDF size, and any attachments that were skipped. No ticket content. Retention is 90 days.

**Caveat:** entries are files inside the container under `AUDIT_DIR`. Unless that path is a mounted volume, the log resets on every deploy. Treat it as recent history, not as the archive of record. Making it durable is a known next step.

## 8. Diagnosing a failure

Start with the ticket. Every attempt leaves an internal note: a tick with the case number, or a cross with a reason in Icelandic. Then the audit log for that ticket. Then the container logs, filtered by `brand_id`.

| Symptom | Likely cause | Check |
|---|---|---|
| Container will not start | Missing or invalid env var | Boot log names the variable. Compare against `.env.example`. |
| Every request for one tenant returns `400 Invalid request` | Tenant failed validation at boot, usually subdomain with a dot or a bad archive URL | Boot log. |
| `401 Invalid webhook signature` | Webhook secret mismatch | Re-copy the signing secret from the Zendesk webhook. |
| `401 Webhook timestamp expired` | Clock skew or a replayed request | Compare timestamps. Five-minute window. |
| `401` on `/v1/cases` or `/v1/attachments` | Málaskrá key mismatch | Compare the app's secure setting with Parameter Store. |
| `403 Brand mismatch` | Trigger on one brand sent a ticket belonging to another | Check the trigger's brand scope. |
| `422 missing_template` or `missing_kennitala` | Case creation requested but the ticket lacks the field | Trigger ordering, or the field IDs in config are wrong. |
| `422 missing_case_number_field_config` | Tenant has no `CASE_NUMBER_FIELD_ID` | Add it and redeploy. |
| `207 orphan_case` | Case was created in the archive but the upload or stamp failed | The case number is in the note and audit entry. File the document manually or re-run through Málaskrá with that case number. |
| Archive returns 404 on upload | Trailing slash on the base URL, or wrong path | Config. |
| Archive auth fails | Expired or wrong credential | Test the archive API directly. |
| Every attachment of an OAuth tenant is listed as failed (`download status 403`) | "Allow secure downloads" was turned on in Zendesk | Turn it off (section 5d). |
| PDFs show `[Mynd: … – tókst ekki að sækja]` and the note lists `mynd í texta: download status 403` | Same cause: pasted images are downloaded like attachments | As above. |
| A pasted image appears in the PDF only as `[Mynd: … – vistuð sem sérstakt skjal: mynd-<n>-…]` | The image is not PNG or JPEG (e.g. GIF, HEIC from an iPhone), is damaged, or is over 10 MB | Expected. The file is in the archive case under that name. |
| Archive fails with `Zendesk OAuth token request failed` in the log | Wrong client ID or secret, the client was deleted, or it lacks a scope | Check the OAuth client in Zendesk against section 5d. |
| Same ticket archived repeatedly | Trigger is not one-shot | Fix the trigger as in section 5. |
| Every archive request for a tenant with `includeSideConversations` fails with 500, and the log shows `Zendesk API error: 403` on `side_conversations` | The account lacks the Collaboration add-on, or the API user can't see side conversations | Enable the add-on, or set `includeSideConversations: false` and redeploy (section 5e). |
| Every archive request for an OAuth tenant fails just after `includeSideConversations` was turned on, with `Zendesk OAuth token request failed: 400` in the log | The archive OAuth client isn't allowed `side_conversations:read` | Add the scope to the client in Zendesk (section 5e). |
| `404 User not found` on `/v1/users/update` for a user who exists | The user is an agent or admin (never updated), or was created seconds ago and is not yet in Zendesk's search | Check the user's role in Zendesk. For a new user, retry once or send `user.id`. |
| `409 Email matches more than one user` | Two users share that email address across the account | Send `user.id` instead. |
| `429` on `/v1/users/update` | The same user was updated more than five times in a minute | Retry after the `Retry-After` seconds. |
| `413 File too large` on `/v1/tickets/uploads` for a file under 20 MB, or a 413 that is HTML rather than JSON | The load balancer's body-size limit is lower than the gateway's | Ask DevOps to raise it to at least 20 MB (section 5b). |
| `422 Ticket rejected by Zendesk validation` on `/v1/tickets/create` | An invalid field, or upload tokens older than 60 minutes | Container log for that `brand_id` shows Zendesk's error code and field names. For expired tokens, the caller uploads again and uses a new `Idempotency-Key`. |
| Red "Build and Deploy" on a merged PR | Expected for fork PRs | Nothing was deployed. Run the workflow manually. |

## 9. Network

Inbound: HTTPS from Zendesk and from the Málaskrá app in agents' browsers.

Outbound, and nothing else: `*.zendesk.com` and `*.zdassets.com` for the Zendesk API, attachment downloads and ticket-create uploads, and each tenant's archive URL. Attachment downloads are refused for any other host. Archive URLs are refused if they resolve to private or loopback ranges.

## 10. Data handling

The service is stateless. Ticket content, comments, attachments, uploaded files and the rendered PDF exist in memory for the duration of one request and are discarded. Only audit metadata is written to disk, and it contains no ticket content, names, emails, or kennitala. Attachments are capped at 50 files and 100 MB per request; anything over the cap is reported in the result note, not silently dropped. Images pasted into the text are drawn into the PDF when they are PNG or JPEG; others are sent to the archive as separate files within the same caps. Images in internal notes or side conversations are only downloaded when the tenant includes those in the PDF. Internal notes and side conversations are excluded from the PDF unless the tenant opts in.
