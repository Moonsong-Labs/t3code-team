// oxlint-disable effecttsgo/node-builtin-import -- The scenario registers a local ACP git/gh/MCP probe, inspects bare repo commits, and verifies zero persisted SQLite credentials.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

import { configureTeamApiProbe } from "./api-provider-fixture.ts";
import { startTeamTopology, type TeamMemberHandle } from "./topology.ts";
import {
  confirmDestructiveActionDialog,
  openTeamInviteForm,
  selectTeamSettingsTab,
  selectTeamWorkspace,
} from "./ui-helpers.ts";

// Unified ACP probe for GitHub PAT + OAuth E2E: runs real `git commit`, `git push`, `gh auth token`,
// `gh api`, and (when prompted) MCP GitHub tools (`github_status`, `github_search`, `pull_request_read`,
// `list_issues`, `ci_logs`, `create_issue`) using ONLY the inherited broker environment.
const GITHUB_UNIFIED_PROBE_ACP = `
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const logPath = join(process.cwd(), "github-probe-turns.jsonl");
let sessionId = "github-probe-session-" + process.pid;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");

const waitForRelease = (turnNum) =>
  new Promise((resolve) => {
    const signalPath = join(process.cwd(), "github-probe-release-" + turnNum);
    const check = () => {
      if (existsSync(signalPath)) resolve();
      else setTimeout(check, 25);
    };
    check();
  });

const mcpCall = async (name, args = {}) => {
  const endpoint = process.env.T3_ACP_MCP_ENDPOINT;
  const headers = {
    authorization: process.env.T3_ACP_MCP_AUTHORIZATION,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const init = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "github-e2e", version: "1" } },
  }) });
  await init.text();
  const response = await fetch(endpoint, { method: "POST", headers: {
    ...headers,
    "mcp-protocol-version": "2025-06-18",
    ...(init.headers.get("mcp-session-id") ? { "mcp-session-id": init.headers.get("mcp-session-id") } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) });
  const raw = await response.text();
  const line = raw.split("\\n").map((part) => part.trim()).find((part) => part.startsWith("data:") || part.startsWith("{"));
  return JSON.parse(line?.startsWith("data:") ? line.slice(5).trim() : line ?? "{}");
};

const extractPromptText = (params) => {
  if (!params || !Array.isArray(params.prompt)) return "";
  return params.prompt
    .map((block) => (block && typeof block.text === "string" ? block.text : ""))
    .join("\\n");
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) continue;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: {} },
        authMethods: [],
        agentInfo: { name: "GitHub Unified Probe", version: "1.0.0" },
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/load") {
    if (params && typeof params.sessionId === "string") sessionId = params.sessionId;
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const prevLines = existsSync(logPath)
      ? readFileSync(logPath, "utf8").split("\\n").filter((l) => l.trim().length > 0).length
      : 0;
    const turnNum = prevLines + 1;
    const promptText = extractPromptText(params);
    const shouldHold = promptText.includes("HOLD_TURN");
    const runMcp = promptText.includes("RUN_MCP");
    const createIssueCredit = promptText.includes("CREATE_ISSUE_CREDIT");

    let githubStatus = null;
    let githubSearch = null;
    let pullRequestRead = null;
    let listIssues = null;
    let ciLogs = null;
    let createIssue = null;
    if (runMcp) {
      githubStatus = await mcpCall("github_status");
      githubSearch = await mcpCall("github_search", {
        query: "auth",
        repository: "org/repo",
        kind: "issue",
        state: "open",
        limit: 3,
      });
      pullRequestRead = await mcpCall("pull_request_read", { repository: "org/repo", number: 1 });
      listIssues = await mcpCall("list_issues", { query: "auth" });
      ciLogs = await mcpCall("ci_logs", { repository: "org/repo", number: 2 });
    }
    if (createIssueCredit) {
      createIssue = await mcpCall("create_issue", {
        repository: "org/repo",
        title: "Credit check issue turn " + turnNum,
        body: "Automated fix summary for turn " + turnNum + ".",
      });
    }

    const filePath = join(process.cwd(), "turn-" + turnNum + ".txt");
    writeFileSync(filePath, "turn " + turnNum + " pid=" + process.pid + "\\n", "utf8");

    const addRes = spawnSync("git", ["add", filePath], { cwd: process.cwd(), encoding: "utf8" });
    const commitRes = spawnSync(
      "git",
      ["commit", "-m", "Commit for turn " + turnNum],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    const pushRes = spawnSync(
      "git",
      ["push", "origin", "HEAD:refs/heads/turn-" + turnNum],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    const ghTokenRes = spawnSync("gh", ["auth", "token"], { cwd: process.cwd(), encoding: "utf8" });
    const ghPrRes = spawnSync(
      "gh",
      ["api", "-X", "POST", "/repos/org/repo/pulls", "-f", "title=PR turn " + turnNum],
      { cwd: process.cwd(), encoding: "utf8" },
    );

    const serializedEnv = JSON.stringify(process.env);
    appendFileSync(
      logPath,
      JSON.stringify({
        turnNum,
        pid: process.pid,
        promptText,
        githubStatus,
        githubSearch,
        pullRequestRead,
        listIssues,
        ciLogs,
        createIssue,
        hasStaticGhToken: Object.prototype.hasOwnProperty.call(process.env, "GH_TOKEN"),
        hasStaticGitHubToken: Object.prototype.hasOwnProperty.call(process.env, "GITHUB_TOKEN"),
        hasRefreshTokenInEnv: serializedEnv.includes("ghr_e2e_"),
        hasClientSecretInEnv: serializedEnv.includes("E2E_OAUTH_CLIENT_SECRET"),
        gitAuthorName: process.env.GIT_AUTHOR_NAME ?? null,
        gitAuthorEmail: process.env.GIT_AUTHOR_EMAIL ?? null,
        gitCommitterName: process.env.GIT_COMMITTER_NAME ?? null,
        gitCommitterEmail: process.env.GIT_COMMITTER_EMAIL ?? null,
        gitAskpass: process.env.GIT_ASKPASS ?? null,
        brokerEndpoint: process.env.T3_TEAM_GH_BROKER_ENDPOINT ?? null,
        brokerToken: process.env.T3_TEAM_GH_BROKER_TOKEN ?? null,
        t3ThreadId: process.env.T3CODE_THREAD_ID ?? null,
        pathEnv: process.env.PATH ?? "",
        addStatus: addRes.status,
        commitStatus: commitRes.status,
        commitStderr: commitRes.stderr,
        pushStatus: pushRes.status,
        pushStderr: pushRes.stderr,
        ghTokenStatus: ghTokenRes.status,
        ghTokenStdout: ghTokenRes.stdout.trim(),
        ghPrStatus: ghPrRes.status,
        ghPrStdout: ghPrRes.stdout,
        ghPrStderr: ghPrRes.stderr,
      }) + "\\n",
      "utf8",
    );

    if (shouldHold) {
      await waitForRelease(turnNum);
    }

    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "GITHUB_PROBE_OK turn=" + turnNum + " pid=" + process.pid },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

interface McpToolResultPayload {
  readonly result?: {
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
  };
}

interface GitHubProbeRecord {
  readonly turnNum: number;
  readonly pid: number;
  readonly promptText: string;
  readonly githubStatus: McpToolResultPayload | null;
  readonly githubSearch: McpToolResultPayload | null;
  readonly pullRequestRead: McpToolResultPayload | null;
  readonly listIssues: McpToolResultPayload | null;
  readonly ciLogs: McpToolResultPayload | null;
  readonly createIssue: McpToolResultPayload | null;
  readonly hasStaticGhToken: boolean;
  readonly hasStaticGitHubToken: boolean;
  readonly hasRefreshTokenInEnv: boolean;
  readonly hasClientSecretInEnv: boolean;
  readonly gitAuthorName: string | null;
  readonly gitAuthorEmail: string | null;
  readonly gitCommitterName: string | null;
  readonly gitCommitterEmail: string | null;
  readonly gitAskpass: string | null;
  readonly brokerEndpoint: string | null;
  readonly brokerToken: string | null;
  readonly t3ThreadId: string | null;
  readonly pathEnv: string;
  readonly addStatus: number | null;
  readonly commitStatus: number | null;
  readonly commitStderr: string;
  readonly pushStatus: number | null;
  readonly pushStderr: string;
  readonly ghTokenStatus: number | null;
  readonly ghTokenStdout: string;
  readonly ghPrStatus: number | null;
  readonly ghPrStdout: string;
  readonly ghPrStderr: string;
}

function readProbeRecords(logPath: string): ReadonlyArray<GitHubProbeRecord> {
  if (!NodeFS.existsSync(logPath)) return [];
  return NodeFS.readFileSync(logPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as GitHubProbeRecord);
}

function queryCapturedAskpass(record: GitHubProbeRecord, expectedOrigin: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    T3_TEAM_GH_BROKER_ENDPOINT: record.brokerEndpoint ?? "",
    T3_TEAM_GH_BROKER_TOKEN: record.brokerToken ?? "",
  };
  if (record.t3ThreadId !== null) {
    env.T3CODE_THREAD_ID = record.t3ThreadId;
  } else {
    delete env.T3CODE_THREAD_ID;
  }
  return NodeChildProcess.spawnSync(record.gitAskpass!, [`Password for '${expectedOrigin}':`], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function queryCapturedGhToken(record: GitHubProbeRecord) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: record.pathEnv,
    T3_TEAM_GH_BROKER_ENDPOINT: record.brokerEndpoint ?? "",
    T3_TEAM_GH_BROKER_TOKEN: record.brokerToken ?? "",
  };
  if (record.t3ThreadId !== null) {
    env.T3CODE_THREAD_ID = record.t3ThreadId;
  } else {
    delete env.T3CODE_THREAD_ID;
  }
  return NodeChildProcess.spawnSync("gh", ["auth", "token"], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
}

async function createInviteAndJoin(input: {
  readonly inviter: TeamMemberHandle;
  readonly invitee: TeamMemberHandle;
  readonly roleLabel: string;
  readonly pseudo: string;
}) {
  const { inviter, invitee, roleLabel, pseudo } = input;
  await openTeamInviteForm(inviter.page);
  await inviter.page.getByTestId("team-invite-role-select").click();
  await inviter.page.getByRole("option", { name: roleLabel }).click();
  await inviter.page.getByTestId("team-invite-pseudo-input").fill(pseudo);
  await inviter.page.getByTestId("team-invite-create").click();
  await inviter.page
    .getByTestId("team-invite-generated")
    .waitFor({ state: "visible", timeout: 15_000 });
  await expect
    .poll(async () => await inviter.page.getByTestId("team-invite-weblink").inputValue(), {
      timeout: 15_000,
    })
    .toContain(`pseudo=${encodeURIComponent(pseudo)}`);
  const webJoinLink = await inviter.page.getByTestId("team-invite-weblink").inputValue();
  const parsedUrl = new URL(webJoinLink);
  const joinUrl = `${invitee.origin}${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
  await invitee.page.goto(joinUrl, { waitUntil: "domcontentloaded" });
  await invitee.page
    .getByTestId("team-join-preview")
    .waitFor({ state: "visible", timeout: 15_000 });
  await invitee.page.getByTestId("team-join-submit").click();
  await selectTeamWorkspace(invitee.page, true);
  await invitee.page
    .getByTestId("team-colleagues-toggle")
    .waitFor({ state: "visible", timeout: 20_000 });
}

