// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous, deterministic aliases must match across HTTP snapshots and WebSocket sessions.
import * as NodeCrypto from "node:crypto";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  ServerConfig,
  ServerConfigStreamEvent,
  ServerProvider,
} from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { isTeamProviderInstanceId } from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as RpcServer from "effect/rpc/RpcServer";

const providerFields = new Set([
  "providerInstanceId",
  "instanceId",
  "sourceInstanceId",
  "targetProviderInstanceId",
  "sourceProviderInstanceId",
  "toProviderInstanceId",
  "createdByProviderInstanceId",
  "inheritedProviderInstanceId",
  "provider",
  "providers",
  "providerInstanceHistory",
  "fromProviderInstanceIds",
  "virtualInstanceIds",
]);
const providerMaps = new Set(["providerInstances", "providerModelPreferences", "textGenerators"]);

// Upstream requires a slug of at most 64 characters. Keep the team in the digest so two
// teams' instances of the same provider never collapse onto one another or a local account.
const alias = (id: string) => `t3team_${NodeCrypto.hash("sha256", id, "base64url")}`;

function mapIds<T>(value: T, convert: (id: string) => string, method?: string): T {
  function visit(
    item: unknown,
    key: string,
    depth: number,
    ref?: (index: number) => number,
  ): unknown {
    if (typeof item === "number" && ref && providerFields.has(key)) return ref(item);
    if (typeof item === "string") return providerFields.has(key) ? convert(item) : item;
    if (item === null || typeof item !== "object" || depth > 64) return item;
    if (Array.isArray(item)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < item.length; i++) {
        const next = visit(item[i], key, depth + 1, ref);
        if (next !== item[i]) (copy ??= item.slice())[i] = next;
      }
      return copy ?? item;
    }
    const proto = Object.getPrototypeOf(item);
    if (proto !== Object.prototype && proto !== null) return item;
    const record = item as Record<string, unknown>;
    let copy: Record<string, unknown> | undefined;
    // Compact snapshots intern provider IDs alongside model names, paths and other IDs.
    // Give translated references their own slot even if they share the original string.
    const ids = record.ids;
    let translated: unknown[] | undefined;
    if (Array.isArray(ids)) {
      const indexes = new Map<number, number>();
      ref = (index) => {
        const original = ids[index];
        if (typeof original !== "string") return index;
        const known = indexes.get(index);
        if (known !== undefined) return known;
        const next = convert(original);
        if (next === original) return index;
        const position = (translated ??= ids.slice()).push(next) - 1;
        indexes.set(index, position);
        return position;
      };
    }
    for (const field of Object.keys(record)) {
      if (record.type === "dynamic_tool" && (field === "input" || field === "output")) continue;
      const nextKey = providerMaps.has(key) ? convert(field) : field;
      const isGeneratorId =
        depth === 0 && field === "id" && method === WS_METHODS.serverListTextGeneratorModels;
      const next = visit(record[field], isGeneratorId ? "instanceId" : field, depth + 1, ref);
      if (next === record[field] && nextKey === field) continue;
      copy ??= { ...record };
      if (nextKey !== field) delete copy[field];
      copy[nextKey] = next;
    }
    if (translated && copy) copy.ids = translated;
    return copy ?? item;
  }
  return visit(value, "", 0) as T;
}

export function upstreamProviderIds<T>(value: T, sent?: Map<string, string>): T {
  const aliases = new Map<string, string>();
  return mapIds(value, (id) => {
    if (!id.startsWith("team:")) return id;
    const known = aliases.get(id);
    if (known) return known;
    if (!isTeamProviderInstanceId(id)) return id;
    const slug = alias(id);
    aliases.set(id, slug);
    // A settings edit can arrive after this connection saw a provider leave the registry.
    if (sent) {
      sent.delete(slug);
      sent.set(slug, id);
      if (sent.size > 256) sent.delete(sent.keys().next().value!);
    }
    return slug;
  });
}

type Instances = ReadonlyArray<{ readonly instanceId: string }>;

