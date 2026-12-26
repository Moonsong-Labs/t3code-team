import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TeamId,
  TeamMemberId,
  TeamThreadNoteId,
  type TeamPseudo,
  type TeamThreadNote,
} from "@t3tools/contracts/team";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveAcceptedNoteDispatch,
  resolveTeamThreadNoteCardState,
} from "./TeamThreadNoteCard.logic";

const NOW = "2026-06-01T12:00:00.000Z";
const authorId = TeamMemberId.make("member-author");
const reviewerId = TeamMemberId.make("member-reviewer");

function makeNote(overrides?: Partial<TeamThreadNote>): TeamThreadNote {
  return {
    id: TeamThreadNoteId.make("note-1"),
    threadId: ThreadId.make("thread-1"),
    teamId: TeamId.make("team-1"),
    authorMemberId: authorId,
    authorPseudo: "bob" as TeamPseudo,
    authorRole: "regular",
    originalBody: "Original text",
    originalContentHash: "hash-original",
    editedBody: null,
    editedContentHash: null,
    status: "pending",
    anchorTurnId: null,
    anchorSeq: 1,
    includedInTurnId: null,
    resolvedByMemberId: null,
    resolvedByPseudo: null,
    resolvedAt: null,
    createdAt: NOW,
    ...overrides,
  };
}

describe("TeamThreadNoteCard.logic", () => {
  it("requires prompt-injection confirmation on Personal Teams (including unhydrated fallback) and for regular roles", () => {
    const ownerNote = makeNote({ authorRole: "owner" });
    const adminNote = makeNote({ authorRole: "admin" });
    const regularNote = makeNote({ authorRole: "regular" });

    // Personal Team always requires confirmation, even for owner-authored notes.
    expect(
      resolveTeamThreadNoteCardState({
        note: ownerNote,
        currentMember: { id: reviewerId },
        teamType: "personal",
        isComposerEmpty: true,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }).needsConfirmation,
    ).toBe(true);

    // Missing/unhydrated teamType fails closed to Personal confirmation semantics.
    expect(
      resolveTeamThreadNoteCardState({
        note: ownerNote,
        currentMember: { id: reviewerId },
        teamType: undefined,
        isComposerEmpty: true,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }).needsConfirmation,
    ).toBe(true);

    // Professional Team skips confirmation for owner/admin, but requires it for regular members.
    expect(
      resolveTeamThreadNoteCardState({
        note: adminNote,
        currentMember: { id: reviewerId },
        teamType: "professional",
        isComposerEmpty: true,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }).needsConfirmation,
    ).toBe(false);
    expect(
      resolveTeamThreadNoteCardState({
        note: regularNote,
        currentMember: { id: reviewerId },
        teamType: "professional",
        isComposerEmpty: true,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }).needsConfirmation,
    ).toBe(true);
  });

  it("uses editedContentHash for TOCTOU accept verification while preserving originalContentHash for edits", () => {
    const editedNote = makeNote({
      editedBody: "Reviewed text",
      editedContentHash: "hash-edited",
    });
    const state = resolveTeamThreadNoteCardState({
      note: editedNote,
      currentMember: { id: authorId },
      teamType: "professional",
      isComposerEmpty: true,
      isThreadRunning: false,
      hasDispatchHandler: true,
    });
    expect(state.effectiveBody).toBe("Reviewed text");
    expect(state.expectedAcceptHash).toBe("hash-edited");
    expect(state.expectedEditOriginalHash).toBe("hash-original");
    expect(state.canAuthorDelete).toBe(true);

    // Non-edited note uses originalContentHash for both accept and edit.
    const rawNote = makeNote();
    const rawState = resolveTeamThreadNoteCardState({
      note: rawNote,
      currentMember: { id: authorId },
      teamType: "professional",
      isComposerEmpty: true,
      isThreadRunning: false,
      hasDispatchHandler: true,
    });
    expect(rawState.expectedAcceptHash).toBe("hash-original");
  });

  it("hides Accept & Send when composer is non-empty, thread is running, or handler is absent", () => {
    const base = {
      note: makeNote(),
      currentMember: { id: reviewerId },
      teamType: "professional" as const,
    };

    expect(
      resolveTeamThreadNoteCardState({
        ...base,
        isComposerEmpty: true,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }).canShowAcceptAndSend,
    ).toBe(true);
    expect(
      resolveTeamThreadNoteCardState({
        ...base,
        isComposerEmpty: false,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }).canShowAcceptAndSend,
    ).toBe(false);
    expect(
      resolveTeamThreadNoteCardState({
        ...base,
        isComposerEmpty: true,
        isThreadRunning: true,
        hasDispatchHandler: true,
      }).canShowAcceptAndSend,
    ).toBe(false);
    expect(
      resolveTeamThreadNoteCardState({
        ...base,
        isComposerEmpty: true,
        isThreadRunning: false,
        hasDispatchHandler: false,
      }).canShowAcceptAndSend,
    ).toBe(false);
  });

  it("sets mid-turn queueBehindActive dispatch flags accurately", () => {
    expect(
      resolveAcceptedNoteDispatch({
        sendImmediately: false,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }),
    ).toEqual({ dispatch: false, queueBehindActive: false });
    expect(
      resolveAcceptedNoteDispatch({
        sendImmediately: true,
        isThreadRunning: false,
        hasDispatchHandler: true,
      }),
    ).toEqual({ dispatch: true, queueBehindActive: false });
    expect(
      resolveAcceptedNoteDispatch({
        sendImmediately: false,
        isThreadRunning: true,
        hasDispatchHandler: true,
      }),
    ).toEqual({ dispatch: true, queueBehindActive: true });
    expect(
      resolveAcceptedNoteDispatch({
        sendImmediately: true,
        isThreadRunning: true,
        hasDispatchHandler: false,
      }),
    ).toEqual({ dispatch: false, queueBehindActive: true });
  });
});