async function completeBrowserOAuthFromSettings(input: {
  readonly settingsPage: TeamMemberHandle["page"];
  readonly context: TeamMemberHandle["context"];
  readonly expectedLogin: string;
  readonly expectUnconnectedBeforeConfirm?: boolean;
}) {
  const { settingsPage, context, expectedLogin, expectUnconnectedBeforeConfirm = false } = input;
  const popupPromise = context.waitForEvent("page");
  await settingsPage.getByTestId("team-my-github-oauth-signin").click();
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded", { timeout: 15_000 });
  await expect
    .poll(
      async () => {
        const text =
          (await popup
            .locator("body")
            .textContent()
            .catch(() => "")) ?? "";
        return (
          text.includes(`Connected as @${expectedLogin}`) || text.includes("Confirmation required")
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);

  const codeLocator = popup.getByTestId("github-oauth-confirmation-code");
  if ((await codeLocator.count()) > 0) {
    const confirmationCode = ((await codeLocator.textContent()) ?? "").trim();
    expect(confirmationCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    if (expectUnconnectedBeforeConfirm) {
      expect(
        (await settingsPage
          .getByTestId("team-my-github-status")
          .textContent()
          .catch(() => "")) ?? "",
      ).toContain("Not connected");
    }
    await popup.close();
    await settingsPage
      .getByTestId("team-my-github-oauth-confirm-input")
      .waitFor({ state: "visible", timeout: 10_000 });
    await settingsPage.getByTestId("team-my-github-oauth-confirm-input").fill(confirmationCode);
    await settingsPage.getByTestId("team-my-github-oauth-confirm-submit").click();
    return;
  }
  await popup.close();
}

test("per-turn GitHub PAT forwarding, model credit footer, failed PAT replacement, ephemeral PAT revocation, GitHub App OAuth + PKCE, and device flow", async ({
  app,
}) => {
  await using topology = await startTeamTopology({
    // The probe performs side effects for every ACP prompt, including background suggestions.
    teamServerSettingsPatch: { promptSuggestionsEnabled: false },
    fakeTeamLlm: true,
    fakeGitHub: true,
    viteUrl: app.baseUrl ?? "",
    members: [
      { pseudo: "alice", role: "owner" },
      { pseudo: "bob", role: "regular" },
    ],
  });

  const fakeGitHub = topology.fakeGitHub!;
  const alice = topology.member("alice");
  const bob = topology.member("bob");

  const projectDir = await topology.teamServer.project(
    "team-github-repo",
    { "README.md": "# Team GitHub M7\n" },
    {
      gitOriginUrl: fakeGitHub.repoUrl,
      gitConfiguredOriginUrl: "https://github.localhost/org/repo.git",
    },
  );
  const probeScriptPath = NodePath.join(topology.teamServer.home, "github-probe-acp.mjs");
  NodeFS.writeFileSync(probeScriptPath, GITHUB_UNIFIED_PROBE_ACP, "utf8");
  const probeLogPath = NodePath.join(projectDir, "github-probe-turns.jsonl");
  const probeInstanceId = ProviderInstanceId.make("github-probe");

  // 1. Alice pairs with Team Server, initializes team, checks seeded GitHub pre-prompt,
  //    configures unified probe with an explicit model (`openai/fixture` for model credit footer),
  //    and invites Bob.
  await alice.pairWithRemoteServer({
    host: topology.teamServer.origin,
    pairingToken: topology.teamServer.pairingToken,
  });
  await alice.open("/settings/teams");
  await alice.page.getByTestId("team-server-select").click();
  await alice.page.getByRole("option", { name: /Team Server/ }).click();
  await alice.page.getByTestId("team-init-name").fill("Acme GitHub M7");
  await alice.page.getByTestId("team-init-pseudo").fill("alice");
  await alice.page.getByTestId("team-type-select").click();
  await alice.page.getByRole("option", { name: "Professional Team", exact: true }).click();
  await alice.page.getByTestId("team-init-submit").click();
  await alice.page
    .getByTestId("teams-settings-tabs")
    .waitFor({ state: "visible", timeout: 20_000 });

  await selectTeamSettingsTab(alice.page, "skills");
  await expect
    .poll(() => alice.page.getByTestId("team-preprompts-list").textContent())
    .toContain("GitHub access via T3 Code tools");

  await configureTeamApiProbe({
    topology,
    owner: alice,
    source: probeInstanceId,
    script: probeScriptPath,
    model: "openai/fixture",
  });

  await createInviteAndJoin({
    inviter: alice,
    invitee: bob,
    roleLabel: "Regular",
    pseudo: "bob",
  });

  // 2. Alice connects PAT_ALICE in Settings -> Teams -> Providers.
  await selectTeamSettingsTab(alice.page, "providers");
  await alice.page.getByTestId("team-my-github-advanced-toggle").click();
  await alice.page.getByTestId("team-my-github-api-url-input").fill(fakeGitHub.origin);
  await alice.page.getByTestId("team-my-github-token-input").fill(fakeGitHub.tokens.alice);
  await alice.page.getByTestId("team-my-github-save").click();
  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-my-github-login")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("@alice-gh");

  // 3. Bob connects PAT_BOB and verifies a failed replacement preserves @bob-gh without
  //    dropping his active in-memory share (Electron-only Remember-PAT persistence is
  //    covered in TeamGitHubSettingsSection.browser.test.tsx).
  await bob.open("/settings/teams");
  await selectTeamSettingsTab(bob.page, "providers");
  await bob.page
    .getByTestId("team-my-github-token-input")
    .waitFor({ state: "visible", timeout: 20_000 });
  expect(await bob.page.getByTestId("team-automation-github-token-input").count()).toBe(0);
  expect(await bob.page.getByTestId("team-my-github-card").count()).toBe(0);

  await bob.page.getByTestId("team-my-github-advanced-toggle").click();
  await bob.page.getByTestId("team-my-github-api-url-input").fill(fakeGitHub.origin);
  await bob.page.getByTestId("team-my-github-token-input").fill(fakeGitHub.tokens.bob);
  await bob.page.getByTestId("team-my-github-save").click();
  await expect
    .poll(
      async () =>
        (await bob.page
          .getByTestId("team-my-github-login")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("@bob-gh");

  // Failed replacement with an invalid PAT MUST preserve the existing connected @bob-gh PAT!
  await bob.page.getByTestId("team-my-github-token-input").fill("PAT_INVALID_SHOULD_FAIL");
  await bob.page.getByTestId("team-my-github-save").click();
  await bob.page
    .getByText("Could not connect GitHub")
    .waitFor({ state: "visible", timeout: 15_000 });
  expect((await bob.page.getByTestId("team-my-github-login").textContent()) ?? "").toContain(
    "@bob-gh",
  );

  fakeGitHub.reset();

  // 4. Turn 1 (Alice): PAT_ALICE + MCP tools + GAP 4 GitHub Model Credit footer + git commit/push + gh PR!
  await alice.open("/");
  await selectTeamWorkspace(alice.page);
  const aliceColleaguesToggle = alice.page.getByTestId("team-colleagues-toggle");
  await aliceColleaguesToggle.waitFor({ state: "visible", timeout: 15_000 });
  if ((await aliceColleaguesToggle.getAttribute("aria-selected")) !== "true") {
    await aliceColleaguesToggle.click();
  }
  await alice.page.getByRole("button", { name: "New thread" }).first().click();
  const aliceComposer = alice.page.locator('[contenteditable="true"]').first();
  await aliceComposer.waitFor({ state: "visible", timeout: 15_000 });
  await aliceComposer.click();
  await aliceComposer.fill("Alice GitHub Turn 1 RUN_MCP CREATE_ISSUE_CREDIT");
  await aliceComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(1);
  await expect
    .poll(async () => await alice.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);

  const turn1 = readProbeRecords(probeLogPath)[0]!;
  expect(turn1.githubStatus?.result?.isError).not.toBe(true);
  expect(JSON.stringify(turn1.githubStatus)).toContain("alice-gh");
  expect(turn1.githubSearch?.result?.isError).not.toBe(true);
  expect(JSON.stringify(turn1.githubSearch)).toContain("Fix auth");
  const aliceSearchRequests = fakeGitHub
    .apiRequests()
    .filter((request) => request.url.startsWith("/search/issues"));
  expect(aliceSearchRequests.map((request) => request.token)).toEqual([fakeGitHub.tokens.alice]);
  const searchQuery = new URL(aliceSearchRequests[0]!.url, fakeGitHub.origin).searchParams.get("q");
  expect(searchQuery).toContain("repo:org/repo");
  expect(searchQuery).toContain("is:issue");
  expect(searchQuery).toContain("is:open");
  const aliceGraphql = fakeGitHub.apiRequests().filter((request) => request.url === "/graphql");
  expect(aliceGraphql.some((request) => request.body.includes("PullRequest"))).toBe(true);
  expect(aliceGraphql.some((request) => request.body.includes("IssueSearch"))).toBe(true);
  expect(
    aliceGraphql.some(
      (request) =>
        (JSON.parse(request.body) as { variables?: { number?: number } }).variables?.number === 2,
    ),
  ).toBe(true);
  expect(aliceGraphql.every((request) => request.token === fakeGitHub.tokens.alice)).toBe(true);

  // GAP 4: Verify resolved GitHub Model Credit footer on agent-authored GitHub issue post!
  expect(turn1.createIssue?.result?.isError, JSON.stringify(turn1.createIssue)).not.toBe(true);
  const createdIssueRequests = fakeGitHub
    .apiRequests()
    .filter((request) => request.method === "POST" && request.url === "/repos/org/repo/issues");
  expect(createdIssueRequests).toHaveLength(1);
  expect(createdIssueRequests[0]!.token).toBe(fakeGitHub.tokens.alice);
  const createdIssueBody = (JSON.parse(createdIssueRequests[0]!.body) as { readonly body?: string })
    .body;
  expect(createdIssueBody).toContain("Automated fix summary for turn 1.");
  expect(createdIssueBody).toContain("co-authored by t3code-team with ");
  expect(createdIssueBody).toContain("fixture");

  expect(turn1.promptText).toContain("github_status");
  expect(turn1.promptText).toContain("github_search");
  expect(turn1.hasStaticGhToken).toBe(false);
  expect(turn1.hasStaticGitHubToken).toBe(false);
  expect(turn1.gitAuthorName).toBe("Alice Owner");
  expect(turn1.gitAuthorEmail).toBe("alice@test.example");
  expect(turn1.commitStatus, turn1.commitStderr).toBe(0);
  expect(turn1.pushStatus, turn1.pushStderr).toBe(0);
  expect(turn1.ghTokenStatus).toBe(0);
  expect(turn1.ghPrStatus, turn1.ghPrStderr).toBe(0);

  const turn1Log = NodeChildProcess.spawnSync(
    "git",
    [
      "--git-dir",
      fakeGitHub.bareRepoPath,
      "log",
      "-1",
      "--format=%an|%ae|%cn|%ce|%s",
      "refs/heads/turn-1",
    ],
    { encoding: "utf8" },
  );
  expect(turn1Log.status).toBe(0);
  expect(turn1Log.stdout.trim()).toBe(
    "Alice Owner|alice@test.example|Alice Owner|alice@test.example|Commit for turn 1",
  );
  expect(fakeGitHub.gitRequests().some((r) => r.token === fakeGitHub.tokens.alice)).toBe(true);
  expect(fakeGitHub.createdPullRequests()[0]).toMatchObject({
    title: "PR turn 1",
    authorLogin: "alice-gh",
    token: fakeGitHub.tokens.alice,
  });

  // After Turn 1 settled, Alice's captured broker token MUST fail closed!
  expect(queryCapturedAskpass(turn1, fakeGitHub.origin).status).not.toBe(0);
  expect(queryCapturedGhToken(turn1).status).not.toBe(0);

  // 5. Turn 2 (Bob) on the EXACT SAME thread using his preserved @bob-gh PAT:
  //    Warm provider session MUST recycle (new PID), commits as Bob, authenticates with PAT_BOB!
  await bob.open("/");
  await selectTeamWorkspace(bob.page);
  if (
    (await bob.page.getByTestId("team-colleagues-toggle").getAttribute("aria-selected")) !== "true"
  ) {
    await bob.page.getByTestId("team-colleagues-toggle").click();
  }
  const bobThreadRow = bob.page
    .locator("aside, [data-sidebar='sidebar']")
    .first()
    .locator("[data-sidebar-row]", { hasText: "Alice GitHub Turn 1" })
    .first();
  await expect
    .poll(async () => (await bobThreadRow.textContent().catch(() => "")) ?? "", { timeout: 20_000 })
    .toContain("alice: Alice GitHub Turn 1");
  await bobThreadRow.focus();
  await bobThreadRow.press("Enter");

  const bobComposer = bob.page.locator('[contenteditable="true"]').first();
  await bobComposer.waitFor({ state: "visible", timeout: 15_000 });
  await bobComposer.click();
  await bobComposer.fill("Bob GitHub Turn 2 RUN_MCP");
  await bobComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(2);
  await expect
    .poll(async () => await bob.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);

  const turn2 = readProbeRecords(probeLogPath)[1]!;
  expect(turn2.githubStatus?.result?.isError).not.toBe(true);
  expect(JSON.stringify(turn2.githubStatus)).toContain("bob-gh");
  expect(turn2.githubSearch?.result?.isError).not.toBe(true);
  expect(
    fakeGitHub
      .apiRequests()
      .filter((request) => request.url.startsWith("/search/issues"))
      .map((request) => request.token),
  ).toEqual([fakeGitHub.tokens.alice, fakeGitHub.tokens.bob]);
  const bobGraphql = fakeGitHub
    .apiRequests()
    .filter((request) => request.url === "/graphql")
    .slice(aliceGraphql.length);
  expect(bobGraphql.some((request) => request.body.includes("PullRequest"))).toBe(true);
  expect(bobGraphql.every((request) => request.token === fakeGitHub.tokens.bob)).toBe(true);
  expect(turn2.pid).not.toBe(turn1.pid);
  expect(turn2.gitAuthorName).toBe("Bob Regular");
  expect(turn2.gitAuthorEmail).toBe("bob@test.example");
  expect(turn2.commitStatus).toBe(0);
  expect(turn2.pushStatus).toBe(0);
  expect(turn2.ghPrStatus).toBe(0);

  const turn2Log = NodeChildProcess.spawnSync(
    "git",
    [
      "--git-dir",
      fakeGitHub.bareRepoPath,
      "log",
      "-1",
      "--format=%an|%ae|%cn|%ce|%s",
      "refs/heads/turn-2",
    ],
    { encoding: "utf8" },
  );
  expect(turn2Log.status).toBe(0);
  expect(turn2Log.stdout.trim()).toBe(
    "Bob Regular|bob@test.example|Bob Regular|bob@test.example|Commit for turn 2",
  );
  expect(fakeGitHub.createdPullRequests()[1]).toMatchObject({
    title: "PR turn 2",
    authorLogin: "bob-gh",
    token: fakeGitHub.tokens.bob,
  });

  // 6. Mid-turn credential isolation: creator Alice queues on Bob's active turn (no Send now);
  //    Bob sees Send now; after Turn 3 releases, Alice's queued turn runs under Alice's credentials!
  await bobComposer.click();
  await bobComposer.fill("Bob HOLD_TURN 3");
  await bobComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(3);
  const turn3 = readProbeRecords(probeLogPath)[2]!;
  expect(queryCapturedGhToken(turn3).stdout.trim()).toBe(fakeGitHub.tokens.bob);

  await aliceComposer.click();
  await aliceComposer.fill("Alice creator queued on Bob turn");
  await aliceComposer.press("Enter");
  await alice.page
    .getByText("Alice creator queued on Bob turn")
    .waitFor({ state: "visible", timeout: 15_000 });
  expect(await alice.page.getByTestId("queued-send-now-button").count()).toBe(0);
  await expect
    .poll(async () => await bob.page.getByTestId("queued-send-now-button").count(), {
      timeout: 15_000,
    })
    .toBe(1);
  expect(queryCapturedGhToken(turn3).stdout.trim()).toBe(fakeGitHub.tokens.bob);

  NodeFS.writeFileSync(
    NodePath.join(projectDir, `github-probe-release-${turn3.turnNum}`),
    "ok",
    "utf8",
  );
  await expect
    .poll(
      () =>
        readProbeRecords(probeLogPath).some((r) =>
          r.promptText.includes("Alice creator queued on Bob turn"),
        ),
      { timeout: 25_000 },
    )
    .toBe(true);
  const aliceQueuedTurn = readProbeRecords(probeLogPath).find((r) =>
    r.promptText.includes("Alice creator queued on Bob turn"),
  )!;
  expect(aliceQueuedTurn.pid).not.toBe(turn3.pid);
  expect(aliceQueuedTurn.gitAuthorName).toBe("Alice Owner");
  expect(aliceQueuedTurn.gitAuthorEmail).toBe("alice@test.example");
  await expect
    .poll(async () => await bob.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);
  await expect
    .poll(async () => await alice.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);

  // 7. Admin/Owner Interrupt immediately revokes Bob's active turn GitHub lease.
  const sharedThreadUrl = bob.page.url();
  await bob.page.getByRole("button", { name: "New thread" }).first().click();
  await expect.poll(() => bob.page.url(), { timeout: 15_000 }).not.toBe(sharedThreadUrl);
  await bobComposer.waitFor({ state: "visible", timeout: 15_000 });
  await bobComposer.click();
  await bobComposer.fill("Bob own thread HOLD_TURN 4");
  await bobComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).some((r) => r.promptText.includes("HOLD_TURN 4")), {
      timeout: 25_000,
    })
    .toBe(true);
  const turn4 = readProbeRecords(probeLogPath).find((r) => r.promptText.includes("HOLD_TURN 4"))!;
  expect(queryCapturedGhToken(turn4).stdout.trim()).toBe(fakeGitHub.tokens.bob);

  const aliceSidebar = alice.page.locator("aside, [data-sidebar='sidebar']").first();
  const workingShelfBtn = alice.page.getByTestId("sidebar-working-shelf-toggle");
  await expect
    .poll(
      async () => (await workingShelfBtn.textContent({ timeout: 1_000 }).catch(() => "")) ?? "",
      { timeout: 20_000 },
    )
    .toContain("1");
  if ((await workingShelfBtn.getAttribute("aria-expanded")) !== "true") {
    await workingShelfBtn.focus();
    await workingShelfBtn.press("Enter");
  }
  await expect
    .poll(
      async () => (await alice.page.locator("[data-sidebar-row]").allTextContents()).join(" || "),
      { timeout: 10_000 },
    )
    .toContain("Bob own thread HOLD_TURN 4");
  const aliceBobRow = aliceSidebar
    .locator("[data-sidebar-row]", { hasText: "Bob own thread HOLD_TURN 4" })
    .first();
  await aliceBobRow.focus();
  await aliceBobRow.press("Enter");

  const adminInterruptBtn = alice.page.getByTestId("team-admin-interrupt-button");
  await adminInterruptBtn.waitFor({ state: "visible", timeout: 20_000 });
  await adminInterruptBtn.click();

  await expect.poll(() => queryCapturedGhToken(turn4).status, { timeout: 15_000 }).not.toBe(0);
  expect(queryCapturedAskpass(turn4, fakeGitHub.origin).status).not.toBe(0);

  NodeFS.writeFileSync(
    NodePath.join(projectDir, `github-probe-release-${turn4.turnNum}`),
    "ok",
    "utf8",
  );

  // 8. Unconfigured fail-closed + Ephemeral PAT zero-persistence + socket-close revocation.
  await bob.open("/settings/teams");
  await selectTeamSettingsTab(bob.page, "providers");
  await bob.page.getByTestId("team-my-github-disconnect").click();
  await confirmDestructiveActionDialog(bob.page);
  await bob.page.getByTestId("team-my-github-token-input").waitFor({ state: "visible" });
  fakeGitHub.reset();

  await bob.open("/");
  await selectTeamWorkspace(bob.page);
  await bob.page.getByRole("button", { name: "New thread" }).first().click();
  await bobComposer.waitFor({ state: "visible" });
  await bobComposer.fill("Unconfigured GitHub must fail closed RUN_MCP");
  await bobComposer.press("Enter");
  await expect
    .poll(() =>
      readProbeRecords(probeLogPath).some((record) =>
        record.promptText.includes("Unconfigured GitHub must fail closed"),
      ),
    )
    .toBe(true);
  const unconfigured = readProbeRecords(probeLogPath).find((record) =>
    record.promptText.includes("Unconfigured GitHub must fail closed"),
  )!;
  const disconnectedStatus = JSON.parse(
    unconfigured.githubStatus?.result?.content?.map((item) => item.text ?? "").join("\n") ?? "{}",
  );
  expect(disconnectedStatus).toMatchObject({ connected: false });
  expect(unconfigured.githubSearch?.result?.isError).toBe(true);
  expect(JSON.stringify(unconfigured.githubSearch)).toContain("Connect GitHub in Settings");
  expect(fakeGitHub.apiRequests()).toEqual([]);

  // Reconnect Bob with ephemeral (unremembered) PAT -> zero rows/files on Team Server,
  // and closing Bob's page revokes the active turn lease immediately!
  await bob.open("/settings/teams");
  await selectTeamSettingsTab(bob.page, "providers");
  await bob.page.getByTestId("team-my-github-advanced-toggle").click();
  await bob.page.getByTestId("team-my-github-api-url-input").fill(fakeGitHub.origin);
  await bob.page.getByTestId("team-my-github-token-input").fill(fakeGitHub.tokens.bob);
  await bob.page.getByTestId("team-my-github-save").click();
  await bob.page.getByTestId("team-my-github-login").waitFor({ state: "visible" });

  const database = new NodeSqlite.DatabaseSync(
    NodePath.join(topology.teamServer.home, "userdata", "statev2.sqlite"),
    { readOnly: true },
  );
  try {
    expect(
      database.prepare("SELECT count(*) AS count FROM team_github_member_credentials").get(),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
  expect(
    NodeFS.readdirSync(NodePath.join(topology.teamServer.home, "userdata", "secrets")).some(
      (name) => name.startsWith("team-github-member-"),
    ),
  ).toBe(false);

  await bob.open("/");
  await selectTeamWorkspace(bob.page);
  await bob.page.getByRole("button", { name: "New thread" }).first().click();
  await bobComposer.waitFor({ state: "visible" });
  await bobComposer.fill("Disconnect socket HOLD_TURN 5");
  await bobComposer.press("Enter");
  await expect
    .poll(() =>
      readProbeRecords(probeLogPath).some((record) =>
        record.promptText.includes("Disconnect socket HOLD_TURN 5"),
      ),
    )
    .toBe(true);
  const socketTurn = readProbeRecords(probeLogPath).find((record) =>
    record.promptText.includes("Disconnect socket HOLD_TURN 5"),
  )!;
  expect(queryCapturedGhToken(socketTurn).stdout.trim()).toBe(fakeGitHub.tokens.bob);
  await bob.page.close();
  await expect.poll(() => queryCapturedGhToken(socketTurn).status).not.toBe(0);
  expect(queryCapturedAskpass(socketTurn, fakeGitHub.origin).status).not.toBe(0);
  NodeFS.writeFileSync(
    NodePath.join(projectDir, `github-probe-release-${socketTurn.turnNum}`),
    "ok",
    "utf8",
  );

  // Phase 2 on the same team: GitHub App OAuth + PKCE, device flow, refresh rotation, and revoke.
  await alice.open("/settings/teams");
  await selectTeamSettingsTab(alice.page, "providers");
  await alice.page.getByTestId("team-my-github-disconnect").click();
  await confirmDestructiveActionDialog(alice.page);
  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-my-github-status")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("Not connected");

  await alice.page.getByTestId("team-github-app-client-id-input").fill("Iv1.e2eacme");
  await alice.page
    .getByTestId("team-github-app-client-secret-input")
    .fill("E2E_OAUTH_CLIENT_SECRET");
  await alice.page.getByTestId("team-github-app-advanced-toggle").click();
  await alice.page.getByTestId("team-github-app-web-url-input").fill(fakeGitHub.origin);
  await alice.page.getByTestId("team-github-app-api-url-input").fill(fakeGitHub.origin);
  await alice.page.getByTestId("team-github-app-save").click();

  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-github-app-status")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("Enabled");

  // Issue a short-lived (60s < 5 min margin) OAuth token so Alice's OAuth Turn 1 proactively
  // refreshes & rotates refresh_token, AND the rotated token ALSO stays short-lived (60s)
  // so revoking refresh immediately triggers fail-closed on Turn 2 without a 3rd OAuth round-trip!
  fakeGitHub.oauth.setNextAuthorizeUser({
    id: 401,
    login: "alice-oauth",
    name: "Alice OAuth",
    email: "alice-oauth@test.example",
  });
  fakeGitHub.oauth.setNextTokenExpiresIn(60);

  await completeBrowserOAuthFromSettings({
    settingsPage: alice.page,
    context: alice.context,
    expectedLogin: "alice-oauth",
    expectUnconnectedBeforeConfirm: true,
  });

  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-my-github-login")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("@alice-oauth");
  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-my-github-method-badge")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 10_000 },
    )
    .toContain("GitHub App");
  await alice.page
    .getByTestId("team-my-github-autorefresh-badge")
    .waitFor({ state: "visible", timeout: 10_000 });

  const initialAccessToken = fakeGitHub.oauth.mintedAccessTokens()[0]!;
  expect(initialAccessToken).toContain("ghu_e2e_alice-oauth_");
  expect(fakeGitHub.oauth.refreshHits()).toBe(0);

  // Bob opens a fresh page in his context, verifies no admin OAuth form, and signs in via RFC 8628 Device Flow!
  const bobOAuthPage = await bob.context.newPage();
  await bobOAuthPage.goto(`${bob.origin}/settings/teams`, { waitUntil: "domcontentloaded" });
  await selectTeamSettingsTab(bobOAuthPage, "providers");
  await bobOAuthPage
    .getByTestId("team-my-github-device-signin")
    .waitFor({ state: "visible", timeout: 20_000 });
  expect(await bobOAuthPage.getByTestId("team-github-app-form").count()).toBe(0);

  fakeGitHub.oauth.setNextTokenExpiresIn(28_800);
  await bobOAuthPage.getByTestId("team-my-github-device-signin").click();
  await bobOAuthPage
    .getByTestId("team-my-github-device-code")
    .waitFor({ state: "visible", timeout: 15_000 });
  const bobUserCode = (await bobOAuthPage
    .getByTestId("team-my-github-device-code")
    .textContent())!.trim();
  expect(bobUserCode).toMatch(/^TEAM-\d{4}$/);

  fakeGitHub.oauth.approveDeviceCode(bobUserCode, {
    id: 502,
    login: "bob-device",
    name: "Bob Device",
    email: "bob-device@test.example",
  });

  await expect
    .poll(
      async () =>
        (await bobOAuthPage
          .getByTestId("team-my-github-login")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 20_000 },
    )
    .toContain("@bob-device");
  await bobOAuthPage.close();

  // OAuth Turn 1 (Alice): initial 60s token refreshes ONCE into a fresh 8h rotated token!
  fakeGitHub.reset();
  fakeGitHub.oauth.setNextTokenExpiresIn(28_800);
  const countBeforeOAuthTurn1 = readProbeRecords(probeLogPath).length;
  await alice.open("/");
  await selectTeamWorkspace(alice.page);
  await alice.page.getByRole("button", { name: "New thread" }).first().click();
  await aliceComposer.waitFor({ state: "visible", timeout: 15_000 });
  await aliceComposer.click();
  await aliceComposer.fill("Alice OAuth Refresh Turn 1");
  await aliceComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(countBeforeOAuthTurn1 + 1);
  await expect
    .poll(async () => await alice.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);

  const oauthTurn1 = readProbeRecords(probeLogPath)[countBeforeOAuthTurn1]!;
  const oauthThreadPath = new URL(alice.page.url()).pathname;
  expect(fakeGitHub.oauth.refreshHits()).toBe(1);
  expect(oauthTurn1.hasRefreshTokenInEnv).toBe(false);
  expect(oauthTurn1.hasClientSecretInEnv).toBe(false);
  expect(oauthTurn1.gitAuthorName).toBe("Alice OAuth");
  expect(oauthTurn1.gitAuthorEmail).toBe("alice-oauth@test.example");
  expect(oauthTurn1.commitStatus).toBe(0);
  expect(oauthTurn1.pushStatus, oauthTurn1.pushStderr).toBe(0);
  expect(oauthTurn1.ghTokenStatus).toBe(0);
  expect(oauthTurn1.ghPrStatus).toBe(0);
  expect(oauthTurn1.ghTokenStdout).not.toBe(initialAccessToken);
  expect(oauthTurn1.ghTokenStdout).toContain("ghu_e2e_alice-oauth_");
  expect(fakeGitHub.gitRequests().some((r) => r.token === oauthTurn1.ghTokenStdout)).toBe(true);
  expect(fakeGitHub.createdPullRequests()[0]).toMatchObject({
    title: `PR turn ${oauthTurn1.turnNum}`,
    authorLogin: "alice-oauth",
    token: oauthTurn1.ghTokenStdout,
  });

  // Bare repo commit check for Alice OAuth.
  const oauthTurn1Log = NodeChildProcess.spawnSync(
    "git",
    [
      "--git-dir",
      fakeGitHub.bareRepoPath,
      "log",
      "-1",
      "--format=%an|%ae|%s",
      `refs/heads/turn-${oauthTurn1.turnNum}`,
    ],
    { encoding: "utf8" },
  );
  expect(oauthTurn1Log.status).toBe(0);
  expect(oauthTurn1Log.stdout.trim()).toBe(
    `Alice OAuth|alice-oauth@test.example|Commit for turn ${oauthTurn1.turnNum}`,
  );

  // OAuth Turn 2 (Revoked refresh): issue a near-expiry (60s) OAuth token, revoke refresh,
  // and verify Turn 2 fails closed with zero credentials & displays Reconnect banner!
  fakeGitHub.oauth.setNextTokenExpiresIn(60);
  await alice.open("/settings/teams");
  await selectTeamSettingsTab(alice.page, "providers");
  await alice.page
    .getByTestId("team-my-github-oauth-signin")
    .waitFor({ state: "visible", timeout: 15_000 });
  const mintedBeforeReauth = fakeGitHub.oauth.mintedAccessTokens().length;
  await completeBrowserOAuthFromSettings({
    settingsPage: alice.page,
    context: alice.context,
    expectedLogin: "alice-oauth",
  });
  await expect
    .poll(() => fakeGitHub.oauth.mintedAccessTokens().length, { timeout: 15_000 })
    .toBeGreaterThan(mintedBeforeReauth);

  fakeGitHub.oauth.setRefreshRevoked(true);
  await alice.open(oauthThreadPath);
  await aliceComposer.waitFor({ state: "visible", timeout: 15_000 });
  const countBeforeOAuthTurn2 = readProbeRecords(probeLogPath).length;
  await aliceComposer.click();
  await aliceComposer.fill("Alice Revoked Refresh Turn 2");
  await aliceComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(countBeforeOAuthTurn2 + 1);
  await expect
    .poll(async () => await alice.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);

  const oauthTurn2 = readProbeRecords(probeLogPath)[countBeforeOAuthTurn2]!;
  expect(oauthTurn2.pushStatus).not.toBe(0);
  expect(oauthTurn2.ghTokenStatus).not.toBe(0);
  expect(oauthTurn2.ghPrStatus).not.toBe(0);

  await alice.open("/settings/teams");
  await selectTeamSettingsTab(alice.page, "providers");
  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-my-github-status")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("Reconnect required");
  await alice.page
    .getByTestId("team-my-github-reconnect-banner")
    .waitFor({ state: "visible", timeout: 10_000 });

  // OAuth Reconnect + Disconnect lease revocation on active HOLD_TURN!
  fakeGitHub.oauth.setRefreshRevoked(false);
  fakeGitHub.oauth.setNextTokenExpiresIn(28_800);
  await completeBrowserOAuthFromSettings({
    settingsPage: alice.page,
    context: alice.context,
    expectedLogin: "alice-oauth",
  });
  await expect
    .poll(
      async () =>
        (await alice.page
          .getByTestId("team-my-github-status")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("Connected");

  const countBeforeOAuthTurn3 = readProbeRecords(probeLogPath).length;
  await alice.open("/");
  await alice.page.getByRole("button", { name: "New thread" }).first().click();
  await aliceComposer.waitFor({ state: "visible", timeout: 15_000 });
  await aliceComposer.click();
  await aliceComposer.fill("Alice Disconnect HOLD_TURN 6");
  await aliceComposer.press("Enter");

  await expect
    .poll(() => readProbeRecords(probeLogPath).length, { timeout: 25_000 })
    .toBeGreaterThanOrEqual(countBeforeOAuthTurn3 + 1);
  const oauthTurn3 = readProbeRecords(probeLogPath)[countBeforeOAuthTurn3]!;
  expect(queryCapturedGhToken(oauthTurn3).status).toBe(0);

  const settingsTab = await alice.context.newPage();
  await settingsTab.goto(`${alice.origin}/settings/teams`, { waitUntil: "domcontentloaded" });
  await selectTeamSettingsTab(settingsTab, "providers");
  await settingsTab
    .getByTestId("team-my-github-disconnect")
    .waitFor({ state: "visible", timeout: 20_000 });
  await settingsTab.getByTestId("team-my-github-disconnect").click();
  await confirmDestructiveActionDialog(settingsTab);

  await expect
    .poll(
      async () =>
        (await settingsTab
          .getByTestId("team-my-github-status")
          .textContent()
          .catch(() => "")) ?? "",
      { timeout: 15_000 },
    )
    .toContain("Not connected");

  await expect.poll(() => queryCapturedGhToken(oauthTurn3).status, { timeout: 15_000 }).not.toBe(0);
  await settingsTab.close();

  NodeFS.writeFileSync(
    NodePath.join(projectDir, `github-probe-release-${oauthTurn3.turnNum}`),
    "ok",
    "utf8",
  );
  await expect
    .poll(async () => await alice.page.getByRole("button", { name: "Stop generation" }).count(), {
      timeout: 20_000,
    })
    .toBe(0);
});
