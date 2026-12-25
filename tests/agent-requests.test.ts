/**
 * BOFF-33909: `vibe gitops` reaches the agent it is pointed at, with that
 * agent's key, on the profile-scoped path, and says what to do on failure.
 */
import { describe, expect, mock, test } from "bun:test";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { gitopsRequest, registerGitopsCommands } from "../src/commands.js";

interface Seen {
  url: string;
  init: RequestInit;
}

function recorder(
  status: number,
  body: string,
): {
  fetchImpl: typeof fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  const fetchImpl = mock((url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Promise.resolve(new Response(body, { status }));
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

// Only the two host services the agent client reads.
const host = {
  getAgentBaseUrl: () => "http://localhost:3205",
  getConfig: async (key: string) =>
    key === "static-api-key:http://localhost:3205" ? "key-3205" : undefined,
} as unknown as HostServices;

describe("gitopsRequest", () => {
  test("uses the host's agent and its key on the profile path", async () => {
    const env = process.env;
    process.env = { ...env };
    delete process.env.AGENT_API_KEY;
    delete process.env.X_AGENT_API_KEY;
    delete process.env.AGENT_BASE_URL;
    delete process.env.AGENT_URL;
    delete process.env.VIBE_AGENT_URL;
    delete process.env.VIBECONTROLS_PROFILE;
    try {
      const { fetchImpl, seen } = recorder(200, '{"providers":[]}');
      const data = await gitopsRequest<{ providers: unknown[] }>(
        host,
        {},
        "GET",
        "/providers",
        undefined,
        undefined,
        fetchImpl,
      );
      expect(data.providers).toEqual([]);
      expect(seen[0]?.url).toBe(
        "http://localhost:3205/api/profiles/default/gitops/providers",
      );
      expect(seen[0]?.init.headers).toEqual({ "x-agent-api-key": "key-3205" });
    } finally {
      process.env = env;
    }
  });

  test("--agent-url wins over the host's agent", async () => {
    const { fetchImpl, seen } = recorder(200, '{"success":true}');
    await gitopsRequest(
      host,
      { agentUrl: "http://localhost:3305/" },
      "DELETE",
      "/github/auth",
      undefined,
      undefined,
      fetchImpl,
    );
    expect(seen[0]?.url.startsWith("http://localhost:3305/api/profiles/")).toBe(
      true,
    );
    expect(seen[0]?.init.method).toBe("DELETE");
  });

  test("says how to sign in when the agent refuses the key", async () => {
    const { fetchImpl } = recorder(401, "{}");
    await expect(
      gitopsRequest(
        host,
        {},
        "GET",
        "/providers",
        undefined,
        undefined,
        fetchImpl,
      ),
    ).rejects.toThrow("vibe key show --show-secret");
  });

  test("says how to install the plugin when the agent has no GitOps route", async () => {
    const { fetchImpl } = recorder(404, "");
    await expect(
      gitopsRequest(
        host,
        {},
        "GET",
        "/providers",
        undefined,
        undefined,
        fetchImpl,
      ),
    ).rejects.toThrow("vibe plugin install @vibecontrols/vibe-plugin-gitops");
  });

  test("never shows the token in an error", async () => {
    const token = ["synth", "pat", "4242"].join("_");
    const { fetchImpl } = recorder(400, `{"error":"bad token ${token}"}`);
    const err = await gitopsRequest(
      host,
      {},
      "POST",
      "/github/auth",
      { kind: "pat", token },
      token,
      fetchImpl,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("[REDACTED]");
    expect((err as Error).message).not.toContain(token);
  });
});

describe("registerGitopsCommands", () => {
  test("every leaf command accepts --agent-url", () => {
    const leaves: Array<{ name: string; options: string[] }> = [];
    const make = (name: string, parent?: { options: string[] }) => {
      const node = { name, options: [] as string[] };
      if (parent) leaves.push(node);
      const api = {
        command: (n: string) => make(n, node),
        description: () => api,
        option: (flag: string) => {
          node.options.push(flag);
          return api;
        },
        action: () => api,
      };
      return api;
    };
    registerGitopsCommands(make("vibe"), host);
    const withAction = leaves.filter(
      (l) => !["gitops", "providers", "auth"].includes(l.name),
    );
    expect(withAction.length).toBe(9);
    for (const leaf of withAction) {
      expect(leaf.options).toContain("--agent-url <url>");
    }
  });
});
