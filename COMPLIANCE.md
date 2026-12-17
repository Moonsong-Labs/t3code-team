## AI Provider Compliance & Safety

T3Code Team is an open-source collaboration layer for AI-assisted software development. It is designed to enable collaboration between developers and their AI agents while respecting AI provider terms of service, account restrictions, and individual usage limits.

**Our core principle: share knowledge, not subscriptions.**

### Team Types

T3Code Team distinguishes between two collaboration modes, each with its own capabilities and restrictions.

<!-- prettier-ignore -->
| Feature | Personal Teams | Professional Teams |
|---|---|---|
| Personal AI subscriptions | Supported* | Not allowed |
| Authorized API-based providers or Team/Enterprise seats | Supported | Required |
| Read-only thread sharing | Yes | Yes |
| Cross-thread context sharing | Yes | Yes |
| Cross-thread notes | Yes | Yes |
| Mandatory human approval | Yes | Configurable |
| Automated cross-agent execution | No | Provider-dependent |
| Autonomous agent orchestration | No | Provider-dependent |
| Shared inference capacity | No | Provider-dependent |
| Commercial collaboration | No | Yes |

*Subject to the applicable provider's terms of service and supported integration methods.

### Personal Teams

Personal Teams are intended for non-commercial, open-source collaboration between individuals using their own AI provider accounts and subscriptions.

They are designed to facilitate knowledge sharing without enabling subscription sharing, delegated inference, or collective access to individual AI usage allowances.

The following restrictions apply:

- **Individual accounts:** Each member uses their own AI provider account, authentication credentials, subscription, and usage allowance.
- **Read-only thread sharing:** Members and their agents may consult explicitly shared textual conversation histories. They cannot directly interact with or execute another member's agent.
- **Human-controlled execution:** Only the thread owner can authorize inference using their personal subscription.
- **Explicit approval:** Every incoming cross-thread note must be individually reviewed and approved by the thread owner before being submitted to their agent.
- **Owner control:** Incoming notes can be modified, rejected, or ignored by their recipient.
- **No automatic approval:** Notes cannot be automatically accepted or executed.
- **No subscription pooling:** Individual subscriptions, credits, quotas, and inference capacity are never pooled or redistributed.
- **No quota circumvention:** T3Code Team does not route requests across personal accounts to bypass rate limits or subscription restrictions.
- **No credential sharing:** AI provider credentials and authentication tokens are never shared between team members.
- **Execution isolation:** Local execution environments, private runtime state, and encrypted execution traces are not shared.

A Personal Team shares context between independent developers. It does not expose their personal AI subscriptions as a shared inference service.

### Cross-Thread Notes

Cross-thread notes are non-executable collaboration messages, conceptually similar to code review comments, GitHub issues, or messages exchanged between developers.

Sending a note does not trigger an AI request, consume the recipient's inference quota, or grant access to the recipient's AI account.

The note lifecycle is strictly controlled:

1. A team member submits a textual note to another member's thread.
2. The note remains pending without triggering inference.
3. The thread owner reviews the note.
4. The owner may modify, reject, or explicitly approve it.
5. Only after explicit approval may the note be submitted to the owner's agent using their own account.

Approval does not grant the sender any additional permissions over the recipient's agent, account, or execution environment.

### Professional Teams

Professional Teams are intended for advanced collaborative and multi-agent workflows, including commercial projects.

Unlike Personal Teams, Professional Teams require authorized API-based providers or organization-licensed Team/Enterprise seats whose applicable terms permit the intended automated, multi-user, and orchestration use cases.

Depending on provider capabilities and contractual permissions, Professional Teams may support:

- Autonomous agent-to-agent communication.
- Automated task delegation.
- Multi-agent orchestration.
- Shared API-based inference infrastructure.
- Organization-level billing and resource management.
- Configurable human approval workflows.

Personal consumer subscriptions cannot be used to power Professional Team orchestration.

An API-based integration or Team/Enterprise seat does not automatically authorize every feature. Available capabilities remain subject to the applicable provider's terms, permissions, and usage policies.

#### ChatGPT Team / Enterprise & Google Gemini / Antigravity Team / Enterprise Seats (Professional Teams)

