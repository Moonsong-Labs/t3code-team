import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { TeamScheduledTaskOwnerField } from "./TeamScheduledTaskControls";

describe("single-account scheduled tasks", () => {
  it("warns about shared accounts and fixes team ownership", async () => {
    await using screen = await render(
      <TeamScheduledTaskOwnerField
        singleAccountMode
        ownerKind="team"
        pseudo="alice"
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    await expect
      .element(screen.getByTestId("single-account-shared-accounts-warning"))
      .toBeVisible();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "This scheduled task runs on the shared team server using the team's shared model providers and team automation GitHub account, if configured. It does not use your personal accounts or personal GitHub connection. Choose your local environment to use your personal accounts.",
      );
    await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
  });
  it("keeps split-mode ownership selectable", async () => {
    await using screen = await render(
      <TeamScheduledTaskOwnerField
        ownerKind="member"
        pseudo="alice"
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("combobox")).toBeVisible();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  });
});
