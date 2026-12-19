# Secrets

Keep credentials in 1Password instead of storing raw values in T3 Code, and let agents request one-off secrets in a private card instead of chat history.

> Note: **Settings → Secrets** is in preview and may not appear in every build. In-thread secret request cards from agents work everywhere.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Enter a name and the 1Password account shorthand, sign-in address (without `https://`), or ID from `op account list`.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your 1Password provider and paste a reference like `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If 1Password is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- Removing a secret provider clears fields referencing it in T3 Code without touching 1Password.

## When an agent asks for a secret

When an agent calls `request_secret`, T3 Code displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

- Enter a value (or pick a 1Password reference if configured and permitted) and click **Save securely**, or **Decline**.
- Values stay out of conversation history. T3 tools can use a secret without exposing it to the agent. For shell commands, the agent can read a temporary file. On standalone servers it lasts about 24 hours. On Team servers it is available only during the requesting member’s turn. If that turn cannot receive a private file, secure the key in the composer for a new turn.

## When you paste API keys

On web and desktop, paste one key per line, on its own or as `NAME=value`. Recognized keys appear as chips. Other lines stay in the draft, so check them before sending. Detection covers common key formats, including OpenRouter, Anthropic, OpenAI and GitHub. It can miss unfamiliar formats and keys embedded in prose. Public variables such as `VITE_*` are skipped. Older standalone servers can paste everything as text.

- Select a chip to check the value, rename it or remove it. If two keys have the same name, rename one or choose **Replace existing** on the duplicate.
- Choose **Secure key** or **Secure all** to save each key in a private file on the server. On standalone servers, the agent can read the files for about 24 hours. Review your message before sending. It includes the names and file references. To switch machines, remove those references from the draft and secure the keys again on the new machine.
- On standalone servers, **Paste as is** puts the full key in your draft after confirmation. **Ctrl+Shift+V** (**Cmd+Shift+V** on macOS) skips detection entirely.
- If the agent is asking for a secret, pasting a single key fills an empty hidden field on that request. You still choose whether to save it.
- If a question requires a minimum number of selections, pasted keys stay in your thread draft. Review them after you answer the question.

## Private and shared keys on Team

A key you secure in the composer is private by default. Send it in the original thread or draft with a single model. The server holds the key in memory for up to 24 hours before use. If the server restarts or the key expires, remove the reference and secure the key again.

Only a turn you start in that thread can claim the key. The server deletes the file when the turn ends. The agent can read and copy its contents during the turn, so only use this option with an agent you trust. Team blocks recognized keys when private delivery is unavailable, including on attached runners. Pasting as plain text cannot override that protection.

On a professional Team, owners and admins can instead open **Settings → Teams → Providers & GitHub**. Choose a Team model provider for model calls or the GitHub automation account for automated GitHub operations. You can also select a key chip and choose a shortcut under **Set up shared access**. This removes that key from the draft. Enter it again in settings so you can check the destination before saving.

The server uses shared credentials for authorized operations. Members and agents do not receive the key. To stop sharing, clear the provider key or disconnect the automation account in the same settings.
