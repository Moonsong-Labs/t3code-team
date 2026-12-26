import { isSnoozeOnlyRecoveryUpdate } from "./threadSnooze.ts";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { AuthEnvironmentScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  NonNegativeInt,
  ThreadId,
  type AuthSessionId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadLinkMetadata,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PreviewEvent } from "@t3tools/contracts/preview";
import { TeamOperationError, TEAM_WS_METHODS, type TeamViewId } from "@t3tools/contracts/team";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import { derive as deriveOrchestrationId } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as EventSink from "../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadLaunchResult } from "../orchestration-v2/ThreadLaunchService.ts";
import type * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import type * as PeerLinks from "../peer/PeerLinks.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import type * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import type * as TeamProviderManager from "./TeamProviderManager.ts";
import * as TeamService from "./TeamService.ts";
import {
  adaptSearchThreadsResultForUpstreamCompat,
  adaptShellSnapshotForUpstreamCompat,
  adaptShellStreamItemForUpstreamCompat,
  adaptThreadLinkMetadataForUpstreamCompat,
  adaptThreadStreamItemForUpstreamCompat,
  adaptThreadTitlesForUpstreamCompat,
} from "./upstreamMobileCompat.ts";

export interface TeamWsHandlerDeps {
  readonly callerScopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly serverAuth?: EnvironmentAuth.EnvironmentAuth["Service"];
  readonly peerLinks?: PeerLinks.PeerLinks["Service"];
  readonly peerClientPairing?: PeerClientPairing.PeerClientPairing["Service"];
  readonly projectService?: ProjectService.ProjectService["Service"];
  readonly repositoryIdentityResolver?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
  readonly eventSink?: EventSink.EventSinkV2["Service"];
  readonly projectionStore?: ProjectionStore.ProjectionStoreV2["Service"];
  readonly teamProviderManager?: TeamProviderManager.TeamProviderManager["Service"];
  readonly scheduledTaskService?: ScheduledTasks.ScheduledTaskService["Service"];
  readonly awaitSocketDisconnect?: Effect.Effect<void>;
}