On a **Professional Team** server, a team owner or admin may optionally opt in to **ChatGPT Codex seats** (`codexSeatMode`) and/or **Google Antigravity seats** (`antigravitySeatMode`, supporting Google Workspace / Gemini Team and Gemini Enterprise via GCP project + location). Both are disabled by default and support two modes:

- **One seat per member (`per_member`):** Each participating teammate signs in with their **own** account into a dedicated per-member isolated profile (`<stateDir>/team-member-profiles/<teamId>/<memberId>/codex/` or `antigravity/`). Member OAuth tokens are never shared across teammates or proxied to colleagues, and interactive turns bind strictly to the acting `memberId` (failing closed if that member has not signed in). Team-owned scheduled threads (`owner_kind = 'team'`) never use a member's personal seat; they require a separate dedicated **Team scheduled threads** seat stored under `<stateDir>/team-automation-profiles/<teamId>/`, which interactive human turns cannot access in `per_member` mode.
- **One shared seat for the whole team (`shared`, Single-Account Professional Team Server only):** Available only on a trusted Single-Account Team Server (never on a hub-only server). An owner or admin signs in once to a dedicated team-owned profile under `<stateDir>/team-automation-profiles/<teamId>/`, and active team members plus team-owned scheduled threads share that team seat strictly on the Team Server without proxying credentials to local devices. Administrators are responsible for ensuring their organization's provider plan permits shared-seat usage.
- **Zero host-ambient fallback:** Isolated team seat profiles never fall back to host-ambient `~/.codex/auth.json` or host Antigravity credentials.
- **Graceful partial adoption:** Members without an individual seat continue using all configured API-based Team Providers (`antigravity` via Gemini API key proxy, `claudeAgent`, `codex` API proxy, `opencode`, `pi`) without friction.
- **Immediate credential purge:** Disconnecting a seat, suspending or removing a member, leaving the team, changing seat mode or authentication method, disabling the setting, or deleting the team immediately cancels any pending sign-in flow and purges the affected isolated profile(s) before committing configuration transitions or team deletion.

### Supported Provider Integrations

T3Code Team is designed to use authorized authentication mechanisms and supported provider interfaces.

The project does not intend to:

- Circumvent official authentication or authorization mechanisms.
- Repurpose personal OAuth credentials outside their authorized scope.
- Reverse-engineer private provider APIs to bypass access restrictions.
- Circumvent usage limits, rate limits, or billing mechanisms.
- Resell, redistribute, or proxy access to personal AI subscriptions.
- Expose personal AI accounts as shared inference endpoints.

Provider-specific restrictions take precedence over team-level capabilities.

### Privacy & Data Isolation

Team collaboration is limited to explicitly shared information.

T3Code Team maintains a separation between collaborative context and private provider or execution state.

The shared collaboration layer does not expose:

- AI provider credentials.
- OAuth access or refresh tokens.
- API keys.
- Provider session credentials.
- Private execution environments.
- Encrypted execution traces.
- Unshared conversation histories.

Shared conversation content may be included in the context supplied to another team member's AI provider. Members should therefore only share content they are authorized to disclose and process through those providers.

### Compliance by Design

The distinction between Personal Teams and Professional Teams is a technical authorization boundary, not merely a user preference.

Personal Team restrictions are intended to be enforced at the application and authorization layers, rather than relying solely on voluntary user behavior or user interface restrictions.

T3Code Team follows a least-privilege approach: collaboration permissions do not implicitly grant execution permissions.

Provider-specific capabilities may be restricted or disabled when required by changes to provider terms of service or integration requirements.

### Provider Terms & Independent Status

T3Code Team is an independent open-source project and is not affiliated with, endorsed by, or officially approved by OpenAI, Google, or any other AI provider.

The project is designed to respect applicable provider terms, including:

- [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/)
- [OpenAI European Terms of Use](https://openai.com/policies/eu-terms-of-use/)
- [OpenAI Usage Policies](https://openai.com/policies/usage-policies/)
- [OpenAI Services Agreement](https://openai.com/policies/services-agreement/)
- [Google Terms of Service](https://policies.google.com/terms)
- [Google Antigravity Terms of Service](https://antigravity.google/terms)
- [Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms)

Provider terms remain authoritative and may change over time.

Users must comply with the applicable terms of their chosen providers. T3Code Team does not grant additional rights to access or use third-party AI services.

### Personal Team Host Ownership

Personal Teams have no roles: only the immutable host server creator and equal members. The creator alone administers the server, invites, member passwords, suspension/removal, workspace settings, Views and host project assignment. The `owner`/`admin`/`modo`/`regular` hierarchy exists only in Professional Teams. Compatibility role fields never grant Personal Team permissions.

Server ownership grants no control over other members' threads or environments. The creator may read and search shared text when a View permits it, fork locally, follow or snooze for themselves, and submit pending Notes. The creator cannot execute, post, steer, interrupt, lock, change View, rename, archive or delete a peer's thread, or approve, reject or edit its Notes. Only the recipient member may individually review and explicitly approve a Note for their own agent. Personal Views allow everyone or explicit members to read; sharing remains read-only.

The immutable creator of a Personal Team may run their own threads and terminals on their own host server using their own local providers, unless `--team-hub-only` is explicitly enabled. Other members cannot create or execute threads on that host: they can read shared context, fork to their own local environment, submit pending notes, and sync their own locally executed threads. Shared providers, remote runners, shared schedules, and automated cross-member execution remain forbidden.

### What Is Prohibited (and Why)

1. **Pooling, proxying, leasing, or redistributing personal consumer subscriptions or OAuth tokens.** This undermines individual-account restrictions, non-redistribution rules, and usage limits. The `token-lease` mechanism and consumer OAuth sharing are removed from the contracts, provider routes, runners, and credential materialization code; legacy registrations are retired during upgrade.
2. **Using personal consumer subscriptions in Professional Teams or to power commercial multi-user orchestration.** A consumer subscription must not be treated as authorization for shared automated infrastructure. Professional Teams require authorized API-based integrations; applicable provider terms and contracts determine which commercial and automated uses are permitted.
3. **Triggering inference on another member's personal account.** Direct posting or steering in colleagues' threads, automatically accepting notes, and shared execution or scheduled tasks on a Personal Team hub bypass the recipient's control over their account and quota. Personal Team authorization denies these paths; every incoming note requires individual owner review and confirmation.
4. **Sharing private authentication or execution state.** Provider credentials, OAuth access and refresh tokens, API keys, private environments, encrypted execution traces, and unshared conversations are outside the collaboration boundary. Views authorize textual context sharing, not access to accounts or execution environments.
5. **Bypassing official authentication, rate limits, usage caps, or billing, or reverse-engineering private APIs to evade restrictions.** These practices defeat provider access controls and usage boundaries. Team permissions grant no exemption from those controls or provider terms.

### How to Stay Compliant

- **Pick the right team type at creation.** Choose Personal Team for non-commercial or open-source context sharing on individual accounts. Choose Professional Team for commercial work, shared API infrastructure, or multi-agent orchestration. The server enforces `teamType`, which is immutable after creation.
- **Using a Personal Team:** Run agents on your own machine with your own account and supported subscription integration. The immutable team creator may use their own host server; other members must execute locally on their own environment. Personal Teams do not allow role changes or transfer of host execution rights. Share only threads and Views you are authorized to disclose and process through colleagues' chosen providers. Review every incoming note individually; edit, reject, or ignore it as appropriate before explicitly approving it. Never share credentials out-of-band.
- **Using a Professional Team:** Configure only authorized API credentials or enterprise API gateways whose terms and contracts cover the intended multi-user, commercial, and automated workloads. Never attach personal consumer OAuth subscriptions. Verify each provider's current Terms of Service and Usage Policies before enabling autonomous workflows or shared scheduled tasks. Configure Views and human-approval rules to match your organization's requirements.
- **Self-hosting and contributing:** Preserve server-side team-type boundaries, Personal Team read-only sharing and note approval, and API-only provider validation. Report unintended bypasses through Responsible Disclosure below.

### Responsible Disclosure

If you are an AI provider representative, security researcher, or contributor and identify a potential compliance issue, security vulnerability, or unintended way to bypass these restrictions, we welcome responsible disclosure so that the issue can be investigated and addressed.

**Shared knowledge. Isolated accounts. Authorized inference.**
