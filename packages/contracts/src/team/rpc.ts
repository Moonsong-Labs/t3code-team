import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  TeamSetMemberPasswordInput,
  TeamSetPublicServerUrlInput,
  TeamAntigravityLoginStatusResult,
  TeamAssignProjectInput,
  TeamAttachEnvironmentInput,
  TeamAutomationGitHubIdentity,
  TeamCancelAntigravityLoginResult,
  TeamCancelGitHubDeviceFlowInput,
  TeamCancelGitHubDeviceFlowResult,
  TeamCancelMyCodexLoginResult,
  TeamClearAutomationGitHubResult,
  TeamClearGitHubAppConfigResult,
  TeamCompleteGitHubOAuthInput,
  TeamConnectMyGitHubInput,
  TeamConsumeAcceptedNotesInput,
  TeamConsumeAcceptedNotesResult,
  TeamCreateInviteInput,
  TeamCreateMemberReconnectLinkInput,
  TeamCreateMemberReconnectLinkResult,
  TeamCreateMobilePairingLinkInput,
  TeamCreateMobilePairingLinkResult,
  TeamCreateThreadNoteInput,
  TeamCreateViewInput,
  TeamDeletePrepromptInput,
  TeamDeletePrepromptResult,
  TeamDeleteInput,
  TeamDeleteProviderInput,
  TeamDeleteProviderResult,
  TeamDeleteResult,
  TeamDeleteSkillInput,
  TeamDeleteSkillResult,
  TeamDeleteThreadNoteInput,
  TeamDeleteThreadNoteResult,
  TeamDeleteViewInput,
  TeamDeleteViewResult,
  TeamDetachEnvironmentInput,
  TeamDetachEnvironmentResult,
  TeamDisconnectAntigravityResult,
  TeamDisconnectMyCodexResult,
  TeamDisconnectMyGitHubResult,
  TeamEditThreadNoteInput,
  TeamEnvironment,
  TeamGitHubAppConfig,
  TeamGitHubIdentity,
  TeamListGitHubRepositoriesResult,
  TeamInitializeInput,
  TeamInitializeResult,
  TeamInviteCreatedResult,
  TeamIssueLocalSyncTokenResult,
  TeamLeaveResult,
  TeamListFollowedThreadsResult,
  TeamListMyMobilePairingLinksResult,
  TeamListProviderUsageResult,
  TeamListThreadAttributionsResult,
  TeamListThreadNotesInput,
  TeamListThreadNotesResult,
  TeamLocalAntigravityTeamInput,
  TeamLocalCodexTeamInput,
  TeamMember,
  TeamMemberCodexLoginStatusResult,
  TeamNotifyLocalAssetsUpdatedInput,
  TeamNotifyLocalAssetsUpdatedResult,
  TeamOperationError,
  TeamPollGitHubDeviceFlowInput,
  TeamPollGitHubDeviceFlowResult,
  TeamPreprompt,
  TeamProjectAssignment,
  TeamProvider,
  TeamReleaseAcceptedNotesInput,
  TeamReleaseAcceptedNotesResult,
  TeamRemoveLocalBindingInput,
  TeamRemoveLocalBindingResult,
  TeamReserveAcceptedNotesInput,
  TeamReserveAcceptedNotesResult,
  TeamResolveThreadNoteInput,
  TeamRevokeInviteInput,
  TeamRevokeInviteResult,
  TeamRevokeMobilePairingLinkInput,
  TeamRevokeMobilePairingLinkResult,
  TeamSetAllowMemberCodexLoginInput,
  TeamSetAntigravitySeatConfigInput,
  TeamSetAutomationGitHubInput,
  TeamSetGitHubAppConfigInput,
  TeamSetQueuedRunEditLockInput,
  TeamSetQueuedRunEditLockResult,
  TeamSetThreadLockedInput,
  TeamSetThreadViewInput,
  TeamSkill,
  TeamStartGitHubDeviceFlowInput,
  TeamStartGitHubDeviceFlowResult,
  TeamStartGitHubOAuthInput,
  TeamStartGitHubOAuthResult,
  TeamStartLocalCodexLoginInput,
  TeamStartMyCodexLoginInput,
  TeamStateSnapshot,
  TeamStateStreamEvent,
  TeamSubmitAntigravityLoginInput,
  TeamSubmitLocalAntigravityLoginInput,
  TeamSyncLocalBindingInput,
  TeamSyncLocalBindingResult,
  TeamSyncLocalThreadInput,
  TeamSyncLocalThreadResult,
  TeamThreadAttribution,
  TeamThreadFollowInput,
  TeamThreadPinInput,
  TeamThreadPinReorderInput,
  TeamThreadPinState,
  TeamThreadSnoozeInput,
  TeamThreadUnsnoozeInput,
  TeamThreadSnoozeResult,
  TeamThreadFollowResult,
  TeamThreadNote,
  TeamUnassignProjectInput,
  TeamUnassignProjectResult,
  TeamUpdateEnvironmentInput,
  TeamUpdateMemberRoleInput,
  TeamUpdateMemberStatusInput,
  TeamUpdateMyMobileVisibilityInput,
  TeamUpdateMyPseudoInput,
  TeamUpdateIconInput,
  TeamWorkspace,
  TeamUpdateViewInput,
  TeamUpsertPrepromptInput,
  TeamUpsertProviderInput,
  TeamUpsertSkillInput,
  TeamView,
} from "./schemas.ts";