export function makeTeamWsRpcHandlers(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  deps?: TeamWsHandlerDeps,
) {
  return {
    [TEAM_WS_METHODS.teamGetState]: () => teamService.getState(sessionId),
    [TEAM_WS_METHODS.teamSubscribeState]: () => teamService.streamState(sessionId),
    [TEAM_WS_METHODS.teamInitialize]: (
      payload: Parameters<typeof teamService.initializeTeam>[0]["payload"],
    ) => teamService.initializeTeam({ sessionId, payload }),
    [TEAM_WS_METHODS.teamLeave]: () =>
      teamService.leaveTeam({
        sessionId,
        deferCallerSessionRevocation:
          deps?.awaitSocketDisconnect !== undefined
            ? {
                awaitDisconnect: deps.awaitSocketDisconnect,
                fallbackDelay: Duration.millis(500),
              }
            : true,
        ...(deps?.peerClientPairing !== undefined
          ? { peerClientPairing: deps.peerClientPairing }
          : {}),
        ...(deps?.peerLinks !== undefined ? { peerLinks: deps.peerLinks } : {}),
      }),
    [TEAM_WS_METHODS.teamDelete]: (
      payload: Parameters<typeof teamService.deleteTeam>[0]["payload"],
    ) =>
      teamService.deleteTeam({
        sessionId,
        payload,
        ...(deps?.peerClientPairing !== undefined
          ? { peerClientPairing: deps.peerClientPairing }
          : {}),
        ...(deps?.peerLinks !== undefined ? { peerLinks: deps.peerLinks } : {}),
        ...(deps?.teamProviderManager !== undefined
          ? { teamProviderManager: deps.teamProviderManager }
          : {}),
        ...(deps?.scheduledTaskService !== undefined
          ? { scheduledTaskService: deps.scheduledTaskService }
          : {}),
      }),
    [TEAM_WS_METHODS.teamUpdateIcon]: (
      payload: Parameters<typeof teamService.updateIcon>[0]["payload"],
    ) => teamService.updateIcon({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUpdateMyPseudo]: (
      payload: Parameters<typeof teamService.updateMyPseudo>[0]["payload"],
    ) => teamService.updateMyPseudo({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUpdateMemberRole]: (
      payload: Parameters<typeof teamService.updateMemberRole>[0]["payload"],
    ) =>
      teamService.updateMemberRole({
        sessionId,
        payload,
        ...(deps?.peerClientPairing !== undefined
          ? { peerClientPairing: deps.peerClientPairing }
          : {}),
        ...(deps?.peerLinks !== undefined ? { peerLinks: deps.peerLinks } : {}),
      }),
    [TEAM_WS_METHODS.teamUpdateMemberStatus]: (
      payload: Parameters<typeof teamService.updateMemberStatus>[0]["payload"],
    ) =>
      teamService.updateMemberStatus({
        sessionId,
        payload,
        ...(deps?.peerClientPairing !== undefined
          ? { peerClientPairing: deps.peerClientPairing }
          : {}),
        ...(deps?.peerLinks !== undefined ? { peerLinks: deps.peerLinks } : {}),
      }),
    [TEAM_WS_METHODS.teamCreateMemberReconnectLink]: (
      payload: Parameters<typeof teamService.createMemberReconnectLink>[0]["payload"],
    ) =>
      teamService.createMemberReconnectLink({
        sessionId,
        payload,
        callerScopes: deps?.callerScopes ?? [],
      }),
    [TEAM_WS_METHODS.teamSetMemberPassword]: (
      payload: Parameters<typeof teamService.setMemberPassword>[0]["payload"],
    ) => teamService.setMemberPassword({ sessionId, payload }),
    [TEAM_WS_METHODS.teamSetPublicServerUrl]: (
      payload: Parameters<typeof teamService.setPublicServerUrl>[0]["payload"],
    ) => teamService.setPublicServerUrl({ sessionId, payload }),
    [TEAM_WS_METHODS.teamCreateInvite]: (
      payload: Parameters<typeof teamService.createInvite>[0]["payload"],
    ) => teamService.createInvite({ sessionId, payload }),
    [TEAM_WS_METHODS.teamRevokeInvite]: (
      payload: Parameters<typeof teamService.revokeInvite>[0]["payload"],
    ) => teamService.revokeInvite({ sessionId, payload }),
    [TEAM_WS_METHODS.teamCreateView]: (
      payload: Parameters<typeof teamService.createView>[0]["payload"],
    ) => teamService.createView({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUpdateView]: (
      payload: Parameters<typeof teamService.updateView>[0]["payload"],
    ) => teamService.updateView({ sessionId, payload }),
    [TEAM_WS_METHODS.teamDeleteView]: (
      payload: Parameters<typeof teamService.deleteView>[0]["payload"],
    ) => teamService.deleteView({ sessionId, payload }),
    [TEAM_WS_METHODS.teamSetThreadView]: (
      payload: Parameters<typeof teamService.setThreadView>[0]["payload"],
    ) => teamService.setThreadView({ sessionId, payload }),
    [TEAM_WS_METHODS.teamSetThreadLocked]: (
      payload: Parameters<typeof teamService.setThreadLocked>[0]["payload"],
    ) => teamService.setThreadLocked({ sessionId, payload }),
    [TEAM_WS_METHODS.teamListThreadAttributions]: () =>
      teamService
        .listThreadAttributions(sessionId)
        .pipe(Effect.map((attributions) => ({ attributions }))),
    [TEAM_WS_METHODS.teamPinThread]: (
      payload: Parameters<typeof teamService.pinThread>[0]["payload"],
    ) => teamService.pinThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUnpinThread]: (
      payload: Parameters<typeof teamService.unpinThread>[0]["payload"],
    ) => teamService.unpinThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamReorderPinnedThread]: (
      payload: Parameters<typeof teamService.reorderPinnedThread>[0]["payload"],
    ) => teamService.reorderPinnedThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamSnoozeThread]: (
      payload: Parameters<typeof teamService.snoozeThread>[0]["payload"],
    ) => teamService.snoozeThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUnsnoozeThread]: (
      payload: Parameters<typeof teamService.unsnoozeThread>[0]["payload"],
    ) => teamService.unsnoozeThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamFollowThread]: (
      payload: Parameters<typeof teamService.followThread>[0]["payload"],
    ) => teamService.followThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUnfollowThread]: (
      payload: Parameters<typeof teamService.unfollowThread>[0]["payload"],
    ) => teamService.unfollowThread({ sessionId, payload }),
    [TEAM_WS_METHODS.teamListFollowedThreads]: () =>
      teamService
        .listFollowedThreads(sessionId)
        .pipe(Effect.map((followedThreadIds) => ({ followedThreadIds }))),
    [TEAM_WS_METHODS.teamAssignProject]: (
      payload: Parameters<typeof teamService.assignProject>[0]["payload"],
    ) =>
      teamService.assignProject({
        sessionId,
        payload,
        ...(deps?.projectService !== undefined ? { projectService: deps.projectService } : {}),
      }),
    [TEAM_WS_METHODS.teamUnassignProject]: (
      payload: Parameters<typeof teamService.unassignProject>[0]["payload"],
    ) => teamService.unassignProject({ sessionId, payload }),
    [TEAM_WS_METHODS.teamAttachEnvironment]: (
      payload: Parameters<typeof teamService.attachEnvironment>[0]["payload"],
    ) =>
      teamService.attachEnvironment({
        sessionId,
        payload,
        ...(deps?.peerLinks !== undefined ? { peerLinks: deps.peerLinks } : {}),
      }),
    [TEAM_WS_METHODS.teamUpdateEnvironment]: (
      payload: Parameters<typeof teamService.updateEnvironment>[0]["payload"],
    ) =>
      teamService.updateEnvironment({
        sessionId,
        payload,
        ...(deps?.peerClientPairing !== undefined
          ? { peerClientPairing: deps.peerClientPairing }
          : {}),
      }),
    [TEAM_WS_METHODS.teamDetachEnvironment]: (
      payload: Parameters<typeof teamService.detachEnvironment>[0]["payload"],
    ) =>
      teamService.detachEnvironment({
        sessionId,
        payload,
        ...(deps?.peerLinks !== undefined ? { peerLinks: deps.peerLinks } : {}),
        ...(deps?.peerClientPairing !== undefined
          ? { peerClientPairing: deps.peerClientPairing }
          : {}),
      }),
    [TEAM_WS_METHODS.teamSyncLocalThread]: (
      payload: Parameters<typeof teamService.syncLocalThread>[0]["payload"],
    ) =>
      teamService.syncLocalThread({
        sessionId,
        payload,
        ...(deps?.eventSink !== undefined ? { eventSink: deps.eventSink } : {}),
        ...(deps?.projectionStore !== undefined ? { projectionStore: deps.projectionStore } : {}),
      }),
    [TEAM_WS_METHODS.teamCreateThreadNote]: (
      payload: Parameters<typeof teamService.createThreadNote>[0]["payload"],
    ) => teamService.createThreadNote({ sessionId, payload }),
    [TEAM_WS_METHODS.teamDeleteThreadNote]: (
      payload: Parameters<typeof teamService.deleteThreadNote>[0]["payload"],
    ) => teamService.deleteThreadNote({ sessionId, payload }),
    [TEAM_WS_METHODS.teamResolveThreadNote]: (
      payload: Parameters<typeof teamService.resolveThreadNote>[0]["payload"],
    ) => teamService.resolveThreadNote({ sessionId, payload }),
    [TEAM_WS_METHODS.teamEditThreadNote]: (
      payload: Parameters<typeof teamService.editThreadNote>[0]["payload"],
    ) => teamService.editThreadNote({ sessionId, payload }),
    [TEAM_WS_METHODS.teamReserveAcceptedNotes]: (
      payload: Parameters<typeof teamService.reserveAcceptedNotes>[0]["payload"],
    ) => teamService.reserveAcceptedNotes({ sessionId, payload }),
    [TEAM_WS_METHODS.teamReleaseAcceptedNotes]: (
      payload: Parameters<typeof teamService.releaseAcceptedNotes>[0]["payload"],
    ) => teamService.releaseAcceptedNotes({ sessionId, payload }),
    [TEAM_WS_METHODS.teamConsumeAcceptedNotes]: (
      payload: Parameters<typeof teamService.consumeAcceptedNotes>[0]["payload"],
    ) => teamService.consumeAcceptedNotes({ sessionId, payload }),
    [TEAM_WS_METHODS.teamListThreadNotes]: (
      payload: Parameters<typeof teamService.listThreadNotes>[0]["payload"],
    ) =>
      teamService.listThreadNotes({ sessionId, payload }).pipe(Effect.map((notes) => ({ notes }))),
    [TEAM_WS_METHODS.teamUpsertProvider]: (
      payload: Parameters<typeof teamService.upsertProvider>[0]["payload"],
    ) => teamService.upsertProvider({ sessionId, payload }),
    [TEAM_WS_METHODS.teamDeleteProvider]: (
      payload: Parameters<typeof teamService.deleteProvider>[0]["payload"],
    ) => teamService.deleteProvider({ sessionId, payload }),
    [TEAM_WS_METHODS.teamListProviderUsage]: () =>
      teamService.listProviderUsage(sessionId).pipe(Effect.map((usage) => ({ usage }))),
    [TEAM_WS_METHODS.teamSetAllowMemberCodexLogin]: (
      payload: Parameters<typeof teamService.setAllowMemberCodexLogin>[0]["payload"],
    ) => teamService.setAllowMemberCodexLogin({ sessionId, payload }),
    [TEAM_WS_METHODS.teamStartMyCodexLogin]: (
      payload: Parameters<typeof teamService.startMyCodexLogin>[0]["payload"],
    ) => teamService.startMyCodexLogin({ sessionId, payload }),
    [TEAM_WS_METHODS.teamGetMyCodexLoginStatus]: () => teamService.getMyCodexLoginStatus(sessionId),
    [TEAM_WS_METHODS.teamCancelMyCodexLogin]: () => teamService.cancelMyCodexLogin(sessionId),
    [TEAM_WS_METHODS.teamDisconnectMyCodex]: () => teamService.disconnectMyCodex(sessionId),
    [TEAM_WS_METHODS.teamStartAutomationCodexLogin]: (
      payload: Parameters<typeof teamService.startAutomationCodexLogin>[0]["payload"],
    ) => teamService.startAutomationCodexLogin({ sessionId, payload }),
    [TEAM_WS_METHODS.teamGetAutomationCodexLoginStatus]: () =>
      teamService.getAutomationCodexLoginStatus(sessionId),
    [TEAM_WS_METHODS.teamCancelAutomationCodexLogin]: () =>
      teamService.cancelAutomationCodexLogin(sessionId),
    [TEAM_WS_METHODS.teamDisconnectAutomationCodex]: () =>
      teamService.disconnectAutomationCodex(sessionId),
    [TEAM_WS_METHODS.teamSetAntigravitySeatConfig]: (
      payload: Parameters<typeof teamService.setAntigravitySeatConfig>[0]["payload"],
    ) => teamService.setAntigravitySeatConfig({ sessionId, payload }),
    [TEAM_WS_METHODS.teamStartMyAntigravityLogin]: () =>
      teamService.startMyAntigravityLogin(sessionId),
    [TEAM_WS_METHODS.teamSubmitMyAntigravityLogin]: (
      payload: Parameters<typeof teamService.submitMyAntigravityLogin>[0]["payload"],
    ) => teamService.submitMyAntigravityLogin({ sessionId, payload }),
    [TEAM_WS_METHODS.teamGetMyAntigravityLoginStatus]: () =>
      teamService.getMyAntigravityLoginStatus(sessionId),
    [TEAM_WS_METHODS.teamCancelMyAntigravityLogin]: () =>
      teamService.cancelMyAntigravityLogin(sessionId),
    [TEAM_WS_METHODS.teamDisconnectMyAntigravity]: () =>
      teamService.disconnectMyAntigravity(sessionId),
    [TEAM_WS_METHODS.teamStartSharedAntigravityLogin]: () =>
      teamService.startSharedAntigravityLogin(sessionId),
    [TEAM_WS_METHODS.teamSubmitSharedAntigravityLogin]: (
      payload: Parameters<typeof teamService.submitSharedAntigravityLogin>[0]["payload"],
    ) => teamService.submitSharedAntigravityLogin({ sessionId, payload }),
    [TEAM_WS_METHODS.teamGetSharedAntigravityLoginStatus]: () =>
      teamService.getSharedAntigravityLoginStatus(sessionId),
    [TEAM_WS_METHODS.teamCancelSharedAntigravityLogin]: () =>
      teamService.cancelSharedAntigravityLogin(sessionId),
    [TEAM_WS_METHODS.teamDisconnectSharedAntigravity]: () =>
      teamService.disconnectSharedAntigravity(sessionId),
    [TEAM_WS_METHODS.teamUpsertSkill]: (
      payload: Parameters<typeof teamService.upsertSkill>[0]["payload"],
    ) => teamService.upsertSkill({ sessionId, payload }),
    [TEAM_WS_METHODS.teamDeleteSkill]: (
      payload: Parameters<typeof teamService.deleteSkill>[0]["payload"],
    ) => teamService.deleteSkill({ sessionId, payload }),
    [TEAM_WS_METHODS.teamUpsertPreprompt]: (
      payload: Parameters<typeof teamService.upsertPreprompt>[0]["payload"],
    ) => teamService.upsertPreprompt({ sessionId, payload }),
    [TEAM_WS_METHODS.teamDeletePreprompt]: (
      payload: Parameters<typeof teamService.deletePreprompt>[0]["payload"],
    ) => teamService.deletePreprompt({ sessionId, payload }),
    [TEAM_WS_METHODS.teamIssueLocalSyncToken]: () => teamService.issueLocalSyncToken(sessionId),
    [TEAM_WS_METHODS.teamSyncLocalBinding]: (
      payload: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["syncLocalTeamBinding"]
      >[0],
    ) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager.syncLocalTeamBinding(payload)
            : Effect.succeed({
                synced: false,
                virtualInstanceIds: [],
                assetsRevision: NonNegativeInt.make(0),
              }),
        ),
      ),
    [TEAM_WS_METHODS.teamRemoveLocalBinding]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["removeLocalTeamBinding"]
      >[0];
    }) =>
      teamService
        .assertLocalBindingHostAllowed()
        .pipe(
          Effect.andThen(
            deps?.teamProviderManager !== undefined
              ? deps.teamProviderManager
                  .removeLocalTeamBinding(payload.teamId)
                  .pipe(Effect.map((removed) => ({ removed })))
              : Effect.succeed({ removed: false }),
          ),
        ),
    [TEAM_WS_METHODS.teamNotifyLocalAssetsUpdated]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["syncLocalAssetsDelta"]
      >[0];
      readonly revision: number;
    }) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager
                .syncLocalAssetsDelta(payload.teamId, { targetRevision: payload.revision })
                .pipe(
                  Effect.map((syncedRevision) => ({
                    syncedRevision: NonNegativeInt.make(Math.max(0, syncedRevision)),
                  })),
                  Effect.orElseSucceed(() => ({ syncedRevision: NonNegativeInt.make(0) })),
                )
            : Effect.succeed({ syncedRevision: NonNegativeInt.make(0) }),
        ),
      ),
    [TEAM_WS_METHODS.teamGetLocalCodexStatus]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["getLocalCodexStatus"]
      >[0];
    }) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager.getLocalCodexStatus(payload.teamId)
            : Effect.succeed({
                flowId: null,
                status: "idle" as const,
                mode: null,
                verificationUrl: null,
                userCode: null,
                error: null,
                codexAuth: null,
              }),
        ),
      ),
    [TEAM_WS_METHODS.teamStartLocalCodexLogin]: (
      payload: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["startLocalCodexLogin"]
      >[0],
    ) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager.startLocalCodexLogin(payload)
            : Effect.fail(
                new TeamOperationError({
                  code: "internal",
                  message: "Local team provider manager is unavailable on this device.",
                }),
              ),
        ),
      ),
    [TEAM_WS_METHODS.teamCancelLocalCodexLogin]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["cancelLocalCodexLogin"]
      >[0];
    }) =>
      teamService
        .assertLocalBindingHostAllowed()
        .pipe(
          Effect.andThen(
            deps?.teamProviderManager !== undefined
              ? deps.teamProviderManager.cancelLocalCodexLogin(payload.teamId)
              : Effect.succeed({ cancelled: false }),
          ),
        ),
    [TEAM_WS_METHODS.teamDisconnectLocalCodex]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["disconnectLocalCodex"]
      >[0];
    }) =>
      teamService
        .assertLocalBindingHostAllowed()
        .pipe(
          Effect.andThen(
            deps?.teamProviderManager !== undefined
              ? deps.teamProviderManager.disconnectLocalCodex(payload.teamId)
              : Effect.succeed({ disconnected: false }),
          ),
        ),
    [TEAM_WS_METHODS.teamGetLocalAntigravityStatus]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["getLocalAntigravityStatus"]
      >[0];
    }) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager.getLocalAntigravityStatus(payload.teamId)
            : Effect.succeed({
                flowId: null,
                status: "idle" as const,
                authMethod: null,
                responseKind: null,
                authorizationUrl: null,
                error: null,
                antigravityAuth: null,
              }),
        ),
      ),
    [TEAM_WS_METHODS.teamStartLocalAntigravityLogin]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["startLocalAntigravityLogin"]
      >[0];
    }) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager.startLocalAntigravityLogin(payload.teamId)
            : Effect.fail(
                new TeamOperationError({
                  code: "internal",
                  message: "Team provider manager is unavailable on this device.",
                }),
              ),
        ),
      ),
    [TEAM_WS_METHODS.teamSubmitLocalAntigravityLogin]: (
      payload: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["submitLocalAntigravityLogin"]
      >[0],
    ) =>
      teamService.assertLocalBindingHostAllowed().pipe(
        Effect.andThen(
          deps?.teamProviderManager !== undefined
            ? deps.teamProviderManager.submitLocalAntigravityLogin(payload)
            : Effect.fail(
                new TeamOperationError({
                  code: "internal",
                  message: "Team provider manager is unavailable on this device.",
                }),
              ),
        ),
      ),
    [TEAM_WS_METHODS.teamCancelLocalAntigravityLogin]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["cancelLocalAntigravityLogin"]
      >[0];
    }) =>
      teamService
        .assertLocalBindingHostAllowed()
        .pipe(
          Effect.andThen(
            deps?.teamProviderManager !== undefined
              ? deps.teamProviderManager.cancelLocalAntigravityLogin(payload.teamId)
              : Effect.succeed({ cancelled: false }),
          ),
        ),
    [TEAM_WS_METHODS.teamDisconnectLocalAntigravity]: (payload: {
      readonly teamId: Parameters<
        TeamProviderManager.TeamProviderManager["Service"]["disconnectLocalAntigravity"]
      >[0];
    }) =>
      teamService
        .assertLocalBindingHostAllowed()
        .pipe(
          Effect.andThen(
            deps?.teamProviderManager !== undefined
              ? deps.teamProviderManager.disconnectLocalAntigravity(payload.teamId)
              : Effect.succeed({ disconnected: false }),
          ),
        ),
    [TEAM_WS_METHODS.teamUpdateMyMobileVisibility]: (
      payload: Parameters<typeof teamService.updateMyMobileVisibility>[0]["payload"],
    ) => teamService.updateMyMobileVisibility({ sessionId, payload }),
    [TEAM_WS_METHODS.teamCreateMobilePairingLink]: (
      payload: Parameters<typeof teamService.createMobilePairingLink>[0]["payload"],
    ) =>
      teamService.createMobilePairingLink({
        sessionId,
        callerScopes: deps?.callerScopes ?? [],
        payload,
        ...(deps?.serverAuth !== undefined ? { serverAuth: deps.serverAuth } : {}),
      }),
    [TEAM_WS_METHODS.teamListMyMobilePairingLinks]: () =>
      teamService
        .listMyMobilePairingLinks({
          sessionId,
          ...(deps?.serverAuth !== undefined ? { serverAuth: deps.serverAuth } : {}),
        })
        .pipe(Effect.map((pairingLinks) => ({ pairingLinks }))),
    [TEAM_WS_METHODS.teamRevokeMyMobilePairingLink]: (
      payload: Parameters<typeof teamService.revokeMyMobilePairingLink>[0]["payload"],
    ) =>
      teamService.revokeMyMobilePairingLink({
        sessionId,
        payload,
        ...(deps?.serverAuth !== undefined ? { serverAuth: deps.serverAuth } : {}),
      }),
    [TEAM_WS_METHODS.teamReadLocalGitHubShare]: (payload: { teamId: string }) =>
      teamService.readLocalGitHubShare(sessionId, payload.teamId),
    [TEAM_WS_METHODS.teamSaveLocalGitHubShare]: (payload: {
      teamId: string;
      credential: Parameters<typeof teamService.saveLocalGitHubShare>[2];
    }) => teamService.saveLocalGitHubShare(sessionId, payload.teamId, payload.credential),
    [TEAM_WS_METHODS.teamClearLocalGitHubShare]: (payload: { teamId: string }) =>
      teamService.clearLocalGitHubShare(sessionId, payload.teamId),
    [TEAM_WS_METHODS.teamConnectMyGitHub]: (
      payload: Parameters<typeof teamService.connectMyGitHub>[0]["payload"],
    ) => teamService.connectMyGitHub({ sessionId, payload }),
    [TEAM_WS_METHODS.teamDisconnectMyGitHub]: () => teamService.disconnectMyGitHub({ sessionId }),
    [TEAM_WS_METHODS.teamSetAutomationGitHub]: (
      payload: Parameters<typeof teamService.setAutomationGitHub>[0]["payload"],
    ) => teamService.setAutomationGitHub({ sessionId, payload }),
    [TEAM_WS_METHODS.teamClearAutomationGitHub]: () =>
      teamService.clearAutomationGitHub({ sessionId }),
    [TEAM_WS_METHODS.teamSetGitHubAppConfig]: (
      payload: Parameters<typeof teamService.setGitHubAppConfig>[0]["payload"],
    ) => teamService.setGitHubAppConfig({ sessionId, payload }),
    [TEAM_WS_METHODS.teamClearGitHubAppConfig]: () =>
      teamService.clearGitHubAppConfig({ sessionId }),
    [TEAM_WS_METHODS.teamStartGitHubOAuth]: (
      payload: Parameters<typeof teamService.startGitHubOAuth>[0]["payload"],
    ) => teamService.startGitHubOAuth({ sessionId, payload }),
    [TEAM_WS_METHODS.teamCompleteGitHubOAuth]: (
      payload: Parameters<typeof teamService.completeGitHubOAuth>[0]["payload"],
    ) => teamService.completeGitHubOAuth({ sessionId, payload }),
    [TEAM_WS_METHODS.teamStartGitHubDeviceFlow]: (
      payload: Parameters<typeof teamService.startGitHubDeviceFlow>[0]["payload"],
    ) => teamService.startGitHubDeviceFlow({ sessionId, payload }),
    [TEAM_WS_METHODS.teamPollGitHubDeviceFlow]: (
      payload: Parameters<typeof teamService.pollGitHubDeviceFlow>[0]["payload"],
    ) => teamService.pollGitHubDeviceFlow({ sessionId, payload }),
    [TEAM_WS_METHODS.teamCancelGitHubDeviceFlow]: (
      payload: Parameters<typeof teamService.cancelGitHubDeviceFlow>[0]["payload"],
    ) => teamService.cancelGitHubDeviceFlow({ sessionId, payload }),
    [TEAM_WS_METHODS.teamListGitHubRepositories]: () =>
      teamService.listGitHubRepositories({
        sessionId,
        ...(deps?.projectService !== undefined ? { projectService: deps.projectService } : {}),
        ...(deps?.repositoryIdentityResolver !== undefined
          ? { repositoryIdentityResolver: deps.repositoryIdentityResolver }
          : {}),
      }),
    [TEAM_WS_METHODS.teamSetQueuedRunEditLock]: (
      payload: Parameters<typeof teamService.setQueuedRunEditLock>[0]["payload"],
    ) => teamService.setQueuedRunEditLock({ sessionId, payload }),
  };
}

