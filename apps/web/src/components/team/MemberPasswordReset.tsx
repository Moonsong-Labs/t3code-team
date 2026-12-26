import { T, useGT } from "gt-react";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamMemberId } from "@t3tools/contracts/team";
import {
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { teamEnvironment } from "~/state/team";
import { useAtomCommand } from "~/state/use-atom-command";
import { m } from "~/i18n/messages";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { MemberPasswordInput } from "./MemberPasswordInput";

export function MemberPasswordReset({
  environmentId,
  memberId,
}: {
  readonly environmentId: EnvironmentId;
  readonly memberId: TeamMemberId;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const allowed = useAtomValue(teamEnvironment.setMemberPassword.permissionAtom(environmentId));
  const reset = useAtomCommand(teamEnvironment.setMemberPassword, { reportFailure: false });
  if (!open)
    return (
      <Button size="sm" variant="outline" disabled={!allowed} onClick={() => setOpen(true)}>
        <T>Reset password</T>
      </Button>
    );
  return (
    <form
      className="w-full space-y-3 rounded-lg border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        void reset({ environmentId, input: { memberId, password } }).then((result) => {
          setBusy(false);
          if (result._tag === "Success") {
            toastManager.add({
              type: "success",
              title: gt`Password reset. Active sessions revoked.`,
            });
            setOpen(false);
            setPassword("");
          } else if (!isAtomCommandInterrupted(result)) {
            toastManager.add({
              type: "error",
              title: gt`Could not reset password`,
              description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
            });
          }
        });
      }}
    >
      <p className="text-xs text-muted-foreground">
        <T>
          Resetting the password immediately signs this member out on all devices. Send the new
          password separately.
        </T>
      </p>
      <MemberPasswordInput
        id={`password-reset-${memberId}`}
        value={password}
        onChange={setPassword}
        disabled={busy}
      />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !allowed}>
          <T>Reset password</T>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setOpen(false);
            setPassword("");
          }}
        >
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}
