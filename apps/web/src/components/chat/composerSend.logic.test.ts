import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  composerDraftContentChanged,
  environmentsReadingEveryThread,
  multipleModelSendBlock,
} from "./composerSend.logic";

import { pastedKeyAction, sharedKeySettings, teamKeyPolicy } from "./teamPastedSecrets";

it("protects bound runners and Team servers even if workspace state is missing", () => {
  const ordinary = { environment: {} };
  expect(teamKeyPolicy(null, false)).toBe("blocked");
  expect(teamKeyPolicy(ordinary, false)).toBe("standalone");
  expect(teamKeyPolicy(ordinary, true)).toBe("blocked");
  expect(teamKeyPolicy({ environment: { teamConfigured: true } }, false)).toBe("blocked");
  for (const teamPastedSecretPolicy of ["turn", "blocked"] as const) {
    expect(
      teamKeyPolicy({ environment: { teamConfigured: false }, teamPastedSecretPolicy }, false),
    ).toBe(teamPastedSecretPolicy);
  }
});

it("keeps detected keys out of Team drafts even for plain paste and missing permissions", () => {
  for (const pasteAsText of [false, true]) {
    expect(pastedKeyAction({ protect: true, canStore: false, pasteAsText })).toBe("block");
    expect(pastedKeyAction({ protect: true, canStore: true, pasteAsText })).toBe("secure");
    expect(pastedKeyAction({ protect: false, canStore: false, pasteAsText })).toBe("plain");
    expect(pastedKeyAction({ protect: false, canStore: true, pasteAsText })).toBe(
      pasteAsText ? "plain" : "secure",
    );
  }
});

const local = EnvironmentId.make("local");

it("offers only authorized Team settings destinations and carries no key data", () => {
  const input = {
    environmentId: local,
    teamType: "professional",
    member: { role: "admin", status: "active" },
    providers: true,
    automation: true,
  } as const;
  const target = { to: "/settings/teams", search: { environmentId: local, tab: "providers" } };
  const providers = { ...target, hash: "teams-providers" };
  const automation = { ...target, hash: "teams-github-automation" };
  expect(sharedKeySettings(input)).toEqual([providers, automation]);
  expect(
    sharedKeySettings({ ...input, providers: false, member: { role: "owner", status: "active" } }),
  ).toEqual([automation]);
  expect(sharedKeySettings({ ...input, automation: false })).toEqual([providers]);
  expect(sharedKeySettings({ ...input, teamType: "personal" })).toEqual([]);
  expect(sharedKeySettings({ ...input, member: { role: "admin", status: "suspended" } })).toEqual(
    [],
  );
  expect(sharedKeySettings({ ...input, member: { role: "regular", status: "active" } })).toEqual(
    [],
  );
});
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("environmentsReadingEveryThread", () => {
  const remote = EnvironmentId.make("remote");
  const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
  const readers = (
    threadContexts: ReadonlyArray<typeof localThread>,
    draftEnvironmentId: EnvironmentId,
    linked: ReadonlyArray<EnvironmentId>,
  ) =>
    environmentsReadingEveryThread({
      threadContexts,
      candidateEnvironmentIds: [local, remote],
      draftEnvironmentId,
      linkedEnvironments: new Map(linked.map((id) => [id, id])),
    });

  it("keeps only a machine holding every thread, even when the draft's machine links to it", () => {
    expect(readers([remoteThread], local, [remote])).toEqual([remote]);
  });

  it("counts the draft's machine through its links when the threads are split", () => {
    expect(readers([localThread, remoteThread], local, [remote])).toEqual([local]);
    expect(readers([localThread, remoteThread], local, [])).toEqual([]);
    expect(readers([localThread, remoteThread], remote, [])).toEqual([]);
  });
});