/**
 * Stamps server-authoritative `creatorMemberId` and `authorMemberId` from stored orchestration
 * events after a WebSocket command commits. Records both run-level (`run.created`) and prompt-level
 * (`message.updated` for user messages, covering steering prompts within an active run) attribution.
 * Short-circuits as a no-op in personal mode.
 */
export const recordTeamDispatchEvents = (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  storedEvents: ReadonlyArray<{ readonly event: OrchestrationV2DomainEvent }>,
  command?: OrchestrationV2Command,
  noteReservationToken?: string | null,
  activeRunIdBeforeDispatch?: string | null,
) =>
  Effect.forEach(
    storedEvents,
    ({ event }) => {
      if (event.type === "thread.settled" && command?.type === "thread.settle") {
        return teamService.clearActorThreadPinAfterSettlement(
          { kind: "session", sessionId },
          command.threadId,
        );
      }
      if (event.type === "thread.created") {
        return teamService.recordThreadCreated({
          sessionId,
          threadId: event.payload.id,
          projectId: event.payload.projectId,
        });
      }
      if (event.type === "run.created") {
        return teamService.recordTurnAuthored({
          sessionId,
          threadId: event.payload.threadId,
          turnId: event.payload.id,
        });
      }
      if (event.type === "run.updated" && event.payload.status !== "queued") {
        if (typeof teamService.clearQueuedRunEditLock === "function") {
          return teamService.clearQueuedRunEditLock({
            threadId: event.payload.threadId,
            runId: event.payload.id,
          });
        }
      }
      if (event.type === "thread.deleted") {
        if (typeof teamService.clearQueuedRunEditLock === "function") {
          return teamService.clearQueuedRunEditLock({
            threadId: event.payload.id,
          });
        }
      }
      if (event.type === "message.updated" && event.payload.role === "user") {
        const messageTimestamp = event.payload.updatedAt ?? event.occurredAt;
        const visitedAt = DateTime.isDateTime(messageTimestamp)
          ? DateTime.formatIso(messageTimestamp)
          : typeof messageTimestamp === "string"
            ? messageTimestamp
            : null;
        return teamService
          .recordTurnAuthored({
            sessionId,
            threadId: event.payload.threadId,
            turnId: `msg:${event.payload.id}`,
          })
          .pipe(
            Effect.andThen(() =>
              visitedAt !== null
                ? teamService.isTeamConfigured().pipe(
                    Effect.flatMap((configured) =>
                      configured
                        ? teamService
                            .recordActorThreadVisit({
                              actor: { kind: "session", sessionId },
                              threadId: event.payload.threadId,
                              visitedAt,
                            })
                            .pipe(Effect.ignore)
                        : Effect.void,
                    ),
                    Effect.ignore,
                  )
                : Effect.void,
            ),
          );
      }
      return Effect.void;
    },
    { discard: true },
  ).pipe(
    Effect.andThen(() => {
      if (
        typeof teamService.clearQueuedRunEditLock === "function" &&
        command?.type === "queued-run.cancel"
      ) {
        return teamService.clearQueuedRunEditLock({
          threadId: command.threadId,
          runId: command.runId,
        });
      }
      return Effect.void;
    }),
    Effect.andThen(() => {
      if (typeof teamService.notifyQueuedMessage !== "function") {
        return Effect.void;
      }
      const queuedRunEntry = storedEvents.find(
        ({ event }) => event.type === "run.created" && event.payload.status === "queued",
      );
      if (!queuedRunEntry || queuedRunEntry.event.type !== "run.created") {
        return Effect.void;
      }
      const queuedRun = queuedRunEntry.event.payload;
      const userMessageEntry = storedEvents.find(
        ({ event }) => event.type === "message.updated" && event.payload.role === "user",
      );
      const messageText =
        userMessageEntry && userMessageEntry.event.type === "message.updated"
          ? userMessageEntry.event.payload.text
          : command?.type === "message.dispatch"
            ? command.text
            : "";
      return teamService
        .notifyQueuedMessage({
          actor: { kind: "session", sessionId },
          threadId: queuedRun.threadId,
          queuedRunId: queuedRun.id,
          ...(command !== undefined ? { commandId: command.commandId } : {}),
          ...(activeRunIdBeforeDispatch != null ? { activeRunId: activeRunIdBeforeDispatch } : {}),
          messageText,
        })
        .pipe(Effect.asVoid);
    }),
    Effect.andThen(
      command?.type === "message.dispatch"
        ? (() => {
            const createdRun = storedEvents.find(({ event }) => event.type === "run.created");
            const targetTurnId =
              createdRun && createdRun.event.type === "run.created"
                ? createdRun.event.payload.id
                : `msg:${command.messageId}`;
            return teamService.finalizeNotesForDispatchedTurn({
              sessionId,
              threadId: command.threadId,
              targetTurnId,
              acceptedNotes: command.teamAcceptedNotes ?? [],
              reservationToken: noteReservationToken ?? null,
            });
          })()
        : Effect.void,
    ),
  );

