import {
  effectiveTeamThreadNoteBody,
  effectiveTeamThreadNoteHash,
  requiresTeamNoteApprovalConfirmation,
  type TeamMember,
  type TeamThreadNote,
  type TeamType,
} from "@t3tools/contracts/team";

export function resolveTeamThreadNoteCardState(input: {
  readonly note: TeamThreadNote;
  readonly currentMember: Pick<TeamMember, "id"> | null;
  readonly teamType: TeamType | null | undefined;
  readonly isComposerEmpty: boolean;
  readonly isThreadRunning: boolean;
  readonly hasDispatchHandler: boolean;
}) {
  const { note, currentMember, teamType, isComposerEmpty, isThreadRunning, hasDispatchHandler } =
    input;
  const isAuthor = currentMember !== null && currentMember.id === note.authorMemberId;
  return {
    effectiveBody: effectiveTeamThreadNoteBody(note),
    expectedAcceptHash: effectiveTeamThreadNoteHash(note),
    expectedEditOriginalHash: note.originalContentHash,
    canAuthorDelete: isAuthor && note.status === "pending",
    // Fail closed to "personal" confirmation semantics when team state is not yet hydrated.
    needsConfirmation: requiresTeamNoteApprovalConfirmation(
      note.authorRole,
      teamType ?? "personal",
    ),
    canShowAcceptAndSend:
      note.status === "pending" && isComposerEmpty && !isThreadRunning && hasDispatchHandler,
  };
}

export function resolveAcceptedNoteDispatch(input: {
  readonly sendImmediately: boolean;
  readonly isThreadRunning: boolean;
  readonly hasDispatchHandler: boolean;
}): { readonly dispatch: boolean; readonly queueBehindActive: boolean } {
  const dispatch = (input.sendImmediately || input.isThreadRunning) && input.hasDispatchHandler;
  return {
    dispatch,
    queueBehindActive: input.isThreadRunning,
  };
}
