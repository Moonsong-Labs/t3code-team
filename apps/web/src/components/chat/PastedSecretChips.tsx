import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { teamEnvironment, useTeamEnvironmentState } from "../../state/team";
import { sharedKeySettings } from "./teamPastedSecrets";
import {
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export type PastedKey = {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly text: string;
  /** Saved by reading this through a secret provider; `value` then holds the reference text. */
  readonly reference?: SecretReference;
};

interface PastedSecretChipsProps {
  readonly teamEnvironmentId: EnvironmentId | null;
  readonly items: readonly PastedKey[];
  readonly savedNames: readonly string[];
  readonly busy: boolean;
  readonly onRemove: (id: number) => void;
  readonly onPlain: ((id: number) => void) | undefined;
  readonly onRename: (id: number, name: string) => void;
  readonly onReplace: (id: number) => void;
}

export function PastedSecretChips(props: PastedSecretChipsProps) {
  const seen = new Set(props.savedNames);
  return (
    <div className="flex flex-wrap gap-1.5">
      {props.items.map((item) => {
        const duplicate = seen.has(item.name);
        seen.add(item.name);
        const Icon = duplicate ? TriangleAlertIcon : KeyRoundIcon;
        return (
          <Popover key={item.id}>
            <PopoverTrigger
              disabled={props.busy}
              render={
                <Button
                  type="button"
                  size="xs"
                  variant={duplicate ? "warning-outline" : "outline"}
                />
              }
            >
              <Icon aria-hidden className="text-warning-foreground" />
              <span dir="auto" className="max-w-[min(55vw,14rem)] truncate">
                {item.name}
              </span>
              <ChevronDownIcon aria-hidden />
            </PopoverTrigger>
            <PopoverPopup
              side="top"
              align="start"
              width="md"
              padding="compact"
              aria-label={item.name}
            >
              <KeyDetails {...props} item={item} duplicate={duplicate} />
            </PopoverPopup>
          </Popover>
        );
      })}
    </div>
  );
}

function KeyDetails(props: PastedSecretChipsProps & { item: PastedKey; duplicate: boolean }) {
  const { item, duplicate, busy } = props;
  const gt = useGT();
  const messages = useMessages();
  const [revealed, setRevealed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState(item.name);
  const trimmedName = name.trim();
  const canRename =
    trimmedName !== item.name &&
    pastedSecretNameProblem(trimmedName, [
      ...props.savedNames,
      ...props.items.map((key) => key.name),
    ]) === null;
  if (confirming && props.onPlain)
    return (
      <div className="space-y-2 text-xs">
        <p>
          <T>The full key will appear in your draft and chat history if you send it.</T>
        </p>
        <div className="flex flex-wrap justify-end gap-1">
          <Button type="button" variant="ghost" size="xs" onClick={() => setConfirming(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            disabled={busy}
            variant="destructive"
            size="xs"
            onClick={() => props.onPlain?.(item.id)}
          >
            <T>Paste as is</T>
          </Button>
        </div>
      </div>
    );
  return (
    <div className="space-y-2 text-xs">
      <div className="flex items-center gap-1">
        <Input
          size="compact"
          font="mono"
          aria-label={gt`Key name`}
          autoComplete="off"
          spellCheck={false}
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (canRename) props.onRename(item.id, trimmedName);
            }
          }}
        />
        {trimmedName !== item.name ? (
          <Button
            type="button"
            size="xs"
            disabled={!canRename || busy}
            onClick={() => props.onRename(item.id, trimmedName)}
          >
            <T>Rename</T>
          </Button>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2">
        <code className="break-all">
          {revealed ? item.value : `•••• •••• ${item.value.slice(-4)}`}
        </code>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Show ${{ label: item.name }}`}
          aria-pressed={revealed}
          onClick={() => setRevealed(!revealed)}
        >
          {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
        </Button>
      </div>
      {duplicate ? (
        <div className="flex flex-wrap items-center justify-between gap-1 text-warning-foreground">
          <T>Duplicate key name</T>
          <Button
            type="button"
            size="xs"
            variant="warning-outline"
            disabled={busy}
            onClick={() => props.onReplace(item.id)}
          >
            <T>Replace existing</T>
          </Button>
        </div>
      ) : null}
      {props.teamEnvironmentId ? (
        <p className="font-medium">
          <T>Private by default</T>
        </p>
      ) : null}
      <p className="text-muted-foreground">
        {props.onPlain ? (
          secretRequestPrivacyNote({ delivery: "file" }, messages)
        ) : (
          <T>
            Kept out of chat. The agent can read the private file only during the turn you send it
            with.
          </T>
        )}
      </p>
      {props.teamEnvironmentId ? (
        <SharedKeySettings
          environmentId={props.teamEnvironmentId}
          busy={busy}
          onChoose={() => props.onRemove(item.id)}
        />
      ) : null}
      <div className="flex flex-wrap justify-between gap-1">
        <Button
          type="button"
          size="xs"
          variant="ghost-destructive"
          disabled={busy}
          onClick={() => props.onRemove(item.id)}
        >
          <T>Remove</T>
        </Button>
        {props.onPlain ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            <T>Paste as is</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function SharedKeySettings({
  environmentId,
  busy,
  onChoose,
}: {
  readonly environmentId: EnvironmentId;
  readonly busy: boolean;
  readonly onChoose: () => void;
}) {
  const navigate = useNavigate();
  const { team, currentMember } = useTeamEnvironmentState(environmentId);
  const routes = sharedKeySettings({
    environmentId,
    teamType: team?.teamType,
    member: currentMember,
    providers: useAtomValue(teamEnvironment.upsertProvider.permissionAtom(environmentId)),
    automation: useAtomValue(teamEnvironment.setAutomationGitHub.permissionAtom(environmentId)),
  });
  if (!routes.length) return null;
  return (
    <div className="space-y-2 border-t pt-2">
      <p className="font-medium">
        <T>Set up shared access</T>
      </p>
      <p className="text-muted-foreground">
        <T>
          Choosing a setting removes this key from the draft. Enter it again there. Authorized
          teammates can use the provider or automation without seeing the key.
        </T>
      </p>
      <div className="flex flex-wrap gap-1">
        {routes.map((route) => (
          <Button
            key={route.hash}
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => {
              onChoose();
              void navigate(route);
            }}
          >
            {route.hash === "teams-providers" ? <T>Team providers</T> : <T>GitHub automation</T>}
          </Button>
        ))}
      </div>
    </div>
  );
}