/**
 * Stamps server-authoritative `creatorMemberId` and initial run/prompt `authorMemberId` after
 * `orchestration.launchThread` commits. Short-circuits as a no-op in personal mode.
 */
export const recordTeamThreadLaunch = Effect.fn("TeamWsHandlers.recordTeamThreadLaunch")(function* (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  result: Pick<ThreadLaunchResult, "threadId" | "projection" | "resumed">,
  options?: {
    readonly projectId?: ProjectId;
    readonly viewId?: TeamViewId;
    readonly locked?: boolean;
  },
) {
  if (result.resumed) return;
  const runIds = result.projection.runs.map((run) => run.id);
  const userMessages = result.projection.messages.filter((message) => message.role === "user");
  const userMessageTurnIds = userMessages.map((message) => `msg:${message.id}`);
  const latestUserMessage = userMessages.at(-1);
  const initialVisitedAt =
    latestUserMessage !== undefined
      ? DateTime.isDateTime(latestUserMessage.updatedAt)
        ? DateTime.formatIso(latestUserMessage.updatedAt)
        : typeof latestUserMessage.updatedAt === "string"
          ? latestUserMessage.updatedAt
          : null
      : null;
  const turnIds = [...runIds, ...userMessageTurnIds];
  yield* teamService.recordThreadCreated({
    sessionId,
    threadId: result.threadId,
    ...(options?.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options?.viewId !== undefined ? { viewId: options.viewId } : {}),
    ...(options?.locked !== undefined ? { locked: options.locked } : {}),
  });
  yield* Effect.forEach(
    turnIds,
    (turnId) =>
      teamService.recordTurnAuthored({
        sessionId,
        threadId: result.threadId,
        turnId,
      }),
    { discard: true },
  );
  if (initialVisitedAt !== null) {
    yield* teamService.isTeamConfigured().pipe(
      Effect.flatMap((configured) =>
        configured
          ? teamService
              .recordActorThreadVisit({
                actor: { kind: "session", sessionId },
                threadId: result.threadId,
                visitedAt: initialVisitedAt,
              })
              .pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.ignore,
    );
  }
});

export const filterShellSnapshotForSession = Effect.fn("TeamWsHandlers.filterShellSnapshot")(
  function* (
    teamService: TeamService.TeamService["Service"],
    sessionId: AuthSessionId,
    snapshot: OrchestrationV2ShellSnapshot,
    options?: { readonly upstreamCompat?: boolean },
  ) {
    return yield* adaptShellSnapshotForUpstreamCompat(
      teamService,
      sessionId,
      snapshot,
      options?.upstreamCompat === true,
    );
  },
);

const filterShellStreamItemForSession = Effect.fn("TeamWsHandlers.filterShellStreamItem")(
  function* (
    teamService: TeamService.TeamService["Service"],
    sessionId: AuthSessionId,
    item: OrchestrationV2ShellStreamItem,
    options?: { readonly upstreamCompat?: boolean },
  ): Effect.fn.Return<OrchestrationV2ShellStreamItem | null> {
    return yield* adaptShellStreamItemForUpstreamCompat(
      teamService,
      sessionId,
      item,
      options?.upstreamCompat === true,
    );
  },
);

export const filterSearchThreadsResultForSession = Effect.fn(
  "TeamWsHandlers.filterSearchThreadsResult",
)(function* (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  result: OrchestrationV2SearchThreadsResult,
  options?: { readonly upstreamCompat?: boolean },
) {
  if (!(yield* teamService.isTeamConfigured())) {
    return result;
  }
  const allIds = [
    ...result.matches.map((match) => match.threadId),
    ...(result.threads ?? []).map((thread) => thread.id),
  ];
  const readableIds = yield* teamService.filterReadableThreadIds(sessionId, allIds);
  const filtered: OrchestrationV2SearchThreadsResult = {
    ...result,
    matches: result.matches.filter((match) => readableIds.has(match.threadId)),
    ...(result.threads === undefined
      ? {}
      : { threads: result.threads.filter((thread) => readableIds.has(thread.id)) }),
  };
  return yield* adaptSearchThreadsResultForUpstreamCompat(
    teamService,
    filtered,
    options?.upstreamCompat === true,
    sessionId,
  );
});

export const filterThreadTitlesForSession = Effect.fn("TeamWsHandlers.filterThreadTitles")(
  function* (
    teamService: TeamService.TeamService["Service"],
    sessionId: AuthSessionId,
    titles: Readonly<Record<ThreadId, string>>,
    options?: { readonly upstreamCompat?: boolean },
  ): Effect.fn.Return<Record<ThreadId, string>> {
    const filtered = yield* filterThreadRecordByReadableIds(teamService, sessionId, titles);
    return options?.upstreamCompat === true
      ? yield* adaptThreadTitlesForUpstreamCompat(teamService, filtered, true)
      : filtered;
  },
);

export const filterThreadLinkMetadataForSession = Effect.fn(
  "TeamWsHandlers.filterThreadLinkMetadata",
)(function* (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  metadata: Readonly<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>>,
  options?: { readonly upstreamCompat?: boolean },
): Effect.fn.Return<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>> {
  const filtered = yield* filterThreadRecordByReadableIds(teamService, sessionId, metadata);
  return options?.upstreamCompat === true
    ? yield* adaptThreadLinkMetadataForUpstreamCompat(teamService, filtered, true)
    : filtered;
});

export const teamThreadSubscriptionInput = Effect.fn("TeamWsHandlers.threadSubscriptionInput")(
  function* <T extends { readonly afterSequence?: number }>(
    teamService: TeamService.TeamService["Service"],
    input: T,
  ) {
    if (input.afterSequence === undefined || !(yield* teamService.isTeamConfigured())) return input;
    // Snooze changes are private to the member and have no shared event sequence to replay.
    const { afterSequence: _afterSequence, ...snapshotInput } = input;
    return snapshotInput;
  },
);

export const adaptThreadStreamForSession = <E, R>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  threadId: ThreadId,
  stream: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
  snapshot: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
  options?: { readonly upstreamCompat?: boolean; readonly alreadyAdapted?: boolean },
): Stream.Stream<OrchestrationV2ThreadStreamItem, E, R> => {
  if (options?.upstreamCompat !== true && options?.alreadyAdapted === true) {
    return stream;
  }
  return Stream.unwrap(
    teamService.isTeamConfigured().pipe(
      Effect.map((configured) => {
        if (!configured && options?.alreadyAdapted === true) {
          return stream;
        }
        const merged =
          configured && options?.upstreamCompat === true
            ? Stream.merge(
                stream,
                teamService.subscribeAccessChanges().pipe(
                  Stream.filterEffect((change) =>
                    (change.type === "memberSnooze" ||
                      change.type === "memberPin" ||
                      change.type === "memberVisit") &&
                    change.threadId === threadId
                      ? teamService.shouldRefreshShellForAccessChange(sessionId, change, options)
                      : Effect.succeed(false),
                  ),
                  Stream.mapEffect(() => Stream.runHead(snapshot)),
                  Stream.filter(Option.isSome),
                  Stream.map((item) => item.value),
                ),
                { haltStrategy: "left" },
              ).pipe((items) =>
                Stream.suspend(() => {
                  let deliveredSequence = -1;
                  return items.pipe(
                    Stream.filter((item) => {
                      if (item.kind === "synchronized") return true;
                      const sequence =
                        item.kind === "snapshot" ? item.snapshotSequence : item.sequence;
                      if (sequence < deliveredSequence) return false;
                      deliveredSequence = sequence;
                      return true;
                    }),
                  );
                }),
              )
            : stream;
        return options?.alreadyAdapted === true
          ? merged
          : merged.pipe(
              Stream.mapEffect((item) =>
                item.kind === "text-delta"
                  ? teamService
                      .isThreadTextOnly(sessionId, threadId)
                      .pipe(Effect.map((textOnly) => (textOnly ? null : item)))
                  : adaptThreadStreamItemForUpstreamCompat(
                      teamService,
                      item,
                      options?.upstreamCompat === true,
                      sessionId,
                    ),
              ),
              Stream.filter((item): item is OrchestrationV2ThreadStreamItem => item !== null),
            );
      }),
    ),
  );
};