export const TEAM_WS_METHODS = {
  teamGetState: "team.getState",
  teamSubscribeState: "team.subscribeState",
  teamInitialize: "team.initialize",
  teamLeave: "team.leave",
  teamDelete: "team.delete",
  teamUpdateIcon: "team.updateIcon",
  teamUpdateMyPseudo: "team.updateMyPseudo",
  teamUpdateMemberRole: "team.updateMemberRole",
  teamUpdateMemberStatus: "team.updateMemberStatus",
  teamCreateMemberReconnectLink: "team.createMemberReconnectLink",
  teamSetMemberPassword: "team.setMemberPassword",
  teamSetPublicServerUrl: "team.setPublicServerUrl",
  teamCreateInvite: "team.createInvite",
  teamRevokeInvite: "team.revokeInvite",
  teamCreateView: "team.createView",
  teamUpdateView: "team.updateView",
  teamDeleteView: "team.deleteView",
  teamSetThreadView: "team.setThreadView",
  teamSetThreadLocked: "team.setThreadLocked",
  teamListThreadAttributions: "team.listThreadAttributions",
  teamPinThread: "team.pinThread",
  teamUnpinThread: "team.unpinThread",
  teamReorderPinnedThread: "team.reorderPinnedThread",
  teamSnoozeThread: "team.snoozeThread",
  teamUnsnoozeThread: "team.unsnoozeThread",
  teamFollowThread: "team.followThread",
  teamUnfollowThread: "team.unfollowThread",
  teamListFollowedThreads: "team.listFollowedThreads",
  teamAssignProject: "team.assignProject",
  teamUnassignProject: "team.unassignProject",
  teamAttachEnvironment: "team.attachEnvironment",
  teamUpdateEnvironment: "team.updateEnvironment",
  teamDetachEnvironment: "team.detachEnvironment",
  teamSyncLocalThread: "team.syncLocalThread",
  teamCreateThreadNote: "team.createThreadNote",
  teamDeleteThreadNote: "team.deleteThreadNote",
  teamResolveThreadNote: "team.resolveThreadNote",
  teamEditThreadNote: "team.editThreadNote",
  teamReserveAcceptedNotes: "team.reserveAcceptedNotes",
  teamReleaseAcceptedNotes: "team.releaseAcceptedNotes",
  teamConsumeAcceptedNotes: "team.consumeAcceptedNotes",
  teamListThreadNotes: "team.listThreadNotes",
  teamUpsertProvider: "team.upsertProvider",
  teamDeleteProvider: "team.deleteProvider",
  teamListProviderUsage: "team.listProviderUsage",
  teamSetAllowMemberCodexLogin: "team.setAllowMemberCodexLogin",
  teamStartMyCodexLogin: "team.startMyCodexLogin",
  teamGetMyCodexLoginStatus: "team.getMyCodexLoginStatus",
  teamCancelMyCodexLogin: "team.cancelMyCodexLogin",
  teamDisconnectMyCodex: "team.disconnectMyCodex",
  teamStartAutomationCodexLogin: "team.startAutomationCodexLogin",
  teamGetAutomationCodexLoginStatus: "team.getAutomationCodexLoginStatus",
  teamCancelAutomationCodexLogin: "team.cancelAutomationCodexLogin",
  teamDisconnectAutomationCodex: "team.disconnectAutomationCodex",
  teamSetAntigravitySeatConfig: "team.setAntigravitySeatConfig",
  teamStartMyAntigravityLogin: "team.startMyAntigravityLogin",
  teamSubmitMyAntigravityLogin: "team.submitMyAntigravityLogin",
  teamGetMyAntigravityLoginStatus: "team.getMyAntigravityLoginStatus",
  teamCancelMyAntigravityLogin: "team.cancelMyAntigravityLogin",
  teamDisconnectMyAntigravity: "team.disconnectMyAntigravity",
  teamStartSharedAntigravityLogin: "team.startSharedAntigravityLogin",
  teamSubmitSharedAntigravityLogin: "team.submitSharedAntigravityLogin",
  teamGetSharedAntigravityLoginStatus: "team.getSharedAntigravityLoginStatus",
  teamCancelSharedAntigravityLogin: "team.cancelSharedAntigravityLogin",
  teamDisconnectSharedAntigravity: "team.disconnectSharedAntigravity",
  teamUpsertSkill: "team.upsertSkill",
  teamDeleteSkill: "team.deleteSkill",
  teamUpsertPreprompt: "team.upsertPreprompt",
  teamDeletePreprompt: "team.deletePreprompt",
  teamIssueLocalSyncToken: "team.issueLocalSyncToken",
  teamSyncLocalBinding: "team.syncLocalBinding",
  teamRemoveLocalBinding: "team.removeLocalBinding",
  teamNotifyLocalAssetsUpdated: "team.notifyLocalAssetsUpdated",
  teamGetLocalCodexStatus: "team.getLocalCodexStatus",
  teamStartLocalCodexLogin: "team.startLocalCodexLogin",
  teamCancelLocalCodexLogin: "team.cancelLocalCodexLogin",
  teamDisconnectLocalCodex: "team.disconnectLocalCodex",
  teamGetLocalAntigravityStatus: "team.getLocalAntigravityStatus",
  teamStartLocalAntigravityLogin: "team.startLocalAntigravityLogin",
  teamSubmitLocalAntigravityLogin: "team.submitLocalAntigravityLogin",
  teamCancelLocalAntigravityLogin: "team.cancelLocalAntigravityLogin",
  teamDisconnectLocalAntigravity: "team.disconnectLocalAntigravity",
  teamUpdateMyMobileVisibility: "team.updateMyMobileVisibility",
  teamCreateMobilePairingLink: "team.createMobilePairingLink",
  teamListMyMobilePairingLinks: "team.listMyMobilePairingLinks",
  teamRevokeMyMobilePairingLink: "team.revokeMyMobilePairingLink",
  teamReadLocalGitHubShare: "team.readLocalGitHubShare",
  teamSaveLocalGitHubShare: "team.saveLocalGitHubShare",
  teamClearLocalGitHubShare: "team.clearLocalGitHubShare",
  teamConnectMyGitHub: "team.connectMyGitHub",
  teamDisconnectMyGitHub: "team.disconnectMyGitHub",
  teamSetAutomationGitHub: "team.setAutomationGitHub",
  teamClearAutomationGitHub: "team.clearAutomationGitHub",
  teamSetGitHubAppConfig: "team.setGitHubAppConfig",
  teamClearGitHubAppConfig: "team.clearGitHubAppConfig",
  teamStartGitHubOAuth: "team.startGitHubOAuth",
  teamCompleteGitHubOAuth: "team.completeGitHubOAuth",
  teamStartGitHubDeviceFlow: "team.startGitHubDeviceFlow",
  teamPollGitHubDeviceFlow: "team.pollGitHubDeviceFlow",
  teamCancelGitHubDeviceFlow: "team.cancelGitHubDeviceFlow",
  teamListGitHubRepositories: "team.listGitHubRepositories",
  teamSetQueuedRunEditLock: "team.setQueuedRunEditLock",
} as const;

