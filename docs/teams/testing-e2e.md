# Multi-Member E2E Testing Strategy

This document specifies how to run true end-to-end tests for T3 Code Teams with **one shared Team Server** and **at least two isolated team members** running through **separate local apps**.

It extends upstream's scenario model ([15_testing.md](../internals/15_testing.md#scenarios)) without modifying upstream scenario files so merges from `upstream/main` remain conflict-free.

---

## 1. Why upstream scenarios alone are not enough

Upstream's [`scripts/e2e.config.ts`](../../scripts/e2e.config.ts) launches a single local app (one `t3server` + one Vite server) and one browser context. Even multi-server scenarios like [`scripts/scenarios/linked-thread-connects-before-fallback-timeout.e2e.ts`](../../scripts/scenarios/linked-thread-connects-before-fallback-timeout.e2e.ts) only test one human user talking to two environments.

Team features require verifying **real multi-user interactions** across distinct origins, credentials, local environments, and live WebSocket subscriptions:

- Member A creates a thread → Member B does **not** see it by default, sees it after toggling colleagues' threads, and receives **zero** notifications unless following.
- Member A starts a thread on their **local environment** for a team project → tool calls run locally on Member A's machine, while the thread syncs into the Team Server's thread list and uses the Team Model Proxy.
- Role / View / Lock changes propagate live to other connected browsers and are enforced on both RPC and UI layers.
- Turn 1 by Alice and Turn 2 by Bob on the **same thread** on the shared server use strictly separated GitHub PATs and git commit identities, and Bob cannot steer Alice's active turn.

---

## 2. Test Topology (`TeamTopology`)

```mermaid
flowchart TB
  V["Single Vite / Web Asset Server"]

  PA["Member A Origin Proxy\nhttp://127.0.0.1:P_A\n(/api,/ws -> Local A)"]
  PB["Member B Origin Proxy\nhttp://127.0.0.1:P_B\n(/api,/ws -> Local B)"]

  V --> PA
  V --> PB

  BA["BrowserContext Alice\n+ Local t3server Alice\n(own T3_HOME & git workspace)"]
  BB["BrowserContext Bob\n+ Local t3server Bob\n(own T3_HOME & git workspace)"]

  PA --> BA
  PB --> BB

  HUB["Team Server (Default Team Env)\n(own T3_HOME, RBAC, Views,\nTeam Model Proxy, GitHub Broker)"]

  BA -->|"Member Session (Alice)"| HUB
  BB -->|"Member Session (Bob)"| HUB

  REM["Optional Extra Remote Env\n(4th t3server for env ACL tests)"]
  HUB --> REM
```

### Key design choices

1. **Isolated directory & config (zero upstream conflict):**
   - Harness & scenarios live under `scripts/scenarios/team/` with a dedicated config `scripts/e2e.team.config.ts` and script `vp run scenarios:team`.
   - CI job `test_teams_e2e` in [`.github/workflows/teams-ci.yml`](../../.github/workflows/teams-ci.yml) activates automatically once `scripts/e2e.team.config.ts` exists.
2. **One Vite server + one lightweight reverse proxy per member:**
   - Each member gets their own loopback origin (`http://127.0.0.1:<portA>`, `http://127.0.0.1:<portB>`) and their own Playwright `BrowserContext`.
   - Cookies, `localStorage`, IndexedDB, DPoP keys, CORS, and WebSocket sessions are 100% isolated per member without paying the RAM/startup overhead of multiple Vite servers.
   - Each member runs a real, separate local `t3server` with its own `T3_HOME` under `.t3/scenarios-team/<run>/member-<pseudo>/` and its own local git workspace.