export const interceptTeamThreadSnooze = Effect.fn("TeamWsHandlers.interceptTeamThreadSnooze")(
  function* (
    teamService: TeamService.TeamService["Service"],
    sessionId: AuthSessionId,
    command: OrchestrationV2Command,
    projectionStore?: ProjectionStore.ProjectionStoreV2["Service"],
  ) {
    if (
      command.type === "thread.pin" ||
      command.type === "thread.unpin" ||
      command.type === "thread.pin.reorder"
    ) {
      if (!(yield* teamService.isTeamConfigured())) return false;
      yield* teamService.updateActorThreadPin({
        actor: { kind: "session", sessionId },
        threadId: command.threadId,
        action:
          command.type === "thread.pin"
            ? "pin"
            : command.type === "thread.unpin"
              ? "unpin"
              : "reorder",
        ...("orderKey" in command && command.orderKey !== undefined
          ? { orderKey: command.orderKey }
          : {}),
      });
      return true;
    }
    if (command.type === "thread.metadata.update" && command.limitRecovery?.snooze !== undefined) {
      if (!(yield* teamService.isTeamConfigured())) return false;
      const { threadId, limitRecovery } = command;
      if (!isSnoozeOnlyRecoveryUpdate(command)) {
        return yield* new TeamOperationError({
          code: "invalid_input",
          message: "Update the team snooze separately from shared thread settings.",
        });
      }
      yield* teamService.updateActorThreadSnooze({
        actor: { kind: "session", sessionId },
        threadId,
        snoozedUntil: limitRecovery.snooze ? limitRecovery.resetAt : null,
      });
      return true;
    }
    if (
      command.type !== "thread.snooze" &&
      command.type !== "thread.unsnooze" &&
      command.type !== "thread.visit" &&
      command.type !== "thread.mark-unread"
    )
      return false;
    if (!(yield* teamService.isTeamConfigured())) return false;
    if (command.type === "thread.visit") {
      yield* teamService.recordActorThreadVisit({
        actor: { kind: "session", sessionId },
        threadId: command.threadId,
        visitedAt: command.visitedAt,
      });
      yield* teamService.updateActorThreadSnooze({
        actor: { kind: "session", sessionId },
        threadId: command.threadId,
        snoozedUntil: null,
        expiredOnly: true,
      });
      return true;
    }
    if (command.type === "thread.mark-unread") {
      if (projectionStore === undefined) {
        return yield* new TeamOperationError({
          code: "internal",
          message: "Could not resolve thread state to mark unread.",
        });
      }
      const shell = yield* projectionStore
        .getThreadShell(command.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      yield* teamService.markActorThreadUnread({
        actor: { kind: "session", sessionId },
        threadId: command.threadId,
        latestRunCompletedAt: shell?.latestRunCompletedAt ?? null,
      });
      yield* teamService.updateActorThreadSnooze({
        actor: { kind: "session", sessionId },
        threadId: command.threadId,
        snoozedUntil: null,
        expiredOnly: true,
      });
      return true;
    }
    yield* teamService.updateActorThreadSnooze({
      actor: { kind: "session", sessionId },
      threadId: command.threadId,
      snoozedUntil: command.type === "thread.snooze" ? command.snoozedUntil : null,
      expiredOnly: false,
    });
    return true;
  },
);

export const filterThreadRecordByReadableIds = Effect.fn(
  "TeamWsHandlers.filterThreadRecordByReadableIds",
)(function* <T>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  record: Readonly<Record<ThreadId, T>>,
): Effect.fn.Return<Record<ThreadId, T>> {
  const keys = Object.keys(record) as Array<ThreadId>;
  if (keys.length === 0 || !(yield* teamService.isTeamConfigured())) {
    return { ...record };
  }
  const readableIds = yield* teamService.filterReadableThreadIds(sessionId, keys);
  const filtered = {} as Record<ThreadId, T>;
  for (const key of keys) {
    if (readableIds.has(key)) {
      filtered[key] = record[key]!;
    }
  }
  return filtered;
});

