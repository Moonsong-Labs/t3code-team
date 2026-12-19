# Team Owner Production Setup Guide

The immutable creator of a Personal Team may run their own threads and terminals on their own host server using their own local providers, unless `--team-hub-only` is explicitly enabled. Other members cannot create or execute threads on that host: they can read shared context, fork to their own local environment, submit pending notes, and sync their own locally executed threads. Shared providers, remote runners, shared schedules, and automated cross-member execution remain forbidden.

Professional Teams support commercial and multi-agent workflows through authorized API-based providers only. The execution and deployment instructions below apply to Professional Teams. Personal consumer OAuth subscriptions cannot be registered as team providers. The team type is selected at creation and cannot be changed. See [AI Provider Compliance & Safety](../../COMPLIANCE.md).

[AI Provider Compliance & Safety](../../COMPLIANCE.md) — share knowledge, not subscriptions.

## Read Shared Context from a Local Agent

Authorize MCP access while signed in as your own team member. Team MCP sign-ins are bound to that member and retain the approved permission ceiling (including after role changes in Professional Teams); anonymous pairing codes cannot grant team context access.

For a Personal Team, authorize a **read-only** linked-environment connection from your own local environment. It can use `t3_thread_list`, `t3_thread_search`, and `t3_thread_read` to consult textual conversation histories permitted by your Views. It cannot observe terminals or runtime traces, operate the host, or send instructions to another agent. The Personal Team hub cannot attach remote runners or forward into private peer environments.

## Single-Account (Trusted Team) and Split Hub/Runner

For Professional Teams, without `--team-hub-only`, the Team Server runs in **Single-Account (Trusted Team)** mode: one OS account, one server process, with agents running on that account. There is no OS-level privilege separation between agents and the team control plane. Use it only when every teammate is trusted; agents can access the server account's files and processes.

Personal GitHub PAT, OAuth, and GitHub App user credentials stay in server memory, bound to the WebSocket session that shared them. Closing the app or losing its last socket immediately removes that session's access and refresh tokens and stops GitHub access. For turns running on the shared server, GitHub requests can wait up to 60 seconds for the same desktop session to share the same personal access token again. Disconnecting GitHub explicitly or changing the token revokes access for those turns. Overlapping reconnect sockets are counted independently. Another connected device can keep its own share. Old persisted member credentials are never read in this mode. Refresh happens only while a share remains connected.

The desktop app can remember a PAT in its **personal local backend's** secret store and share it automatically on reconnect. Disconnect GitHub clears that local auto-share. Browser-only sign-in lasts for the active connection; reconnect and sign in again. OAuth and Device Flow also remain temporary on the shared server. The team automation GitHub account and team GitHub App configuration remain persisted.

Personal scheduled tasks must run in a local environment. The shared server refuses creating, editing, enabling, running, or firing member-owned tasks; legacy tasks can still be paused or deleted. Owners, admins, and moderators can choose the shared environment for **non-privileged team-owned** tasks, which use shared team model providers and the optional team automation GitHub account. They never use a member's personal GitHub connection. Locked or elevated tasks remain owner/admin-only; moderators can only pause such readable tasks in an emergency. In Split Hub/Runner mode, team-owned tasks remain owner/admin-only. Choose a local environment for personal accounts.

**Split Hub/Runner** (`--team-hub-only`) keeps the dedicated privileged hub account and unprivileged runner account. Member GitHub credentials remain encrypted on the hub and support offline refresh for runner-hosted member scheduled tasks. Use this topology when OS-level isolation is required; see [Hub/Runner deployment](./hub-runner-deployment.md).

The Personal Team section below covers creator hosting. The remaining Professional Team sections walk an **owner** (or **admin**) through setting up a T3 Code Team Server cleanly for production: hosting & HTTPS, team creation, shared model providers, creating and registering a production **GitHub App**, configuring Views & environments, onboarding teammates, and connecting mobile clients.

---

## Hosting a Personal Team (Direct WebSocket & Reverse Proxy HTTPS/TLS)

Personal Teams have **no roles**: only the immutable server **creator** and equal **members**.
The creator alone administers invites, member passwords, suspension/removal, workspace settings,
Views and host project assignment. The `owner`, `admin`, `modo` and `regular` hierarchy applies
**only to Professional Teams**. Personal View read rules select **Everyone** or **Specific members**;
there are no role-based read or posting rules.