export const TEAM_CLIENT_GUARDED_RPC_SCOPES = {
  [TEAM_WS_METHODS.teamInitialize]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamLeave]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamDelete]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamUpdateIcon]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamUpdateMyPseudo]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamUpdateMyMobileVisibility]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamCreateMobilePairingLink]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamRevokeMyMobilePairingLink]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamUpdateMemberRole]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamUpdateMemberStatus]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCreateMemberReconnectLink]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSetMemberPassword]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSetPublicServerUrl]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCreateInvite]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamRevokeInvite]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCreateView]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamUpdateView]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDeleteView]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamSetThreadView]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamSetThreadLocked]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamPinThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamUnpinThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamReorderPinnedThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamSnoozeThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamUnsnoozeThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamFollowThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamUnfollowThread]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamAssignProject]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamUnassignProject]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamAttachEnvironment]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamUpdateEnvironment]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamDetachEnvironment]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSyncLocalThread]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCreateThreadNote]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDeleteThreadNote]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamResolveThreadNote]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamEditThreadNote]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamReserveAcceptedNotes]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamReleaseAcceptedNotes]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamConsumeAcceptedNotes]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamUpsertProvider]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamDeleteProvider]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSetAllowMemberCodexLogin]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamStartMyCodexLogin]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCancelMyCodexLogin]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDisconnectMyCodex]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamStartAutomationCodexLogin]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamCancelAutomationCodexLogin]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamDisconnectAutomationCodex]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSetAntigravitySeatConfig]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamStartMyAntigravityLogin]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamSubmitMyAntigravityLogin]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCancelMyAntigravityLogin]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDisconnectMyAntigravity]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamStartSharedAntigravityLogin]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSubmitSharedAntigravityLogin]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamCancelSharedAntigravityLogin]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamDisconnectSharedAntigravity]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamUpsertSkill]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDeleteSkill]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamUpsertPreprompt]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDeletePreprompt]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamIssueLocalSyncToken]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamSyncLocalBinding]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamRemoveLocalBinding]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamNotifyLocalAssetsUpdated]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamStartLocalCodexLogin]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamCancelLocalCodexLogin]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamDisconnectLocalCodex]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamStartLocalAntigravityLogin]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamSubmitLocalAntigravityLogin]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamCancelLocalAntigravityLogin]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamDisconnectLocalAntigravity]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamReadLocalGitHubShare]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamSaveLocalGitHubShare]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamClearLocalGitHubShare]: AuthProvidersManageScope,
  [TEAM_WS_METHODS.teamConnectMyGitHub]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamDisconnectMyGitHub]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamSetAutomationGitHub]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamClearAutomationGitHub]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamSetGitHubAppConfig]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamClearGitHubAppConfig]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamStartGitHubOAuth]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCompleteGitHubOAuth]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamStartGitHubDeviceFlow]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamPollGitHubDeviceFlow]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamCancelGitHubDeviceFlow]: AuthOrchestrationOperateScope,
  [TEAM_WS_METHODS.teamSetQueuedRunEditLock]: AuthOrchestrationOperateScope,
} as const;

