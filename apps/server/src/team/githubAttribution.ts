export function githubBody(body: string, model: string | undefined): string {
  const name = model
    ?.replaceAll(/[^\p{L}\p{N} ._:/+-]/gu, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!name || name === "auto" || name === "default" || !body.trim()) return body;

  const prefix = "co-authored by t3code-team with ";
  const text = body.trimEnd();
  const last = text.lastIndexOf("\n") + 1;
  const content = text.slice(last).startsWith(prefix) ? text.slice(0, last).trimEnd() : text;
  return (content ? content + "\n\n" : "") + prefix + name;
}
