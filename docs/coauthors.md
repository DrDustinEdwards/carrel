# Coauthor accounts

A coauthor is a person with a role on one project (Dustin's ruling of 2026-10-10, point 2b). The Owner shares a project from its own page (the **Share** panel on a site's or a book's page) or from **People**.

**One list.** People is the allow list. Cloudflare Access only proves who is asking: it admits everyone who signs in with a one-time PIN, and the gate (`workers/gate.ts`) then refuses anyone without an active row in People (`unknown-person`, or a disabled person), and the AI door (`app/lib/mcp/door.ts`) does the same. What a person may do is their role on each project. So adding, changing or disabling a person is one change, in Carrel, and it takes effect on their next request. No Access list is kept, and no Cloudflare write token exists: Capsid's `/ops/access-sync` was removed on 2026-10-31 (it had never been called).

Tests: `test/access.test.ts` shows a valid Access token for an email Carrel does not know, and for a disabled person, is a bare 403; `test/door.test.ts` shows a disabled person is refused at the AI door.

The Owner and co-owners (`ADMIN_EMAIL`, `CO_OWNER_EMAILS`) are let in without a row, and AI agents and reviewers never come through Access (agents use a key at the AI door; a reviewer is refused at Desk).

## One-time setup (Dustin, in the Cloudflare dashboard)

1. **One-time PIN.** At **Zero Trust** > **Integrations** > **Identity providers**, make sure **One-time PIN** is on, so a coauthor with no Cloudflare account can sign in with a code Access emails them.

2. **Desk.** Desk (desk.dustinedwards.info) is guarded by the hostname Access application `carrel-desk-login` (docs/coediting.md, "Desk's Access"). Open it with **Configure** > **Policies** and make its people policy **Allow** with an **Include** rule of **Everyone** (keep `carrel-admin` beside it, so you still get in). Remove the `carrel-people` policy and rule group if they exist.

3. **The AI door.** The Access for SaaS application **Carrel AI Door** has the policy `Carrel people`. Give it the same **Allow**, **Include** **Everyone** rule. The door already checks that the signer is an active person in Carrel and only lets them do what their role allows.

Do not put a Bypass policy on either application. The daily access drift check (`site-runtime-access-drift --roster-gated`, through devkit's `access-drift.yml` with `roster-gated: true`) fails on a Bypass policy, on a rule that is neither a list nor Everyone, and on an application with no Everyone Allow policy, so a setup that has not been done reads red.

## What stays by hand

Nothing per person. Reviewers and AI agents are added in People like anyone else and are refused at Desk by their row, not by Access.

## Where the dashboard paths come from

Read on 2026-10-29:

- developers.cloudflare.com/cloudflare-one/access-controls/policies/groups/: **Zero Trust** > **Access controls** > **Policies**, the **Rule groups** tab, **Add a group**.
- developers.cloudflare.com/workers/configuration/cloudflare-access/: Worker-level Access refuses WebSockets, so Desk uses a hostname application.
- developers.cloudflare.com/changelog/post/2025-12-03-reusable-access-policies/: a production Worker gets its own reusable policy named `<worker-name> - Production`.
- developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/ and .../policy-management/: **Zero Trust** > **Access controls** > **Applications** > **Configure** > **Policies**, and **Zero Trust** > **Access controls** > **Policies** > **Configure** > **Save**; an Include rule can admit the members of a rule group.
- developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/: the **Rule group** selector, and the List Access groups endpoint for a group's `id`.
- developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/: the One-time PIN steps.