export const TEAM_RPC_REQUIRED_SCOPES = {
  ...TEAM_CLIENT_GUARDED_RPC_SCOPES,
  [TEAM_WS_METHODS.teamGetState]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamSubscribeState]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamListThreadAttributions]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamListFollowedThreads]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamListThreadNotes]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamListMyMobilePairingLinks]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamListGitHubRepositories]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamListProviderUsage]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamGetMyCodexLoginStatus]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamGetAutomationCodexLoginStatus]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamGetLocalCodexStatus]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamGetMyAntigravityLoginStatus]: AuthOrchestrationReadScope,
  [TEAM_WS_METHODS.teamGetSharedAntigravityLoginStatus]: AuthAccessWriteScope,
  [TEAM_WS_METHODS.teamGetLocalAntigravityStatus]: AuthOrchestrationReadScope,
} as const;

const TeamRpcError = Schema.Union([TeamOperationError, EnvironmentAuthorizationError]);

const WsTeamGetStateRpc = Rpc.make(TEAM_WS_METHODS.teamGetState, {
  payload: Schema.Struct({}),
  success: TeamStateSnapshot,
  error: TeamRpcError,
});

const WsTeamSubscribeStateRpc = Rpc.make(TEAM_WS_METHODS.teamSubscribeState, {
  payload: Schema.Struct({}),
  success: TeamStateStreamEvent,
  error: TeamRpcError,
  stream: true,
});

const WsTeamInitializeRpc = Rpc.make(TEAM_WS_METHODS.teamInitialize, {
  payload: TeamInitializeInput,
  success: TeamInitializeResult,
  error: TeamRpcError,
});

const WsTeamLeaveRpc = Rpc.make(TEAM_WS_METHODS.teamLeave, {
  payload: Schema.Struct({}),
  success: TeamLeaveResult,
  error: TeamRpcError,
});

const WsTeamDeleteRpc = Rpc.make(TEAM_WS_METHODS.teamDelete, {
  payload: TeamDeleteInput,
  success: TeamDeleteResult,
  error: TeamRpcError,
});

const WsTeamUpdateIconRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateIcon, {
  payload: TeamUpdateIconInput,
  success: TeamWorkspace,
  error: TeamRpcError,
});

const WsTeamUpdateMyPseudoRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateMyPseudo, {
  payload: TeamUpdateMyPseudoInput,
  success: TeamMember,
  error: TeamRpcError,
});

const WsTeamUpdateMemberRoleRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateMemberRole, {
  payload: TeamUpdateMemberRoleInput,
  success: TeamMember,
  error: TeamRpcError,
});

const WsTeamUpdateMemberStatusRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateMemberStatus, {
  payload: TeamUpdateMemberStatusInput,
  success: TeamMember,
  error: TeamRpcError,
});

const WsTeamCreateInviteRpc = Rpc.make(TEAM_WS_METHODS.teamCreateInvite, {
  payload: TeamCreateInviteInput,
  success: TeamInviteCreatedResult,
  error: TeamRpcError,
});

const WsTeamRevokeInviteRpc = Rpc.make(TEAM_WS_METHODS.teamRevokeInvite, {
  payload: TeamRevokeInviteInput,
  success: TeamRevokeInviteResult,
  error: TeamRpcError,
});

const WsTeamCreateViewRpc = Rpc.make(TEAM_WS_METHODS.teamCreateView, {
  payload: TeamCreateViewInput,
  success: TeamView,
  error: TeamRpcError,
});

const WsTeamUpdateViewRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateView, {
  payload: TeamUpdateViewInput,
  success: TeamView,
  error: TeamRpcError,
});

const WsTeamDeleteViewRpc = Rpc.make(TEAM_WS_METHODS.teamDeleteView, {
  payload: TeamDeleteViewInput,
  success: TeamDeleteViewResult,
  error: TeamRpcError,
});

const WsTeamSetThreadViewRpc = Rpc.make(TEAM_WS_METHODS.teamSetThreadView, {
  payload: TeamSetThreadViewInput,
  success: TeamThreadAttribution,
  error: TeamRpcError,
});

const WsTeamSetThreadLockedRpc = Rpc.make(TEAM_WS_METHODS.teamSetThreadLocked, {
  payload: TeamSetThreadLockedInput,
  success: TeamThreadAttribution,
  error: TeamRpcError,
});

const WsTeamListThreadAttributionsRpc = Rpc.make(TEAM_WS_METHODS.teamListThreadAttributions, {
  payload: Schema.Struct({}),
  success: TeamListThreadAttributionsResult,
  error: TeamRpcError,
});