The creator has no control over another member's threads or local environment. When a View permits
it, the creator may read/search shared text, fork it locally, follow or snooze it for themselves,
and submit a pending Cross-Thread Note. They cannot post, steer, interrupt, manage queues, rename,
archive, delete, lock or move a peer's thread, or resolve its notes. Only that thread's member can
choose its View, unsync/delete it, or individually review and explicitly approve/edit/reject notes.
Server administration never grants access to a member's machine or agent.

A Personal Team creator can use the same `t3server` for their own **unassigned personal
projects**, with normal provider selection, threads, terminals, MCP tools, and personal scheduled
tasks. These projects, conversations, and schedules remain private and invisible to every
colleague, including members with legacy privileged role values. The `me` workspace contains these
projects; the team circle contains explicitly assigned projects. Assigning a project shares its
conversations according to its View; unassigning it immediately removes colleagues' access.
Team-owned schedules and schedules targeting assigned projects are unavailable on Personal Teams.
`--team-hub-only` also disables the creator's local execution and personal schedules.

**Personal Team colleagues connect over HTTPS and direct WebSocket (`wss://`), not SSH. Never
grant colleagues SSH access to your personal server.** They can read shared conversation text,
fork it to their own machine, and leave notes for individual human approval. Their accounts and
subscriptions stay on their own machines.

**It is the T3 Server hoster's responsibility to place an HTTPS/TLS reverse proxy in front of
`t3server`.** Bind the backend to `127.0.0.1:3773`, expose the proxy on HTTPS, and forward both
HTTP and WebSocket traffic (including `/ws`). Do not expose the unencrypted backend port publicly.
Point your domain's DNS at the proxy. Use Caddy, Nginx, Traefik, or an equivalent TLS proxy.

Caddy automatically obtains and renews a certificate for a publicly reachable domain:

```caddyfile
t3.example.com {
    reverse_proxy 127.0.0.1:3773
}
```

Nginx, with certificates provisioned and renewed by your certificate manager:

```nginx
# Inside the http {} context:
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}
server {
    listen 80;
    server_name t3.example.com;
    return 301 https://$host$request_uri;
}
server {
    listen 443 ssl;
    server_name t3.example.com;
    ssl_certificate /etc/letsencrypt/live/t3.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/t3.example.com/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:3773;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
    }
}
```

When managing the server through localhost or a LAN address, set **Settings → Teams → Public
server URL (HTTPS)** to `https://t3.example.com`. New desktop and web invite links then use that
public address. Both clients connect directly without creating an SSH tunnel.

The creator must set a **different member password for every single-use invite**, either manually
(8–256 characters) or with **Generate password**. Send the invite link and password separately;
passwords are never embedded in URLs and the server stores only salted scrypt hashes. The member
opens the link in T3 Code Team or the web app, enters their pseudo and password, and joins.
Existing members use **Sign in with password** with the server URL, pseudo, and password on a new
device or after being signed out. The creator can reset a non-creator member's password in
**Settings → Teams → Members**; this immediately revokes that member's sessions on all devices.
Too many sign-in attempts temporarily block further attempts.

Legacy Personal Team invites without a password cannot be redeemed: revoke and recreate them.
For legacy members without a password, use **Reset password** before they sign in again.
Professional Teams use SSH access and have no member passwords, password login, or password reset.

## 1. Choose a Deployment Topology & HTTPS Setup

### Deployment options

- **Small / trusted team (single server):** Run a single `t3server` hosting both the team control plane and the default execution environment.
- **Production / shared company server (recommended):** Run **`t3hub` (`--team-hub-only`)** under a dedicated OS user (`chmod 700`) and attach an unprivileged loopback **`t3runner`** for agent execution so agents cannot access the team database, invites, or encrypted credentials. See [hub-runner-deployment.md](./hub-runner-deployment.md) for systemd units, `bwrap` sandboxing, and `/proc` `hidepid=2` hardening.

### HTTPS & Reverse Proxy requirements

- Serve your Team Server over **HTTPS** (via Caddy, Nginx, Traefik, or Tailscale Serve), e.g. `https://t3.example.com`. GitHub requires HTTPS for non-`localhost` OAuth callback URLs.
- Forward both HTTP and WebSocket upgrades (`/ws`) to the Team Server.
- **Do not put an external Basic Auth or SSO wall in front of `/api/team/github/oauth/callback`** — GitHub redirects users' browsers directly to that endpoint during OAuth sign-in, and T3 Code validates the signed `state` + PKCE `code_verifier` (plus a confirmation code for cross-origin apps) server-side.
- If your Team Server is **only reachable on a private LAN or Tailscale** without a public/browser-accessible callback URL, enable **Device Flow** on your GitHub App (Step 3 below) so teammates can connect using a one-time code instead.

