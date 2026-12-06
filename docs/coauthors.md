# Coauthor accounts

A coauthor is a person with a role on one project (Dustin's ruling of 2026-10-10, point 2b). The Owner shares a project from its own page (the **Share** panel on a site's or a book's page) or from **People**. Carrel decides what a coauthor may do; Cloudflare Access decides whether they reach Desk at all.

Carrel does not manage Access. Capsid's `/ops/access-sync` route and its `CF_ACCESS_SYNC_TOKEN` were removed on 2026-10-31 with no replacement, so Carrel's own sync (and the sync status on **People**) is gone. A person is allowed through Access by hand, in the `carrel-people` rule group; **People** and the Share panel say so after an add.

The people to allow are every active person with a role on at least one project. Leave out AI agents (they use a key at the AI door), reviewers (the AI door only) and the Owner, whom Desk's own policy admits directly, so no change here can lock Dustin out.

## One-time setup

Do these in order. Each step says who does it and where.

1. **Dustin: create the rule group.** In the Cloudflare dashboard, go to **Zero Trust** > **Access controls** > **Policies**, select the **Rule groups** tab, then **Add a group**, named exactly `carrel-people`. Give it an **Include** rule with the **Emails** selector for each coauthor's address.

2. **Dustin: let the group into Desk.** Desk (desk.dustinedwards.info) is guarded by the hostname Access application `carrel-desk-login` (docs/coediting.md, "Desk's Access"). Its policy `carrel-admin` also guards the AI door's login (`carrel-mcp-login`), so do not add the group there. Instead, open `carrel-desk-login` with **Configure**, go to **Policies**, select **Create new policy** named `carrel-people` with Action **Allow** and an **Include** rule with the **Rule group** selector and the value `carrel-people`, then **Save**. The application keeps `carrel-admin` beside it, so you still get in.

3. **Dustin, if it is not on yet: one-time PIN.** A coauthor with no Cloudflare account signs in with a code Access emails them. Turn it on at **Zero Trust** > **Integrations** > **Identity providers** > **Add new identity provider** > **One-time PIN**.

Then, for each new coauthor, add their email to the `carrel-people` group's Emails rule; remove it when they are disabled or lose their last role.

## What stays by hand

- The AI door (carrel-mcp.dustinedwards.info) has its own Access for SaaS application and its own policy, `Carrel people`. Carrel does not touch it, so a coauthor who will use Carrel from Claude is still added to that policy by hand (People says so). Adding `carrel-people` to that policy too would let every coauthor reach the AI door. That needs Dustin's ruling first.
- Reviewers and AI agents are never added to `carrel-people`.

## Where the dashboard paths come from

Read on 2026-10-29:

- developers.cloudflare.com/cloudflare-one/access-controls/policies/groups/: **Zero Trust** > **Access controls** > **Policies**, the **Rule groups** tab, **Add a group**.
- developers.cloudflare.com/workers/configuration/cloudflare-access/: Worker-level Access refuses WebSockets, so Desk uses a hostname application.
- developers.cloudflare.com/changelog/post/2025-12-03-reusable-access-policies/: a production Worker gets its own reusable policy named `<worker-name> - Production`.
- developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/ and .../policy-management/: **Zero Trust** > **Access controls** > **Applications** > **Configure** > **Policies**, and **Zero Trust** > **Access controls** > **Policies** > **Configure** > **Save**; an Include rule can admit the members of a rule group.
- developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/: the **Rule group** selector, and the List Access groups endpoint for a group's `id`.
- developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/: the One-time PIN steps.