const WsTeamPinThreadRpc = Rpc.make(TEAM_WS_METHODS.teamPinThread, {
  payload: TeamThreadPinInput,
  success: Schema.NullOr(TeamThreadPinState),
  error: TeamRpcError,
});
const WsTeamUnpinThreadRpc = Rpc.make(TEAM_WS_METHODS.teamUnpinThread, {
  payload: TeamThreadPinInput,
  success: Schema.NullOr(TeamThreadPinState),
  error: TeamRpcError,
});
const WsTeamReorderPinnedThreadRpc = Rpc.make(TEAM_WS_METHODS.teamReorderPinnedThread, {
  payload: TeamThreadPinReorderInput,
  success: Schema.NullOr(TeamThreadPinState),
  error: TeamRpcError,
});
const WsTeamSnoozeThreadRpc = Rpc.make(TEAM_WS_METHODS.teamSnoozeThread, {
  payload: TeamThreadSnoozeInput,
  success: TeamThreadSnoozeResult,
  error: TeamRpcError,
});
const WsTeamUnsnoozeThreadRpc = Rpc.make(TEAM_WS_METHODS.teamUnsnoozeThread, {
  payload: TeamThreadUnsnoozeInput,
  success: TeamThreadSnoozeResult,
  error: TeamRpcError,
});

const WsTeamFollowThreadRpc = Rpc.make(TEAM_WS_METHODS.teamFollowThread, {
  payload: TeamThreadFollowInput,
  success: TeamThreadFollowResult,
  error: TeamRpcError,
});

const WsTeamUnfollowThreadRpc = Rpc.make(TEAM_WS_METHODS.teamUnfollowThread, {
  payload: TeamThreadFollowInput,
  success: TeamThreadFollowResult,
  error: TeamRpcError,
});

const WsTeamListFollowedThreadsRpc = Rpc.make(TEAM_WS_METHODS.teamListFollowedThreads, {
  payload: Schema.Struct({}),
  success: TeamListFollowedThreadsResult,
  error: TeamRpcError,
});

const WsTeamAssignProjectRpc = Rpc.make(TEAM_WS_METHODS.teamAssignProject, {
  payload: TeamAssignProjectInput,
  success: TeamProjectAssignment,
  error: TeamRpcError,
});

const WsTeamUnassignProjectRpc = Rpc.make(TEAM_WS_METHODS.teamUnassignProject, {
  payload: TeamUnassignProjectInput,
  success: TeamUnassignProjectResult,
  error: TeamRpcError,
});

const WsTeamAttachEnvironmentRpc = Rpc.make(TEAM_WS_METHODS.teamAttachEnvironment, {
  payload: TeamAttachEnvironmentInput,
  success: TeamEnvironment,
  error: TeamRpcError,
});

const WsTeamUpdateEnvironmentRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateEnvironment, {
  payload: TeamUpdateEnvironmentInput,
  success: TeamEnvironment,
  error: TeamRpcError,
});

const WsTeamDetachEnvironmentRpc = Rpc.make(TEAM_WS_METHODS.teamDetachEnvironment, {
  payload: TeamDetachEnvironmentInput,
  success: TeamDetachEnvironmentResult,
  error: TeamRpcError,
});

const WsTeamSyncLocalThreadRpc = Rpc.make(TEAM_WS_METHODS.teamSyncLocalThread, {
  payload: TeamSyncLocalThreadInput,
  success: TeamSyncLocalThreadResult,
  error: TeamRpcError,
});

const WsTeamCreateThreadNoteRpc = Rpc.make(TEAM_WS_METHODS.teamCreateThreadNote, {
  payload: TeamCreateThreadNoteInput,
  success: TeamThreadNote,
  error: TeamRpcError,
});

const WsTeamDeleteThreadNoteRpc = Rpc.make(TEAM_WS_METHODS.teamDeleteThreadNote, {
  payload: TeamDeleteThreadNoteInput,
  success: TeamDeleteThreadNoteResult,
  error: TeamRpcError,
});

const WsTeamResolveThreadNoteRpc = Rpc.make(TEAM_WS_METHODS.teamResolveThreadNote, {
  payload: TeamResolveThreadNoteInput,
  success: TeamThreadNote,
  error: TeamRpcError,
});

const WsTeamEditThreadNoteRpc = Rpc.make(TEAM_WS_METHODS.teamEditThreadNote, {
  payload: TeamEditThreadNoteInput,
  success: TeamThreadNote,
  error: TeamRpcError,
});

const WsTeamReserveAcceptedNotesRpc = Rpc.make(TEAM_WS_METHODS.teamReserveAcceptedNotes, {
  payload: TeamReserveAcceptedNotesInput,
  success: TeamReserveAcceptedNotesResult,
  error: TeamRpcError,
});

const WsTeamReleaseAcceptedNotesRpc = Rpc.make(TEAM_WS_METHODS.teamReleaseAcceptedNotes, {
  payload: TeamReleaseAcceptedNotesInput,
  success: TeamReleaseAcceptedNotesResult,
  error: TeamRpcError,
});

const WsTeamConsumeAcceptedNotesRpc = Rpc.make(TEAM_WS_METHODS.teamConsumeAcceptedNotes, {
  payload: TeamConsumeAcceptedNotesInput,
  success: TeamConsumeAcceptedNotesResult,
  error: TeamRpcError,
});

const WsTeamListThreadNotesRpc = Rpc.make(TEAM_WS_METHODS.teamListThreadNotes, {
  payload: TeamListThreadNotesInput,
  success: TeamListThreadNotesResult,
  error: TeamRpcError,
});