3. **Deterministic `Replay (dev)` agent:**
   - Reuses upstream's `devReplay` provider (`multi-turn`, `approval`, `question`, `showcase`) so scenarios are fast, free, and completely offline.
   - Never uses `sleep` or fixed delays; asserts via `expect.poll`, `waitFor`, and server events per [15_testing.md](../internals/15_testing.md#waiting-for-work).

---

## 3. Harness API & Test Doubles

### Declarative provisioning

```ts
await using topology = await startTeamTopology({
  members: [
    { pseudo: "alice", role: "owner" },
    { pseudo: "bob", role: "regular" },
    { pseudo: "charlie", role: "modo" }, // optional
  ],
  extraRemoteEnvironments: 1, // optional (Milestone 5)
  fakeTeamLlm: true, // optional (Milestone 6)
  fakeGitHub: true, // optional (Milestone 7)
});
```

Cleanup is guaranteed by `AsyncDisposableStack` (`await using`), tearing down all browser contexts, proxies, `t3server` child processes, and temporary `T3_HOME` directories even on failure.

### Specialized test hooks

1. **Browser `Notification` recorder (Milestone 2):**
   - Each member's `BrowserContext` injects a small `addInitScript` shim wrapping `window.Notification` to record every triggered notification (`member.notifications()`).
   - Enables exact assertions: `expect(await bob.notifications()).toEqual([])` before following, and exact title/body assertions after clicking **Follow**.
2. **Fake Team LLM server (Milestone 6):**
   - A local HTTP mock endpoint (OpenAI/Anthropic compatible) registered **only** on the Team Server with a secret key (`TEAM_SECRET_KEY`).
   - Proves that when Bob starts a thread on his **local environment** for a team project, inference requests arrive via the Team Model Proxy bearing `TEAM_SECRET_KEY`, while Bob's local `T3_HOME` never stores `TEAM_SECRET_KEY`.
3. **Fake Git HTTP & GitHub API server (Milestone 7):**
   - Serves a local bare git repository over HTTP (`http://127.0.0.1:<port>/org/repo.git`) and records the exact `Authorization` header on every `git push` and GitHub API call.
   - Verifies end-to-end:
     - Alice's Turn 1 commits as `Alice <alice@test>` and authenticates with `PAT_ALICE`.
     - Bob's Turn 2 on the **same thread** recycles the warm session, commits as `Bob <bob@test>`, and authenticates with `PAT_BOB` (never `PAT_ALICE`).
     - While Alice's turn is paused in `approval` / `question`, Bob's message queues in dashed style with no `Send now` and no `Interrupt`; if an `admin` clicks **`Interrupt`**, Alice's active turn credential lease is revoked immediately.

---

## 4. Scenario Matrix by Milestone

| Milestone       | Scenario file (`scripts/scenarios/team/`)       | What it proves across 2+ live apps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **M1 + Web**    | `onboarding-workspace-and-web-tunnel.e2e.ts`    | Mandatory first-run usage modal (personal vs. company-only), company-only forced Join/Create Team gate, invite link origin, Bob join + connection recovery retry, workspace switcher, `alice: <title>` prefix, default "My threads" vs. "Team" filter, leave team, plus Carol joining over a web-only same-origin tunnel (`/pair`, deep link, HttpOnly cookie, create thread, clear cookies, single-use reconnect link).                                                                                                                                                                                                                                                                                                       |
| **M2**          | `notifications-and-follow.e2e.ts`               | Zero notifications for Bob on unfollowed turns; Bob clicks **Follow** → receives notifications on Charlie's next turn; **Unfollow** silences again; Alice and Bob both follow Charlie's thread → Alice snoozes from toast without affecting Bob; Charlie starts a held turn → Bob follows mid-turn via Working shelf → Charlie's `thread.visit` does not clear Bob's `"Done"` badge/notification → Bob's own visit clears Bob's `"Done"` badge without affecting Charlie.                                                                                                                                                                                                                                                      |
| **M3 + M9**     | `views-rbac-locking-and-mobile.e2e.ts`          | `owner` creates restricted & read-only Views; `modo` moves thread into restricted View → live revocation from `regular` Bob's browser and HTTP `403`; read-only View blocks posting; locked thread blocks creator (`regular`) while `owner` posts; live sidebar Author & Followed filters (`TeamSidebarFilterBar`); per-member Web UI thread pins (persist across reload for Bob, private from Alice); unmodified upstream mobile client pairing, live `subscribeShell` dynamic title prefixes & rename strip, live follow-visibility + "All accessible" toggle, per-member snooze overlay, local-synced thread error guidance, scheduled thread prefixes, and suspension fail-closed (`401`).                                 |
| **M4**          | `mcp-containment-and-queue-controls.e2e.ts`     | Agent triggered by `regular` Bob obeys Bob's RBAC/View/Lock permissions via member-bound MCP (`actingMemberId`); while Alice's Supervised turn pauses on tool approval, Bob & Charlie cannot see/approve Alice's scoped prompt; Bob's message enters the native dashed queue (`QueuedRunsControl`) with no `Send now` and no `Interrupt`, triggering creator-only notifications; queued-run edit lock contention propagates live to `owner` Alice while `modo` Charlie stays cancel-only; only creator sees `Send now`; `owner`/`modo` see explicit `Interrupt` (hidden for `modo` when locked); switching authors recycles the warm session and rotates/revokes the MCP token.                                                |
| **M5**          | `local-sync-envs-and-notes.e2e.ts`              | Bob starts a thread on his **local environment** for a team project → tool calls run locally while the thread mirrors into Alice's team thread list; Alice sees the inaccessible-environment banner (`Fork this thread` / `Leave a note`); owner 1-click Edit/Accept vs. explicit exact-text confirmation for `regular` author notes, pending-notes bar, empty prompt submission, rejected note, mid-turn "Accept & Queue" into `QueuedRunsControl`, fork onto Team Server, local normal-send concurrent note re-anchoring, and restricted remote env ACL across UI, RPC, and MCP.                                                                                                                                             |
| **M6 Personal** | `personal-team-isolation-and-passwords.e2e.ts`  | Personal Team creator project assignment UI, private vs. shared thread visibility, dedicated Personal password invite/join & wrong-password rejection, Personal Team landing page, live assertions that Personal Team rejects team providers/skills/proxy and hides private project paths & git metadata across HTTP & MCP, equal-peer Fork/Note isolation banner, and password reset revoking live sessions with reconnect.                                                                                                                                                                                                                                                                                                   |
| **M7**          | `github-identity-and-oauth.e2e.ts`              | Failed PAT replacement preserving existing PAT; Alice Turn 1 pushes with `PAT_ALICE` + Alice git author + MCP tools + resolved GitHub Model Credit footer on agent-authored posts; Bob Turn 2 recycles warm session with `PAT_BOB` + Bob git author; mid-turn queue credential isolation; Admin `Interrupt` immediate lease revocation; unconfigured fail-closed + unremembered ephemeral PAT zero-persistence & socket-close revocation; GitHub App OAuth + PKCE, RFC 8628 Device Flow, short-TTL proactive refresh rotation, revoked refresh fail-closed + Reconnect banner, and disconnect lease revocation.                                                                                                                |
| **M8**          | `team-scheduled-tasks.e2e.ts` (2 sharded tests) | **8a (single-server):** Personal env hides virtual `"personal"` team; `modo` creates/edits/runs unlocked minimal team task with shared-accounts warning; `regular` sees read-only; zero GitHub creds when automation account unconfigured; automation GitHub account (`@acme-bot`) server-side search without shell PAT exposure; mid-turn queue warm-session recycle; elevated+locked task owner-only with `Interrupt` revoking automation lease. **8b (split `--team-hub-only` hub + attached runner):** `--team-hub-only` descriptor check; member-owned & team-owned schedules running on attached runner with offline GitHub, proxy delivery, moderator pause/webhook redaction, and fail-closed on revoked member token. |