---

## 2. Initialize Your Team & Workspace Branding

1. Connect your T3 Code Team desktop or web client to your Team Server.
2. Open **Settings → Teams** and click **Create Team**.
3. Enter:
   - **Team name** (required, e.g. `Acme Engineering`).
   - **Your pseudo** (your unique handle in the team, e.g. `alice`, shown as `alice: <title>` on your threads).
4. Once created, you become the team's initial **`owner`**.
5. _(Optional)_ In **Settings → Teams → Overview**, customize the **Team logo** (monogram + color, emoji, Lucide icon, or an uploaded PNG/JPEG/WebP/sanitized SVG image ≤ 256 KB). All teammates see it in their left-sidebar workspace circle switcher (`me` + teams).
6. Assign shared repositories to the team via **Project Settings** or when creating/cloning a project (toggle **Assign to team**).

---

## 3. Configure Team Model Providers (Once on the Team Server)

For Professional Teams, an **`owner` or `admin` configures authorized API credentials on the Team Server**. Teammates never enter those API keys on their laptops. Team projects automatically provision isolated `team:<teamId>:*` profiles and never fall back to personal subscriptions.

Use an upstream base URL without embedded credentials, query parameters, or fragments. Enter the key in **Company API key (write-only)**. Changing the upstream URL, authentication header, or header prefix requires entering the key again. The proxy accepts model discovery, inference, token counting, and embedding requests. Use the provider's own console for account management.

Open **Settings → Teams → Providers & GitHub → Team Providers → + Add Provider**:

| Delivery strategy | When to use                                                                                                                                    | How it works                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **`proxy`**       | API-key / gateway providers (Anthropic API or enterprise gateways, OpenAI API, Gemini API / Antigravity `gemini-api-key`, OpenRouter, LiteLLM) | Execution environments call `/api/team/provider-proxy/:id/*` using the member's team session; the real API key never leaves the Team Server. |

- **Antigravity (`gemini-api-key` proxy):** Select the **Antigravity (Gemini)** driver with `proxy` delivery (`https://generativelanguage.googleapis.com`, header `x-goog-api-key`, empty prefix). Each session receives a short-lived ephemeral proxy token via `GEMINI_API_KEY`; the real upstream Gemini API key stays on the Team Server.
- **Claude Code (`claudeAgent`) enterprise gateways:** Point **Upstream base URL** at your organization's Anthropic-compatible gateway (for example `https://train.msldev.io`) and set **Auth header** / **Header prefix** as required (`Authorization` + `Bearer `, or `x-api-key` + empty prefix). Ambient `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` are stripped from isolated team profiles.

### 3.1 _(Optional)_ ChatGPT Codex & Google Antigravity Team / Enterprise Seats

For Professional Teams, owners and admins can configure subscription-backed **ChatGPT Codex** and **Google Gemini / Antigravity** seats under **Settings → Teams → Providers & GitHub → Team providers** (both default to **Disabled**):

#### ChatGPT Codex seats (`disabled` | `shared` | `per_member`)

- **Seat per team member (`per_member`):** Each teammate with an eligible ChatGPT Business (including Business Premium), Team, Enterprise, or Edu plan connects their **own** account via Device Code sign-in into a dedicated per-member `CODEX_HOME` on the Team Server (`<stateDir>/team-member-profiles/<teamId>/<memberId>/codex/`) and, optionally, on their own local device for local team threads. In **Single-Account** mode, an owner or admin can also connect an optional **Team scheduled threads Codex account** (`<stateDir>/team-automation-profiles/<teamId>/codex/`) used exclusively by team-owned scheduled threads (`owner_kind = 'team'`).
- **Shared seat for the whole team (`shared`, Single-Account mode only):** An owner or admin connects one eligible ChatGPT account on the Team Server (`<stateDir>/team-automation-profiles/<teamId>/codex/`). All active team members and team-owned scheduled threads share that server-side Codex seat. Shared credentials never leave the Team Server and are never proxied to local devices or `--team-hub-only` hubs.
- Personal plans, unknown plans, and API keys are ineligible for Codex seat login.
- Switching from `per_member` to `shared` immediately signs out and purges every member's isolated Codex credentials on the Team Server, and purges local device credentials on their next binding sync. Disabling Codex seats or deleting the team purges all member and shared/automation Codex credentials.

#### Google Gemini / Antigravity Team & Enterprise seats (`disabled` | `shared` | `per_member`)