const WsTeamUpsertProviderRpc = Rpc.make(TEAM_WS_METHODS.teamUpsertProvider, {
  payload: TeamUpsertProviderInput,
  success: TeamProvider,
  error: TeamRpcError,
});

const WsTeamDeleteProviderRpc = Rpc.make(TEAM_WS_METHODS.teamDeleteProvider, {
  payload: TeamDeleteProviderInput,
  success: TeamDeleteProviderResult,
  error: TeamRpcError,
});

const WsTeamListProviderUsageRpc = Rpc.make(TEAM_WS_METHODS.teamListProviderUsage, {
  payload: Schema.Struct({}),
  success: TeamListProviderUsageResult,
  error: TeamRpcError,
});

const WsTeamUpsertSkillRpc = Rpc.make(TEAM_WS_METHODS.teamUpsertSkill, {
  payload: TeamUpsertSkillInput,
  success: TeamSkill,
  error: TeamRpcError,
});

const WsTeamDeleteSkillRpc = Rpc.make(TEAM_WS_METHODS.teamDeleteSkill, {
  payload: TeamDeleteSkillInput,
  success: TeamDeleteSkillResult,
  error: TeamRpcError,
});

const WsTeamUpsertPrepromptRpc = Rpc.make(TEAM_WS_METHODS.teamUpsertPreprompt, {
  payload: TeamUpsertPrepromptInput,
  success: TeamPreprompt,
  error: TeamRpcError,
});

const WsTeamDeletePrepromptRpc = Rpc.make(TEAM_WS_METHODS.teamDeletePreprompt, {
  payload: TeamDeletePrepromptInput,
  success: TeamDeletePrepromptResult,
  error: TeamRpcError,
});

const WsTeamIssueLocalSyncTokenRpc = Rpc.make(TEAM_WS_METHODS.teamIssueLocalSyncToken, {
  payload: Schema.Struct({}),
  success: TeamIssueLocalSyncTokenResult,
  error: TeamRpcError,
});

const WsTeamSyncLocalBindingRpc = Rpc.make(TEAM_WS_METHODS.teamSyncLocalBinding, {
  payload: TeamSyncLocalBindingInput,
  success: TeamSyncLocalBindingResult,
  error: TeamRpcError,
});

const WsTeamRemoveLocalBindingRpc = Rpc.make(TEAM_WS_METHODS.teamRemoveLocalBinding, {
  payload: TeamRemoveLocalBindingInput,
  success: TeamRemoveLocalBindingResult,
  error: TeamRpcError,
});

const WsTeamNotifyLocalAssetsUpdatedRpc = Rpc.make(TEAM_WS_METHODS.teamNotifyLocalAssetsUpdated, {
  payload: TeamNotifyLocalAssetsUpdatedInput,
  success: TeamNotifyLocalAssetsUpdatedResult,
  error: TeamRpcError,
});

const WsTeamUpdateMyMobileVisibilityRpc = Rpc.make(TEAM_WS_METHODS.teamUpdateMyMobileVisibility, {
  payload: TeamUpdateMyMobileVisibilityInput,
  success: TeamMember,
  error: TeamRpcError,
});

const WsTeamCreateMobilePairingLinkRpc = Rpc.make(TEAM_WS_METHODS.teamCreateMobilePairingLink, {
  payload: TeamCreateMobilePairingLinkInput,
  success: TeamCreateMobilePairingLinkResult,
  error: TeamRpcError,
});

const WsTeamListMyMobilePairingLinksRpc = Rpc.make(TEAM_WS_METHODS.teamListMyMobilePairingLinks, {
  payload: Schema.Struct({}),
  success: TeamListMyMobilePairingLinksResult,
  error: TeamRpcError,
});

const WsTeamRevokeMyMobilePairingLinkRpc = Rpc.make(TEAM_WS_METHODS.teamRevokeMyMobilePairingLink, {
  payload: TeamRevokeMobilePairingLinkInput,
  success: TeamRevokeMobilePairingLinkResult,
  error: TeamRpcError,
});

const WsTeamConnectMyGitHubRpc = Rpc.make(TEAM_WS_METHODS.teamConnectMyGitHub, {
  payload: TeamConnectMyGitHubInput,
  success: TeamGitHubIdentity,
  error: TeamRpcError,
});

const WsTeamDisconnectMyGitHubRpc = Rpc.make(TEAM_WS_METHODS.teamDisconnectMyGitHub, {
  payload: Schema.Struct({}),
  success: TeamDisconnectMyGitHubResult,
  error: TeamRpcError,
});

const WsTeamSetAutomationGitHubRpc = Rpc.make(TEAM_WS_METHODS.teamSetAutomationGitHub, {
  payload: TeamSetAutomationGitHubInput,
  success: TeamAutomationGitHubIdentity,
  error: TeamRpcError,
});

const WsTeamClearAutomationGitHubRpc = Rpc.make(TEAM_WS_METHODS.teamClearAutomationGitHub, {
  payload: Schema.Struct({}),
  success: TeamClearAutomationGitHubResult,
  error: TeamRpcError,
});

const WsTeamSetGitHubAppConfigRpc = Rpc.make(TEAM_WS_METHODS.teamSetGitHubAppConfig, {
  payload: TeamSetGitHubAppConfigInput,
  success: TeamGitHubAppConfig,
  error: TeamRpcError,
});

