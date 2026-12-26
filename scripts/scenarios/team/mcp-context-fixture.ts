import { MCP_PEER_LINK_SOFTWARE_ID } from "@t3tools/contracts/auth";
import { expect } from "e2e";
import type { TeamMemberHandle } from "./topology.ts";

export async function createMemberContextClient(input: {
  readonly request: TeamMemberHandle["page"]["request"];
  readonly origin: string;
  readonly memberToken: string;
}) {
  const { request, origin, memberToken } = input;
  const registration = await request.post(`${origin}/oauth/mcp/register`, {
    data: {
      client_name: "Local member context",
      redirect_uris: ["http://localhost/callback"],
      software_id: MCP_PEER_LINK_SOFTWARE_ID,
    },
  });
  expect(registration.status()).toBe(201);
  const { client_id: clientId } = (await registration.json()) as { client_id: string };
  const authorization = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://localhost/callback",
    code_challenge: "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c",
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
    state: "context-fixture",
  };
  const headers = { authorization: `Bearer ${memberToken}` };
  const details = await request.post(`${origin}/oauth/mcp/approval`, {
    headers,
    data: authorization,
  });
  expect(details.status()).toBe(200);
  const { csrfToken, oneClickAccess } = (await details.json()) as {
    csrfToken: string;
    oneClickAccess: string[];
  };
  expect(oneClickAccess).toEqual(["read-only"]);
  const forbidden = await request.post(`${origin}/oauth/mcp/decision`, {
    headers,
    data: {
      authorization,
      decision: { _tag: "browser-session", access: "full-access", csrfToken },
    },
  });
  expect(forbidden.status()).toBe(400);
  const approved = await request.post(`${origin}/oauth/mcp/decision`, {
    headers,
    data: {
      authorization,
      decision: { _tag: "browser-session", access: "read-only", csrfToken },
    },
  });
  expect(approved.status()).toBe(200);
  const { redirectTo } = (await approved.json()) as { redirectTo: string };
  const tokenReply = await request.post(`${origin}/oauth/mcp/token`, {
    form: {
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: authorization.redirect_uri,
      code: new URL(redirectTo).searchParams.get("code")!,
      code_verifier: "a".repeat(43) + "-verifier-for-tests",
      resource: authorization.resource,
    },
  });
  expect(tokenReply.status()).toBe(200);
  const { access_token: token } = (await tokenReply.json()) as { access_token: string };
  const mcpHeaders = {
    authorization: `Bearer ${token}`,
    accept: "application/json, text/event-stream",
  };
  const init = await request.post(`${origin}/mcp`, {
    headers: mcpHeaders,
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "local-member", version: "1" },
      },
    },
  });
  expect(init.status()).toBe(200);
  const sessionId = init.headers()["mcp-session-id"];
  let id = 1;
  return async (name: string, args: Record<string, unknown>) => {
    const reply = await request.post(`${origin}/mcp`, {
      headers: {
        ...mcpHeaders,
        "mcp-protocol-version": "2025-06-18",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      data: { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } },
    });
    expect(reply.status()).toBe(200);
    const text = await reply.text();
    const line = text
      .split("\n")
      .map((row) => row.trim())
      .find((row) => row.startsWith("data:") || row.startsWith("{"));
    const payload = JSON.parse(line?.startsWith("data:") ? line.slice(5) : (line ?? "{}")) as {
      result?: { isError?: boolean; content?: ReadonlyArray<{ text?: string }> };
      error?: object;
    };
    return {
      isError: payload.result?.isError === true || payload.error !== undefined,
      text: (payload.result?.content ?? []).map((item) => item.text ?? "").join("\n"),
    };
  };
}
