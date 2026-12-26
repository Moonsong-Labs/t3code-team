import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";

export const personalTeamMemberScopes: ReadonlySet<AuthEnvironmentScope> = new Set([
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
]);

// Every other RPC is a host capability; new host features fail closed for colleagues.
const collaborationRpcs: ReadonlySet<string> = new Set([
  WS_METHODS.serverProbe,
  WS_METHODS.serverGetConfig,
  WS_METHODS.subscribeServerConfig,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.searchThreads,
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
  ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
  ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
]);

export const isPersonalTeamCollaborationRpc = (method: string): boolean =>
  method.startsWith("team.") || collaborationRpcs.has(method);

// HTTP routes outside this collaboration surface are private host capabilities.
export const isPersonalTeamCollaborationHttp = (method: string, pathname: string): boolean => {
  if (pathname.startsWith("/api/team/")) return true;
  if (method === "POST" && /^\/api\/auth\/websocket-ticket(?:\/[^/]+)?$/.test(pathname))
    return true;
  if (method !== "GET") return false;
  return (
    pathname === "/api/auth/session" ||
    pathname === "/api/projects" ||
    pathname === "/api/orchestration/shell" ||
    /^\/api\/orchestration\/threads\/[^/]+(?:\/(?:bounded|history|transcript))?$/.test(pathname)
  );
};