const WsTeamClearGitHubAppConfigRpc = Rpc.make(TEAM_WS_METHODS.teamClearGitHubAppConfig, {
  payload: Schema.Struct({}),
  success: TeamClearGitHubAppConfigResult,
  error: TeamRpcError,
});

const WsTeamStartGitHubOAuthRpc = Rpc.make(TEAM_WS_METHODS.teamStartGitHubOAuth, {
  payload: TeamStartGitHubOAuthInput,
  success: TeamStartGitHubOAuthResult,
  error: TeamRpcError,
});

const WsTeamCompleteGitHubOAuthRpc = Rpc.make(TEAM_WS_METHODS.teamCompleteGitHubOAuth, {
  payload: TeamCompleteGitHubOAuthInput,
  success: TeamGitHubIdentity,
  error: TeamRpcError,
});

const WsTeamStartGitHubDeviceFlowRpc = Rpc.make(TEAM_WS_METHODS.teamStartGitHubDeviceFlow, {
  payload: TeamStartGitHubDeviceFlowInput,
  success: TeamStartGitHubDeviceFlowResult,
  error: TeamRpcError,
});

const WsTeamPollGitHubDeviceFlowRpc = Rpc.make(TEAM_WS_METHODS.teamPollGitHubDeviceFlow, {
  payload: TeamPollGitHubDeviceFlowInput,
  success: TeamPollGitHubDeviceFlowResult,
  error: TeamRpcError,
});

const WsTeamCancelGitHubDeviceFlowRpc = Rpc.make(TEAM_WS_METHODS.teamCancelGitHubDeviceFlow, {
  payload: TeamCancelGitHubDeviceFlowInput,
  success: TeamCancelGitHubDeviceFlowResult,
  error: TeamRpcError,
});

const WsTeamListGitHubRepositoriesRpc = Rpc.make(TEAM_WS_METHODS.teamListGitHubRepositories, {
  payload: Schema.Struct({}),
  success: TeamListGitHubRepositoriesResult,
  error: TeamRpcError,
});

