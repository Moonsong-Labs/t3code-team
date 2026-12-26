import { sanitizeWorkspaceImage, type WorkspaceIcon } from "@t3tools/contracts/team";
import { ProjectIconGlyph } from "../ProjectFavicon";
import { ProjectMonogram } from "../ProjectMonogram";

function initials(name: string) {
  const parts = name.trim().split(/\s+/);
  return (
    parts.length === 1
      ? Array.from(parts[0] ?? "")
          .slice(0, 2)
          .join("")
      : parts
          .slice(0, 2)
          .map((part) => Array.from(part)[0])
          .join("")
  ).toUpperCase();
}

export function WorkspaceAvatar({
  name,
  icon,
}: {
  readonly name: string;
  readonly icon?: WorkspaceIcon | null | undefined;
}) {
  const imageDataUrl = icon?.kind === "image" ? icon.dataUrl : null;
  const image = imageDataUrl === null ? null : sanitizeWorkspaceImage(imageDataUrl);
  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-xs font-semibold"
    >
      {image ? (
        <img alt="" src={image} className="size-full object-cover" />
      ) : icon?.kind === "lucide" ? (
        <ProjectIconGlyph icon={icon} className="size-4" />
      ) : icon?.kind === "emoji" ? (
        <span className="text-base">{icon.emoji}</span>
      ) : icon?.kind === "monogram" ? (
        <ProjectMonogram text={icon.text} color={icon.color} className="size-full" />
      ) : (
        initials(name)
      )}
    </span>
  );
}