export const assertCanReadAssetResource = (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  resource: AssetResource,
): Effect.Effect<void, EnvironmentAuthorizationError> => {
  switch (resource._tag) {
    case "draft-workspace-file":
      return teamService.assertCanAccessLocalEnvironment(sessionId);
    case "workspace-file":
    case "media-file":
    case "tool-output-image":
      return teamService.assertCanReadThreadExecution(sessionId, resource.threadId);
    case "attachment":
      return teamService.assertCanReadAttachment(sessionId, resource.attachmentId);
    default:
      return Effect.void;
  }
};

export const prepareTeamDispatchAttribution = (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  command: OrchestrationV2Command,
): Effect.Effect<ThreadId | null, EnvironmentAuthorizationError> => {
  if (command.type === "thread.create") {
    return teamService
      .prepareThreadAttribution({
        sessionId,
        threadId: command.threadId,
        projectId: command.projectId,
      })
      .pipe(Effect.map((prepared) => (prepared ? command.threadId : null)));
  }
  if (command.type === "thread.fork") {
    return teamService
      .prepareThreadInheritedFromParent({
        parentThreadId: command.sourceThreadId,
        threadId: command.targetThreadId,
        creatorSessionId: sessionId,
      })
      .pipe(Effect.map((prepared) => (prepared ? command.targetThreadId : null)));
  }
  if (command.type === "delegated_task.request") {
    const childThreadId = deriveOrchestrationId.delegatedTaskThread({
      commandId: command.commandId,
    });
    return teamService
      .prepareThreadInheritedFromParent({
        parentThreadId: command.parentThreadId,
        threadId: childThreadId,
        creatorSessionId: sessionId,
      })
      .pipe(Effect.map((prepared) => (prepared ? childThreadId : null)));
  }
  return Effect.succeed(null);
};