export const TeamWsRpcGroup = RpcGroup.make(
  Rpc.make(TEAM_WS_METHODS.teamReadLocalGitHubShare, {
    payload: Schema.Struct({ teamId: Schema.String }),
    success: Schema.NullOr(TeamConnectMyGitHubInput),
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSaveLocalGitHubShare, {
    payload: Schema.Struct({ teamId: Schema.String, credential: TeamConnectMyGitHubInput }),
    success: Schema.Void,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamClearLocalGitHubShare, {
    payload: Schema.Struct({ teamId: Schema.String }),
    success: Schema.Void,
    error: TeamRpcError,
  }),
  WsTeamGetStateRpc,
  WsTeamSubscribeStateRpc,
  WsTeamInitializeRpc,
  WsTeamLeaveRpc,
  WsTeamDeleteRpc,
  WsTeamUpdateIconRpc,
  WsTeamUpdateMyPseudoRpc,
  WsTeamUpdateMemberRoleRpc,
  WsTeamUpdateMemberStatusRpc,
  Rpc.make(TEAM_WS_METHODS.teamCreateMemberReconnectLink, {
    payload: TeamCreateMemberReconnectLinkInput,
    success: TeamCreateMemberReconnectLinkResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSetMemberPassword, {
    payload: TeamSetMemberPasswordInput,
    success: TeamMember,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSetPublicServerUrl, {
    payload: TeamSetPublicServerUrlInput,
    success: TeamWorkspace,
    error: TeamRpcError,
  }),
  WsTeamCreateInviteRpc,
  WsTeamRevokeInviteRpc,
  WsTeamCreateViewRpc,
  WsTeamUpdateViewRpc,
  WsTeamDeleteViewRpc,
  WsTeamSetThreadViewRpc,
  WsTeamSetThreadLockedRpc,
  WsTeamListThreadAttributionsRpc,
  WsTeamPinThreadRpc,
  WsTeamUnpinThreadRpc,
  WsTeamReorderPinnedThreadRpc,
  WsTeamSnoozeThreadRpc,
  WsTeamUnsnoozeThreadRpc,
  WsTeamFollowThreadRpc,
  WsTeamUnfollowThreadRpc,
  WsTeamListFollowedThreadsRpc,
  WsTeamAssignProjectRpc,
  WsTeamUnassignProjectRpc,
  WsTeamAttachEnvironmentRpc,
  WsTeamUpdateEnvironmentRpc,
  WsTeamDetachEnvironmentRpc,
  WsTeamSyncLocalThreadRpc,
  WsTeamCreateThreadNoteRpc,
  WsTeamDeleteThreadNoteRpc,
  WsTeamResolveThreadNoteRpc,
  WsTeamEditThreadNoteRpc,
  WsTeamReserveAcceptedNotesRpc,
  WsTeamReleaseAcceptedNotesRpc,
  WsTeamConsumeAcceptedNotesRpc,
  WsTeamListThreadNotesRpc,
  WsTeamUpsertProviderRpc,
  WsTeamDeleteProviderRpc,
  WsTeamListProviderUsageRpc,
  WsTeamUpsertSkillRpc,
  WsTeamDeleteSkillRpc,
  WsTeamUpsertPrepromptRpc,
  WsTeamDeletePrepromptRpc,
  WsTeamIssueLocalSyncTokenRpc,
  WsTeamSyncLocalBindingRpc,
  WsTeamRemoveLocalBindingRpc,
  WsTeamNotifyLocalAssetsUpdatedRpc,
  WsTeamUpdateMyMobileVisibilityRpc,
  WsTeamCreateMobilePairingLinkRpc,
  WsTeamListMyMobilePairingLinksRpc,
  WsTeamRevokeMyMobilePairingLinkRpc,
  WsTeamConnectMyGitHubRpc,
  WsTeamDisconnectMyGitHubRpc,
  WsTeamSetAutomationGitHubRpc,
  WsTeamClearAutomationGitHubRpc,
  WsTeamSetGitHubAppConfigRpc,
  WsTeamClearGitHubAppConfigRpc,
  WsTeamStartGitHubOAuthRpc,
  WsTeamCompleteGitHubOAuthRpc,
  WsTeamStartGitHubDeviceFlowRpc,
  WsTeamPollGitHubDeviceFlowRpc,
  WsTeamCancelGitHubDeviceFlowRpc,
  WsTeamListGitHubRepositoriesRpc,
  Rpc.make(TEAM_WS_METHODS.teamSetAllowMemberCodexLogin, {
    payload: TeamSetAllowMemberCodexLoginInput,
    success: TeamWorkspace,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamStartMyCodexLogin, {
    payload: TeamStartMyCodexLoginInput,
    success: TeamMemberCodexLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamGetMyCodexLoginStatus, {
    payload: Schema.Struct({}),
    success: TeamMemberCodexLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamCancelMyCodexLogin, {
    payload: Schema.Struct({}),
    success: TeamCancelMyCodexLoginResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamDisconnectMyCodex, {
    payload: Schema.Struct({}),
    success: TeamDisconnectMyCodexResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamStartAutomationCodexLogin, {
    payload: TeamStartMyCodexLoginInput,
    success: TeamMemberCodexLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamGetAutomationCodexLoginStatus, {
    payload: Schema.Struct({}),
    success: TeamMemberCodexLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamCancelAutomationCodexLogin, {
    payload: Schema.Struct({}),
    success: TeamCancelMyCodexLoginResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamDisconnectAutomationCodex, {
    payload: Schema.Struct({}),
    success: TeamDisconnectMyCodexResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamGetLocalCodexStatus, {
    payload: TeamLocalCodexTeamInput,
    success: TeamMemberCodexLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamStartLocalCodexLogin, {
    payload: TeamStartLocalCodexLoginInput,
    success: TeamMemberCodexLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamCancelLocalCodexLogin, {
    payload: TeamLocalCodexTeamInput,
    success: TeamCancelMyCodexLoginResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamDisconnectLocalCodex, {
    payload: TeamLocalCodexTeamInput,
    success: TeamDisconnectMyCodexResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSetAntigravitySeatConfig, {
    payload: TeamSetAntigravitySeatConfigInput,
    success: TeamWorkspace,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamStartMyAntigravityLogin, {
    payload: Schema.Struct({}),
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSubmitMyAntigravityLogin, {
    payload: TeamSubmitAntigravityLoginInput,
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamGetMyAntigravityLoginStatus, {
    payload: Schema.Struct({}),
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamCancelMyAntigravityLogin, {
    payload: Schema.Struct({}),
    success: TeamCancelAntigravityLoginResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamDisconnectMyAntigravity, {
    payload: Schema.Struct({}),
    success: TeamDisconnectAntigravityResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamStartSharedAntigravityLogin, {
    payload: Schema.Struct({}),
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSubmitSharedAntigravityLogin, {
    payload: TeamSubmitAntigravityLoginInput,
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamGetSharedAntigravityLoginStatus, {
    payload: Schema.Struct({}),
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamCancelSharedAntigravityLogin, {
    payload: Schema.Struct({}),
    success: TeamCancelAntigravityLoginResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamDisconnectSharedAntigravity, {
    payload: Schema.Struct({}),
    success: TeamDisconnectAntigravityResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamGetLocalAntigravityStatus, {
    payload: TeamLocalAntigravityTeamInput,
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamStartLocalAntigravityLogin, {
    payload: TeamLocalAntigravityTeamInput,
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSubmitLocalAntigravityLogin, {
    payload: TeamSubmitLocalAntigravityLoginInput,
    success: TeamAntigravityLoginStatusResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamCancelLocalAntigravityLogin, {
    payload: TeamLocalAntigravityTeamInput,
    success: TeamCancelAntigravityLoginResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamDisconnectLocalAntigravity, {
    payload: TeamLocalAntigravityTeamInput,
    success: TeamDisconnectAntigravityResult,
    error: TeamRpcError,
  }),
  Rpc.make(TEAM_WS_METHODS.teamSetQueuedRunEditLock, {
    payload: TeamSetQueuedRunEditLockInput,
    success: TeamSetQueuedRunEditLockResult,
    error: TeamRpcError,
  }),
);