- **Seat per team member (`per_member`):** Each teammate connects their own Google account into an isolated per-member `GEMINI_HOME` on the Team Server (`<stateDir>/team-member-profiles/<teamId>/<memberId>/antigravity/`) and optionally on their own local device for local team threads. In **Single-Account** mode, an owner or admin can also connect an optional **Team scheduled threads Antigravity seat** (`<stateDir>/team-automation-profiles/<teamId>/antigravity/`).
- **Shared seat for the whole team (`shared`, Single-Account mode only):** An owner or admin connects one Google account on the Team Server (`<stateDir>/team-automation-profiles/<teamId>/antigravity/`) shared by all active members and team-owned scheduled threads on the Team Server (never distributed to local devices or `--team-hub-only` hubs).
- **Sign-in methods:** Choose **Google OAuth (`oauth-personal`)** or **Gemini Enterprise / Google Cloud (`oauth-business`)** (requires both a Google Cloud Project ID and a Location; the UI defaults Location to `global`). Changing the sign-in method or Google Cloud settings, switching modes, suspending/removing a member, or deleting the team immediately purges affected isolated `GEMINI_HOME` credentials on the Team Server and purges local device credentials on their next binding sync.
- Team skills and pre-prompts materialize automatically into each connected isolated Codex and Antigravity seat profile.

### 3.2 Migrating an Existing Shared Upstream Server to a Professional Team

Stop the upstream server and back up the state directory. Rehearse on an offline copy of `statev2.sqlite` with its sibling `environment-id`. If that file is unavailable, supply `environmentId` in the config. Run the commands from the checkout using the repository's Node version.

Create a local `migration.json` with the actual member names and upstream instance IDs. For example, this config assigns all live projects and keeps Codex accounts separate.

```json
{
  "team": { "name": "Acme", "allowMemberCodexLogin": true },
  "members": [
    { "pseudo": "alice", "role": "owner", "githubLogin": "alice-gh" },
    { "pseudo": "bob", "role": "regular", "aliases": ["robert"] }
  ],
  "threadOverrides": { "legacy-thread-id": "bob" },
  "projectRepoIdentityKeys": { "project-id": "github.com/acme/app", "local-only-id": null },
  "remapThreadProviders": true,
  "providerInstanceMap": {
    "antigravity": "antigravity",
    "claudeAgent": "claudeAgent",
    "codex": "member-codex"
  }
}
```

- Omit `projectIds` to assign all non-deleted projects. An array selects only the listed live projects, and `[]` skips project assignment. This filter does not restrict thread or task migration.
- Existing nonempty repository keys win. For missing keys, `projectRepoIdentityKeys` accepts a key such as `github.com/acme/app` or `null` to skip lookup. Specify the actual host here for checkouts that use an SSH alias. Otherwise the tool reads the local Git `origin` at the recorded workspace path. Missing checkouts or origins leave the project assigned without a key. Check these projects before enabling local repository matching. You can rerun with the checkouts mounted or with explicit keys.
- A short target such as `claudeAgent` becomes `team:<teamId>:claudeAgent`. Explicit IDs for the destination team and templates such as `team:{{teamId}}:company-claude` also work. Use the source IDs you will configure under Team Providers. Tasks always use the map. Attributed threads use it only when `remapThreadProviders` is true. Rerunning preserves qualified targets and repairs any stale thread provider fields for those targets.
- `member-codex` is reserved. Interactive turns use the acting member's login. Imported scheduled tasks and their bound threads use the separate Team scheduled threads account. Neither login can substitute for the other. The migration copies no credentials and creates no providers.

Preview the plan without writing. Use `--json` to inspect individual owners and provider targets. A newly generated team ID is provisional until apply. For a stable preview you can specify `team.id`.

```sh
node apps/server/scripts/migrate-upstream-to-team.ts --db /path/to/statev2.sqlite --config migration.json --dry-run --json
```

Review matches by title prefix, alias and parent thread. Resolve unmatched threads with `threadOverrides` (member pseudo or `scheduled`) or an intentional `fallbackMemberPseudo`. Check the enabled schedules and their target providers before restarting. Apply with the server stopped, then repeat the preview to verify zero outstanding remaps.

```sh
node apps/server/scripts/migrate-upstream-to-team.ts --db /path/to/statev2.sqlite --config migration.json --apply
node apps/server/scripts/migrate-upstream-to-team.ts --db /path/to/statev2.sqlite --config migration.json --dry-run
```

On the Team server, configure the matching Claude gateway and Gemini proxy as described above. Connect the dedicated Codex automation account in **Settings → Teams → Providers & GitHub** and have members sign in individually. Issue one-time **Sign-in links** from **Settings → Teams → Members**. Keep the backup until you have verified access and scheduled runs.

