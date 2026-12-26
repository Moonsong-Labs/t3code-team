import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  assertLocalEnvironmentAccess,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import {
  makeSessionGitHubAccess,
  pullRequestViewerForSession,
} from "../team/sessionGitHubAccess.ts";
import * as PullRequestService from "./PullRequestService.ts";

// Large patches benefit from HTTP compression and flow control.
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "pullRequests",
  Effect.fnUntraced(function* (handlers) {
    const pullRequests = yield* PullRequestService.PullRequestService;
    const withSessionGitHubCredential = yield* makeSessionGitHubAccess;
    return handlers.handle(
      "diff",
      Effect.fn("environment.pullRequests.diff")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        yield* assertLocalEnvironmentAccess(session.sessionId);
        const withViewer = pullRequestViewerForSession(
          session.sessionId,
          pullRequests,
          withSessionGitHubCredential,
        );
        return yield* withViewer(args.payload, pullRequests.diff(args.payload)).pipe(
          traceLocalHandlerWork,
        );
      }),
    );
  }),
);