export const filterTerminalMetadataStreamForSession = <E, R>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  stream: Stream.Stream<TerminalMetadataStreamEvent, E, R>,
): Stream.Stream<TerminalMetadataStreamEvent, E, R> =>
  stream.pipe(
    Stream.mapEffect((event) =>
      Effect.gen(function* () {
        if (!(yield* teamService.isTeamConfigured())) {
          return event;
        }
        if (event.type === "snapshot") {
          if (event.terminals.length === 0) return event;
          const readableIds = new Set(
            yield* teamService.filterReadableThreadIds(
              sessionId,
              event.terminals.map((terminal) => ThreadId.make(terminal.threadId)),
            ),
          );
          for (const id of readableIds) {
            if (yield* teamService.isThreadTextOnly(sessionId, id)) readableIds.delete(id);
          }
          return {
            ...event,
            terminals: event.terminals.filter((terminal) =>
              readableIds.has(ThreadId.make(terminal.threadId)),
            ),
          } satisfies TerminalMetadataStreamEvent;
        }
        const threadId =
          event.type === "upsert"
            ? ThreadId.make(event.terminal.threadId)
            : ThreadId.make(event.threadId);
        const readable = yield* teamService.canReadThread(sessionId, threadId);
        return readable && !(yield* teamService.isThreadTextOnly(sessionId, threadId))
          ? event
          : null;
      }),
    ),
    Stream.filter((event): event is TerminalMetadataStreamEvent => event !== null),
  );

