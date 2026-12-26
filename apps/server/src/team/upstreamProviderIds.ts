// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous, deterministic aliases must match across HTTP snapshots and WebSocket sessions.
import * as NodeCrypto from "node:crypto";
import { isTeamProviderInstanceId } from "@t3tools/contracts/team";
import * as Effect from "effect/Effect";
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
  "ids",
]);
const providerMaps = new Set(["providerInstances", "providerModelPreferences", "textGenerators"]);

// Upstream requires a slug of at most 64 characters. Keep the team in the digest so two
// teams' instances of the same provider never collapse onto one another or a local account.
const alias = (id: string) => `t3team_${NodeCrypto.hash("sha256", id, "base64url")}`;

function mapIds<T>(value: T, convert: (id: string) => string): T {
  function visit(item: unknown, key: string, depth: number): unknown {
    if (typeof item === "string") return providerFields.has(key) ? convert(item) : item;
    if (item === null || typeof item !== "object" || depth > 64) return item;
    if (Array.isArray(item)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < item.length; i++) {
        const next = visit(item[i], key, depth + 1);
        if (next !== item[i]) (copy ??= item.slice())[i] = next;
      }
      return copy ?? item;
    }
    const proto = Object.getPrototypeOf(item);
    if (proto !== Object.prototype && proto !== null) return item;
    const record = item as Record<string, unknown>;
    let copy: Record<string, unknown> | undefined;
    for (const field of Object.keys(record)) {
      if (record.type === "dynamic_tool" && (field === "input" || field === "output")) continue;
      const nextKey = providerMaps.has(key) ? convert(field) : field;
      const next = visit(record[field], field, depth + 1);
      if (next === record[field] && nextKey === field) continue;
      copy ??= { ...record };
      if (nextKey !== field) delete copy[field];
      copy[nextKey] = next;
    }
    return copy ?? item;
  }
  return visit(value, "", 0) as T;
}

export function upstreamProviderIds<T>(value: T): T {
  const aliases = new Map<string, string>();
  return mapIds(value, (id) => {
    if (!id.startsWith("team:")) return id;
    const known = aliases.get(id);
    if (known) return known;
    if (!isTeamProviderInstanceId(id)) return id;
    const slug = alias(id);
    aliases.set(id, slug);
    return slug;
  });
}

type Instances = ReadonlyArray<{ readonly instanceId: string }>;

export function restoreProviderIds<T>(value: T, instances: Instances): T {
  let originals: Map<string, string> | undefined;
  return mapIds(value, (id) => {
    if (!id.startsWith("t3team_")) return id;
    if (!originals) {
      originals = new Map();
      for (const { instanceId } of instances) {
        if (isTeamProviderInstanceId(instanceId)) originals.set(alias(instanceId), instanceId);
      }
    }
    return originals.get(id) ?? id;
  });
}

export function withUpstreamProviderIds(
  protocol: RpcServer.Protocol["Service"],
  listInstances: Effect.Effect<Instances>,
): RpcServer.Protocol["Service"] {
  return {
    ...protocol,
    run: (write) =>
      protocol.run((clientId, message) => {
        if (message._tag !== "Request") return write(clientId, message);
        // Provider membership can change during a long-lived mobile connection.
        return Effect.flatMap(listInstances, (instances) =>
          write(clientId, { ...message, payload: restoreProviderIds(message.payload, instances) }),
        );
      }),
    send: (clientId, response, transferables) =>
      protocol.send(clientId, upstreamProviderIds(response), transferables),
  };
}
