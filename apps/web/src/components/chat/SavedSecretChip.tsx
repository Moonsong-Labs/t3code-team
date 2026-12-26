import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import { useMessages } from "gt-react";
import { LockIcon } from "lucide-react";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { hasTeamPastedKey } from "./teamPastedSecrets";

export function SavedSecretChip({
  name,
  source,
  copyMarkdown,
}: {
  name: string;
  source: string;
  copyMarkdown?: boolean;
}) {
  const messages = useMessages();
  return (
    <ContextChip
      data-markdown-copy={copyMarkdown ? source : undefined}
      className={copyMarkdown ? "select-all" : undefined}
      title={secretRequestPrivacyNote({ delivery: "file" }, messages, hasTeamPastedKey(source))}
    >
      <LockIcon aria-hidden className="text-success" />
      <ContextChipLabel>{name}</ContextChipLabel>
    </ContextChip>
  );
}