export function restoreProviderIds<T>(
  value: T,
  instances: Instances,
  sent?: ReadonlyMap<string, string>,
  method?: string,
): T {
  let originals: Map<string, string> | undefined;
  return mapIds(
    value,
    (id) => {
      if (!id.startsWith("t3team_")) return id;
      const known = sent?.get(id);
      if (known) return known;
      if (!originals) {
        originals = new Map();
        for (const { instanceId } of instances) {
          if (isTeamProviderInstanceId(instanceId)) originals.set(alias(instanceId), instanceId);
        }
      }
      return originals.get(id) ?? id;
    },
    method,
  );
}

export function withUpstreamProviderIds(
  protocol: RpcServer.Protocol["Service"],
  listInstances: Effect.Effect<Instances>,
  sent: Map<string, string>,
): RpcServer.Protocol["Service"] {
  return {
    ...protocol,
    run: (write) =>
      protocol.run((clientId, message) => {
        if (message._tag !== "Request") return write(clientId, message);
        // Provider membership can change during a long-lived mobile connection.
        return Effect.flatMap(listInstances, (instances) =>
          write(clientId, {
            ...message,
            payload: restoreProviderIds(message.payload, instances, sent, message.tag),
          }),
        );
      }),
    send: (clientId, response, transferables) =>
      protocol.send(clientId, upstreamProviderIds(response, sent), transferables),
  };
}

// Upstream pickers disable custom instances missing from settings. Only advertise the
// driver and enablement of a virtual instance, never its credentials or launch config.
export function upstreamProviderSettings(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
): ServerSettings {
  const virtual = providers.filter(({ instanceId }) => isTeamProviderInstanceId(instanceId));
  const existing = Object.keys(settings.providerInstances).filter(isTeamProviderInstanceId);
  if (
    existing.length === virtual.length &&
    virtual.every(({ instanceId, driver, enabled }) => {
      const current = settings.providerInstances[instanceId];
      return (
        current?.driver === driver &&
        current.enabled === enabled &&
        Object.keys(current).length === 2
      );
    })
  )
    return settings;
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).filter(([id]) => !isTeamProviderInstanceId(id)),
  );
  for (const { instanceId, driver, enabled } of virtual) {
    providerInstances[instanceId] = { driver, enabled };
  }
  return { ...settings, providerInstances };
}

// The registry may change without a corresponding settings write.
export const withUpstreamProviderSettings = (initial: ServerSettings) =>
  Stream.mapAccum(
    () => initial,
    (
      settings,
      event: ServerConfigStreamEvent,
    ): readonly [ServerSettings, ReadonlyArray<ServerConfigStreamEvent>] => {
      if (event.type === "settingsUpdated") return [event.payload.settings, [event]];
      if (event.type !== "providerStatuses") return [settings, [event]];
      const next = upstreamProviderSettings(settings, event.payload.providers);
      if (next === settings) return [settings, [event]];
      return [next, [{ version: 1, type: "settingsUpdated", payload: { settings: next } }, event]];
    },
  );

// The upstream decoder drops extensions before hashing its reconnect baseline.
export function upstreamConfigForDigest(
  config: ServerConfig,
  sent: Map<string, string>,
): ServerConfig {
  const { teamPastedSecretPolicy: _policy, ...rest } = config;
  const { team: _authTeam, ...auth } = config.auth;
  const { teamConfigured: _team, capabilities, ...environment } = config.environment;
  const {
    teamRuntimeIsolation: _runtime,
    teamHubOnly: _hub,
    teamBwrapSandbox: _sandbox,
    linkSubjectScopedClientPairing: _pairing,
    ...shared
  } = capabilities;
  return upstreamProviderIds(
    {
      ...rest,
      auth,
      keybindings: config.keybindings.filter(
        (binding) => binding.command !== "team.toggleColleagues",
      ),
      environment: { ...environment, capabilities: shared },
      providers: config.providers.map(({ checking: _checking, ...provider }) => provider),
      settings: {
        ...config.settings,
        codexMcpToolApprovals: config.settings.codexMcpToolApprovals.map(
          ({ teamMemberId: _member, ...approval }) => approval,
        ),
      },
    },
    sent,
  );
}
