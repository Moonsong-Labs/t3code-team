import { RegistryContext } from "@effect/atom-react";
import { SshConnectionProfile, SshConnectionTarget } from "@t3tools/client-runtime/connection";
import { EMPTY_TEAM_ENVIRONMENT_STATE } from "@t3tools/client-runtime/team";
import {
  EnvironmentId,
  TeamId,
  TeamMemberId,
  TeamViewId,
  type TeamPseudo,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { MemberSignInLink } from "./MemberSignInLink";
import { resetShareableSshHostOverrides } from "./shareableSshHost";
import "~/index.css";

const envId = EnvironmentId.make("env-ssh-prod");
const alwaysAllowedAtom = Atom.make(true);
const mocks = vi.hoisted(() => ({
  createReconnect: vi.fn(),
  profileTarget: {
    alias: "solana-srv",
    hostname: "45.143.196.104",
    username: "t3" as string | null,
    port: 22 as number | null,
  },
}));

vi.mock("~/state/environments", () => ({
  useEnvironmentHttpBaseUrl: () => "http://127.0.0.1:41234",
  useEnvironment: () => ({
    environmentId: envId,
    label: "Shared Server",
    entry: {
      target: new SshConnectionTarget({
        environmentId: envId,
        label: "Shared Server",
        connectionId: "ssh:env-ssh-prod",
      }),
      profile: Option.some(
        new SshConnectionProfile({
          connectionId: "ssh:env-ssh-prod",
          environmentId: envId,
          label: "Shared Server",
          target: mocks.profileTarget,
          teamMember: true,
        }),
      ),
      enabled: true,
    },
  }),
}));

vi.mock("~/state/team", () => ({
  teamEnvironment: {
    createMemberReconnectLink: {
      permissionAtom: () => alwaysAllowedAtom,
    },
  },
  useTeamEnvironmentState: () => ({
    ...EMPTY_TEAM_ENVIRONMENT_STATE,
    team: {
      id: TeamId.make("team-msl"),
      name: "Moonsong Labs",
      teamType: "professional",
      creatorMemberId: null,
      defaultViewId: TeamViewId.make("default"),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  }),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => mocks.createReconnect,
}));

const owner = {
  id: TeamMemberId.make("owner-1"),
  teamId: TeamId.make("team-msl"),
  pseudo: "alice" as TeamPseudo,
  role: "owner" as const,
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const teammate = {
  ...owner,
  id: TeamMemberId.make("member-2"),
  pseudo: "bob" as TeamPseudo,
  role: "regular" as const,
};

describe("MemberSignInLink shareable SSH host", () => {
  it("detects a personal SSH config alias, offers 1-click resolved host, and updates the desktop sign-in link live", async () => {
    resetShareableSshHostOverrides();
    mocks.createReconnect
      .mockReset()
      .mockResolvedValue(AsyncResult.success({ token: "t3team_reconnect_bob999" }));

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <MemberSignInLink environmentId={envId} actor={owner} member={teammate} />
      </RegistryContext.Provider>,
    );

    await screen.getByTestId("member-sign-in-link-bob").click();

    const desktopInput = screen.getByTestId("member-sign-in-desktop-link-bob");
    await expect
      .element(desktopInput)
      .toHaveValue("t3code-team://team/join?ssh=solana-srv%3A22&reconnect=t3team_reconnect_bob999");

    // 1-click button switches from personal alias to resolved user@host.
    await screen.getByTestId("member-sign-in-use-resolved-ssh-bob").click();
    await expect
      .element(desktopInput)
      .toHaveValue(
        "t3code-team://team/join?ssh=t3%4045.143.196.104&reconnect=t3team_reconnect_bob999",
      );

    // Admin can also enter any custom shareable SSH host.
    const sshHostInput = screen.getByTestId("member-sign-in-ssh-host-bob");
    await sshHostInput.fill("t3@dev.moonsong.xyz:2222");
    await expect
      .element(desktopInput)
      .toHaveValue(
        "t3code-team://team/join?ssh=t3%40dev.moonsong.xyz%3A2222&reconnect=t3team_reconnect_bob999",
      );

    resetShareableSshHostOverrides();
  });
});