export const filterPreviewEventsStreamForSession = <E, R>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  stream: Stream.Stream<PreviewEvent, E, R>,
): Stream.Stream<PreviewEvent, E, R> =>
  stream.pipe(
    Stream.mapEffect((event) =>
      Effect.gen(function* () {
        if (!(yield* teamService.isTeamConfigured())) {
          return event;
        }
        const readable = yield* teamService.canReadThread(sessionId, ThreadId.make(event.threadId));
        return readable &&
          !(yield* teamService.isThreadTextOnly(sessionId, ThreadId.make(event.threadId)))
          ? event
          : null;
      }),
    ),
    Stream.filter((event): event is PreviewEvent => event !== null),
  );

export const filterDeviceStateForSession = Effect.fn("TeamWsHandlers.filterDeviceState")(function* (
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  state: DeviceServiceState,
): Effect.fn.Return<DeviceServiceState> {
  if (!(yield* teamService.isTeamConfigured())) {
    return state;
  }
  const threadIds = [
    ...state.sessions.map((session) => session.threadId),
    ...(state.bootingDevices ?? []).map((device) => device.threadId),
  ];
  if (threadIds.length === 0) {
    return state;
  }
  const readableIds = new Set(yield* teamService.filterReadableThreadIds(sessionId, threadIds));
  for (const id of readableIds) {
    if (yield* teamService.isThreadTextOnly(sessionId, id)) readableIds.delete(id);
  }
  return {
    ...state,
    sessions: state.sessions.filter((session) => readableIds.has(session.threadId)),
    ...(state.bootingDevices === undefined
      ? {}
      : {
          bootingDevices: state.bootingDevices.filter((device) => readableIds.has(device.threadId)),
        }),
  };
});

/**
 * Guards any thread-scoped stream (`subscribeThread`, `subscribeCommandOutput`,
 * `subscribePromptSuggestion`, `searchThreadStream`, `subscribeWorktreeSetup`, `terminalAttach`,
 * `terminalObserve`) against live access revocation. Subscribes to team access changes before the
 * initial authorization check so revocations racing with stream bootstrap are never missed.
 */
export const guardThreadScopedStreamForSession = <A, E, R>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  threadId: ThreadId,
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E | EnvironmentAuthorizationError, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const accessChanges = yield* teamService.openAccessChangeSubscription();
      yield* teamService.assertCanReadThread(sessionId, threadId);
      const revocationStream: Stream.Stream<never, EnvironmentAuthorizationError> =
        accessChanges.pipe(
          Stream.mapEffect((change) => {
            if (
              change.type === "memberVisibility" ||
              change.type === "memberFollow" ||
              change.type === "memberPin" ||
              change.type === "memberSnooze" ||
              change.type === "memberVisit" ||
              change.type === "memberPseudo" ||
              (change.type === "threadView" && change.threadId !== threadId)
            ) {
              return Effect.void;
            }
            return teamService.assertCanReadThread(sessionId, threadId);
          }),
          Stream.filter(() => false),
        ) as Stream.Stream<never, EnvironmentAuthorizationError>;
      return Stream.merge(stream, revocationStream, { haltStrategy: "either" });
    }),
  );

export const guardThreadExecutionStreamForSession = <A, E, R>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  threadId: ThreadId,
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E | EnvironmentAuthorizationError, R> =>
  guardThreadScopedStreamForSession(
    teamService,
    sessionId,
    threadId,
    Stream.unwrap(
      teamService
        .assertCanReadThreadExecution(sessionId, threadId)
        .pipe(
          Effect.as(
            stream.pipe(
              Stream.mapEffect((item) =>
                teamService.assertCanReadThreadExecution(sessionId, threadId).pipe(Effect.as(item)),
              ),
            ),
          ),
        ),
    ),
  );

/**
 * Merges live team access-change snapshots into `subscribeShell` so moving a thread to a narrower
 * View or changing view/role rules immediately drops unauthorized threads from connected clients.
 */
export const withTeamShellAccessUpdates = <E, R>(
  teamService: TeamService.TeamService["Service"],
  sessionId: AuthSessionId,
  loadFilteredSnapshot: () => Effect.Effect<OrchestrationV2ShellSnapshot, E, R>,
  stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>,
  options?: {
    readonly upstreamCompat?: boolean;
  },
): Stream.Stream<OrchestrationV2ShellStreamItem, E, R> => {
  const filteredStream = stream.pipe(
    // Preserve rechunked replay+synchronized chunks for downstream shell wire compaction.
    Stream.mapAccumArrayEffect(
      () => undefined,
      (
        _,
        items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
      ): Effect.Effect<readonly [undefined, ReadonlyArray<OrchestrationV2ShellStreamItem>]> =>
        Effect.forEach(items, (item) =>
          filterShellStreamItemForSession(teamService, sessionId, item, options),
        ).pipe(
          Effect.map(
            (filtered) =>
              [
                undefined,
                filtered.filter((item): item is OrchestrationV2ShellStreamItem => item !== null),
              ] as const,
          ),
        ),
    ),
  );
  const accessSnapshots: Stream.Stream<OrchestrationV2ShellStreamItem, E, R> = teamService
    .subscribeAccessChanges()
    .pipe(
      Stream.filterEffect((change) =>
        typeof teamService.shouldRefreshShellForAccessChange === "function"
          ? teamService.shouldRefreshShellForAccessChange(sessionId, change, options)
          : Effect.succeed(true),
      ),
      Stream.mapEffect(() =>
        loadFilteredSnapshot().pipe(
          Effect.map((snapshot): OrchestrationV2ShellStreamItem => ({
            kind: "snapshot",
            snapshot,
          })),
        ),
      ),
    );
  return Stream.merge(filteredStream, accessSnapshots, { haltStrategy: "left" });
};