---

## 4. Create & Register the Production GitHub App

Each teammate authenticates with their own GitHub account so commits, pushes, PRs, and reviews happen under their real GitHub identity (via the per-turn credential broker).

**Creating a GitHub App is strongly recommended over an OAuth App** because it gives fine-grained repository permissions, short-lived 8-hour user tokens paired with **6-month `refresh_token`s** that the Team Server refreshes while connected in Single-Account mode, or offline in Split Hub/Runner mode, and built-in **Device Flow**.

### 4.1 Create the GitHub App on GitHub

Go to **Organization Settings** (recommended for a company team; or your personal GitHub **Settings** if you have no org) → **Developer settings** → **GitHub Apps** → **New GitHub App**:

- **GitHub App name:** e.g. `T3 Code — Acme Engineering`
- **Homepage URL:** `https://<your-team-server>` (e.g. `https://t3.example.com`)
- **Callback URL:**
  ```text
  https://<your-team-server>/api/team/github/oauth/callback
  ```
  _(Must match the exact **Authorization callback URL** displayed in T3 Code Team's **Settings → Teams → Providers & GitHub**—same scheme, host, and port, no extra trailing slash.)_
- **Expire user authorization tokens:** **Checked** _(enabled by default; produces 8 h access tokens + 6-month refresh tokens managed automatically by the Team Server)_.
- **Request user authorization (OAuth) during installation:** Optional (leave unchecked).
- **Enable Device Flow:** **Checked** _(required for connecting from private LAN/Tailscale servers or headless flows via one-time code)_.
- **Webhook:** **Uncheck "Active"** _(T3 Code does not require GitHub webhooks for OAuth authentication)_.

#### Required Permissions

- **Repository permissions:**
  - **Metadata:** `Read-only` _(required automatically)_
  - **Contents:** `Read and write` _(clone, fetch, push, commits, branches)_
  - **Pull requests:** `Read and write` _(create, review, comment, merge PRs)_
  - **Issues:** `Read and write` _(read, create, comment, close issues)_
  - **Checks** & **Actions:** `Read-only` _(set to `Read and write` if agents should be able to re-run CI checks)_
  - **Workflows:** `Read and write` _(only if agents should be permitted to edit `.github/workflows/*`)_
- **Account permissions:**
  - **Email addresses:** `Read-only` _(automatically populates each member's Git commit email)_
- **Where can this GitHub App be installed?** Select **Only on this account** for a private team.

Click **Create GitHub App**.

### 4.2 Generate Client Secret & Install the App on Your Repositories

On the newly created GitHub App page:

1. Copy the **Client ID** (starts with `Iv...`).
2. Click **Generate a new client secret** and copy the **Client Secret** immediately.
3. **Install the App on your organization / repositories (do not skip this step):**
   - Open the **Install App** tab in the left sidebar of your GitHub App settings.
   - Click **Install** next to your organization (or account) and choose **All repositories** or select the specific repositories your team uses.
   > [!IMPORTANT]
   > With GitHub Apps, user-to-server OAuth tokens can **only** access repositories where the GitHub App is installed—even if the signed-in user has access to those repositories on GitHub. If `git push` or `gh` returns `404` / `403`, verify the App is installed on that repository.

### 4.3 Register the GitHub App in T3 Code Team

1. Open **Settings → Teams → \<Your Team\> → Providers & GitHub**.
2. In the **GitHub OAuth / App** section:
   - **Mode:** `GitHub App`
   - **Client ID:** paste the `Iv...` Client ID
   - **Client Secret:** paste the Client Secret
   - _(GitHub Enterprise Server only: click **Enterprise URLs** and set your custom GitHub Web and API base URLs.)_
3. Verify the read-only **Authorization callback URL** shown by T3 Code Team matches the Callback URL configured in GitHub.
4. Click **Save configuration**.

### 4.4 How Teammates Connect Their GitHub Accounts

Right after joining a shared team, teammates are prompted with a non-blocking **GitHub setup** dialog (with a **Skip for now** option). If skipped, a prominent orange warning banner appears above the composer on team drafts/threads reminding them that GitHub actions are unavailable, with a one-click link to finish setup.

Each member can also manage their GitHub connection anytime under **Settings → Teams → \<Your Team\> → Providers & GitHub** and choose one of:

- **Connect with GitHub** (browser OAuth + PKCE; when using a separate web origin such as `app.t3.codes`, paste the one-time confirmation code shown on the callback page to finish linking).
- **Connect via Device Code** (opens `github.com/login/device` and enters the displayed code—works even when the Team Server is behind a private Tailscale/LAN address).
- **Use a Personal Access Token instead** (fine-grained PAT fallback if preferred).

Members can optionally override their **Git author name** and **Git author email** under **Git commit author overrides**.

> [!NOTE]
> Personal Teams do not apply shared skills or pre-prompts to local agents. Use pending Cross-Thread Notes for instructions, with individual review and explicit approval by the thread owner.

> Professional Teams include a default editable English pre-prompt (**"GitHub access via T3 Code tools"** under **Settings → Teams → Skills & Pre-prompts**) instructing agents across all harnesses to use T3 Code's per-turn authenticated GitHub MCP tools (`github_status`, `github_search`, `pull_request_*`, `ci_logs`, `ci_rerun`, `*_issue`) rather than ambient `gh` CLI credentials.

### 4.5 _(Optional)_ Configure a Dedicated Team Automation GitHub Account

Team-owned scheduled tasks (`scheduled: <title>`, created by `owner`/`admin`) **never** borrow a human member's GitHub credentials.

- If your team-owned scheduled tasks need GitHub access (e.g. triaging issues or opening automated PRs), configure a dedicated bot/service account fine-grained PAT under **Team Automation GitHub Account** in **Settings → Teams → Providers & GitHub**.
- Only Team-owned tasks running on the Team server use the bot account. The server handles authorized GitHub API calls, including issues, reviews, CI and pull requests for published branches. Shell commands and remote runners never receive the bot token. Use a member account for authenticated Git fetches and pushes.
- If you leave it unconfigured, team-owned scheduled tasks still run cleanly with **no GitHub credentials** (ideal for read-only analysis, checks, or reporting).
- In Split Hub/Runner mode, member-owned scheduled tasks (`<pseudo> (scheduled): <title>`) automatically use the creator's own GitHub connection (auto-refreshed offline via the GitHub App `refresh_token`).

---

## 5. Configure Views, Environments & Invite Teammates

The role hierarchy in this section applies **only to Professional Teams**. Personal Teams use the creator/member model above.

### Views (visibility & posting rules)

Open **Settings → Teams → Access & Environments → Views**:

- The built-in **Default View** is readable and postable by all team members.
- Create additional Views (e.g. `Admins`, `Security`, `Read-only Broadcast`) with independent **Read** and **Post** rules by role and/or specific member IDs.
- Remember: thread creators can always post in their own _unlocked_ threads; locking a thread (`owner`/`admin`) restricts posting to `owner` and `admin` only.

### Professional Team environments

Open **Settings → Teams → Access & Environments → Environments**:

- In `--team-hub-only` mode, attach your loopback `t3runner` (see [hub-runner-deployment.md §3](./hub-runner-deployment.md#3-attach-t3runner-to-t3hub-over-loopback)).
- Attach any additional remote `t3server` hosts (e.g. GPU box, staging host) and configure per-environment ACLs (default: all roles; optionally restrict to specific roles/members).

### Professional Team invites & roles

Open **Settings → Teams → Overview & Members → Invites**:

1. Pick the granted **role** (`regular`, `modo`, `admin`, or `owner`—up to your own role), optional **prefilled pseudo**, **max uses**, and **expiration** (hours).
2. Share the generated invite link (`t3code-team://team/join?server=...` for HTTP/HTTPS or `t3code-team://team/join?ssh=<host>&token=...` for direct desktop SSH) or have the member join manually in Settings using the server URL or SSH host and invite token.

For direct SSH invites, share the server’s host key fingerprint over a trusted channel. For ED25519, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server. On a first connection, T3 Code Team shows the fingerprint in the desktop app. Compare the key type and the entire fingerprint with the owner’s copy before choosing **Trust host & continue**. OpenSSH saves the key in your local `known_hosts`.

If `StrictHostKeyChecking yes`, `ProxyJump`, or `ProxyCommand` is set, preverify the server (and any jump hosts) in a terminal according to your SSH policy. If the key changed, stop and confirm the rotation with the owner before following the terminal recovery instructions. The app never offers to replace a changed key.

These execution and infrastructure permissions apply to Professional Teams. In a Personal Team, only the immutable creator can execute their own host threads, and shared skills, pre-prompts, providers, runners, and schedules remain unavailable. Personal Teams do not allow role changes or transfer of host ownership.

| Role          | Typical use                    | Key permissions                                                                                                                                                                                                                                                         |
| ------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`owner`**   | Team creator / principal admin | Manage owners and delete the team (at least one active `owner` is always required).                                                                                                                                                                                     |
| **`admin`**   | Infrastructure / lead admin    | Manage Views, lock threads, Team Providers, GitHub App/Automation account, Environments/ACLs, Team-owned scheduled tasks, Team logo, invite up to `admin`.                                                                                                              |
| **`modo`**    | Tech lead / moderator          | Invite up to `modo`, move thread Views, manage Team Skills & Pre-prompts, `Interrupt` unlocked turns, pause/delete member scheduled tasks, manage non-privileged team-owned scheduled tasks in Single-Account mode; emergency-pause readable team tasks in either mode. |
| **`regular`** | Standard team member           | Create local & remote team threads, follow/unfollow & per-member snooze, leave Thread Notes, create/manage own member scheduled tasks (`<pseudo> (scheduled): `).                                                                                                       |

---

## 6. Configure Professional Team Skills, Pre-Prompts & Scheduled Tasks

- **Team Skills & Pre-prompts** (**Settings → Teams → Skills & Pre-prompts**, manageable by `owner`/`admin`/`modo`):
  - **Professional Teams only:** Add pure-Markdown skills (`SKILL.md` + optional Markdown/text references—no executable scripts) scoped to `*` (all providers) or a specific driver (`codex`, `claudeAgent`, `opencode`, or `pi`). They auto-sync to teammates' isolated `team:<teamId>:*` profiles without modifying personal `~/.gemini` / `~/.codex` / `~/.claude`, giving team skills precedence on slug collision.
  - Add **`thread`**-scoped pre-prompts (injected once per session, prefix-cached) and short **`turn`**-scoped pre-prompts (re-injected every turn; keep Codex turn pre-prompts under 4,000 bytes).
- **Scheduled Tasks** (**Settings → Scheduled Tasks**):
  - **Team-owned (`scheduled: <title>`):** Created/edited/run by `owner`/`admin`, and by `modo` for non-privileged tasks in Single-Account mode. Locked/elevated tasks and Split Hub/Runner team tasks stay owner/admin-only; moderators can pause readable tasks in emergencies. Uses the Team Automation GitHub account (or none).
  - **Member-owned (`<pseudo> (scheduled): <title>`, Split Hub/Runner only on shared infrastructure):** Created by any active member; visible to everyone with View + Environment access (webhooks redacted); editable/`Run now` strictly by the creator; pausable/deletable by `owner`/`admin`/`modo`; inherits creator's live permissions and offline auto-refreshed GitHub credentials (fails closed with a reconnect alert if the creator's GitHub grant expires/revokes).

---

## 7. Connect the Official Upstream Mobile App

No custom mobile build is needed—teammates install the official upstream T3 Code iOS/Android app:

1. From Desktop or Web, each member opens **Settings → Teams → Mobile** (or **Connect mobile**) to generate a member-bound pairing QR code.
2. Scan the QR code in the official T3 Code mobile app. The mobile session automatically inherits the member's pseudo, role, Views, Follows, per-member Snooze state, filtered push notifications, and GitHub identity.
3. Configure **Visible threads on upstream mobile** (`My threads + followed` by default, or `All accessible team threads`) from Desktop/Web Settings.

---

## 8. Production Verification Checklist & Troubleshooting

### Pre-launch checklist

- [ ] Team Server reachable over **HTTPS** (and `/api/team/github/oauth/callback` not blocked by external proxy auth).
- [ ] If using a shared host, **`t3hub --team-hub-only`** runs as a dedicated `chmod 700` OS user with **`t3runner`** attached over loopback.
- [ ] **GitHub App** created with **Expire user authorization tokens** + **Enable Device Flow** enabled, **Client Secret** saved, and **App installed on your organization's repositories**.
- [ ] At least one **Team Provider** configured and verified on both a remote thread and a teammate's local thread.
- [ ] At least **two `owner`s** (or a backed-up recovery admin) so the team cannot be orphaned.
- [ ] Regular backups scheduled for the Team Server's data directory (`statev2.sqlite` + secret store).

### Common issues

| Symptom                                                                     | Cause & Fix                                                                                                                                                                              |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git push` or `gh pr create` returns `404` / `403` after GitHub App sign-in | The GitHub App was created, but not **installed** on that org/repository. Open **GitHub App → Install App** and grant access to the target repos.                                        |
| GitHub OAuth returns `redirect_uri_mismatch`                                | The Callback URL in GitHub App settings does not match `https://<team-server>/api/team/github/oauth/callback` verbatim (check `https://`, hostname, port, and trailing slash).           |
| OAuth callback fails on a private Tailscale/LAN server                      | Browser cannot reach the callback or GitHub rejects non-HTTPS URLs. Use **Connect via Device Code** (ensure **Enable Device Flow** is checked on the GitHub App).                        |
| Member's offline scheduled task fails with `"GitHub reconnect required"`    | The member's GitHub App refresh token (6 months) or PAT expired, or was revoked on GitHub. Have the member click **Reconnect with GitHub** in **Settings → Teams → Providers & GitHub**. |
| Teammate cannot see an attached runner or a View                            | Check **Settings → Teams → Access & Environments** and verify the member's role or `memberId` is included in both the environment's `accessRule` and the View's `readRule`.              |

## Professional Teams: Web-only teammates over an SSH tunnel

No desktop app or local T3 environment is required. Keep a tunnel to the team server running:

```sh
ssh -L 3773:127.0.0.1:3773 <server>
```

Open `http://localhost:3773` in your browser. The pairing page shows **Join your team**:
enter the invite token (or paste a web invite or `t3code-team://` invite) and choose
an unused pseudo. You can also open a web invite directly. If port 3773 is busy,
choose another local port, for example `-L 4773:127.0.0.1:3773`, and open
`http://localhost:4773` instead.

Joining creates a 90-day HttpOnly browser session for your member identity. The
browser opens the team workspace directly; it does not create a personal workspace
or ask you to configure providers on your machine. Threads, files, diffs, terminals,
notes, scheduled tasks and settings use the team server and your role's permissions.

Connect GitHub in the onboarding dialog or **Settings → Teams → Providers & GitHub**.
Browser OAuth uses the forwarded browser origin; the GitHub OAuth application's
callback must allow that origin and port. Device flow and a fine-grained PAT are
also available. Skipping GitHub setup leaves the composer reminder so you can
connect later.

If you clear cookies or use a different browser, ask an owner or admin for a
**Sign-in link** from **Settings → Teams → Members**. Open the web link through
your tunnel (adjust its local port to match yours), confirm **Sign in as your
pseudo**, and resume the same member identity, threads and GitHub connection.
Sign-in links expire after 24 hours and work once. Suspending or removing a member
invalidates outstanding links. Admins can only issue links within their role ceiling.
Treat invite and sign-in links as credentials; share them privately.

Admins using the browser receive web links on their current origin, including
`localhost` over SSH. Desktop admins receive web links on the selected team server's
origin; teammates may need to substitute their forwarded origin. The standalone
Linux server remains `t3`, with home `~/.t3` and default port `3773`.

The desktop app is **T3 Code Team**, uses `~/.t3-team`, port `3774`, and installs
its optional CLI as `t3-team`. It can coexist with upstream T3 Code. Only
`t3code-team://` and `t3code-team-dev://` links open this app; upstream schemes are
not accepted.

### Desktop: separate or unified

T3 Code Team runs alongside T3 Code by default: its data is in `~/.t3-team`,
its Electron profile is `t3code-team`, its backend uses port `3774`, and its
links and CLI use `t3code-team://` and `t3-team`.

When upstream data is detected on a fresh install, choose **Separate app — Teams
only** (recommended) to connect to a team without enabling a personal workspace.
The local Team backend remains available for local threads and scheduled tasks.
Choose **Unified app — Personal + Teams** to import upstream personal data.
Quit upstream T3 Code first; use **Check again** after quitting.

Import copies the database, settings, secrets, attachments and providers. It leaves
upstream data and Electron profiles untouched. Existing worktrees and projects stay
where they are so absolute paths continue to work. Saved remote environments and
SSH targets are retained when the upstream connection catalog can be decrypted, and
imported remote environments need re-authentication because upstream Keychain
credentials cannot be decrypted by Team.

Settings → Teams shows the current mode, lets you toggle the personal workspace,
and offers a later import. Replacing existing local data requires confirmation;
a recovery copy of the previous Team state is kept beside `userdata`. A custom
`T3CODE_HOME` disables automatic upstream setup and import. Existing configured
Team installs are not prompted again.

Existing Team remote connections are preserved during a late import. Current
upstream connection catalogs are imported when the operating system can decrypt
them; imported credentials and device-bound authorizations are cleared. When the
upstream catalog is encrypted with a foreign app Keychain key (for example on
macOS between upstream T3 Code and T3 Code Team), personal data import still
completes, existing Team connections remain untouched, and upstream remote
connections can be re-added manually. Older `saved-environments.json` registries
retain their targets without copying their Keychain-encrypted tokens.
