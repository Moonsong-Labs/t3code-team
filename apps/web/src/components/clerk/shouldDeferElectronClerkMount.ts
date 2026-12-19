export function shouldDeferElectronClerkMount(input: {
  readonly isElectron: boolean;
  readonly hasPersistedClerkTokens?: (() => boolean) | undefined;
}): boolean {
  return (
    input.isElectron &&
    typeof input.hasPersistedClerkTokens === "function" &&
    !input.hasPersistedClerkTokens()
  );
}
