/**
 * The head-branch filter on the pull request list. VibeControls joins AI
 * sessions to pull requests by branch, so the filter must be strict about
 * input and must hold even when a provider ignores it upstream.
 */
import { describe, expect, test } from "bun:test";

import { isValidBranchName, parseHeadBranch } from "../src/branch.js";
import { GitOpsError } from "../src/errors.js";
import { GitopsManager } from "../src/manager.js";
import type { GitOpsProvider, PullRequest } from "../src/types.js";

function pr(n: number, headBranch?: string): PullRequest {
  return {
    id: String(n),
    number: n,
    title: `PR ${n}`,
    state: "open",
    isDraft: false,
    author: "someone",
    reviewers: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    url: `https://example.invalid/pr/${n}`,
    labels: [],
    headBranch,
  };
}

function managerWith(prs: PullRequest[], seen: unknown[]): GitopsManager {
  const provider = {
    name: "github",
    listPullRequests: async (_fqn: string, opts?: unknown) => {
      seen.push(opts);
      return prs;
    },
  } as unknown as GitOpsProvider; // only listPullRequests is exercised here
  const m = new GitopsManager();
  m.init({
    serviceRegistry: {
      getProviderByName: <T>(_type: string, name: string) =>
        (name === "gitops-github" ? provider : undefined) as T | undefined,
      listProvidersForType: () => [
        { pluginName: "gitops-github", isDefault: true },
      ],
    },
  } as never);
  return m;
}

describe("isValidBranchName", () => {
  test("accepts ordinary branch names", () => {
    for (const name of [
      "main",
      "feature/boff-23756-cost",
      "lane/ai-1234",
      "release/2026.1226.1",
      "user@host-fix",
      "a+b",
    ]) {
      expect(isValidBranchName(name)).toBe(true);
    }
  });

  test("refuses names that are options, ranges or unsafe", () => {
    for (const name of [
      "",
      "-rf",
      "/abs",
      "trailing/",
      "a..b",
      "a//b",
      "x@{1}",
      "name.lock",
      "dot.",
      "has space",
      "semi;colon",
      "a".repeat(256),
    ]) {
      expect(isValidBranchName(name)).toBe(false);
    }
  });
});

describe("parseHeadBranch", () => {
  test("missing or empty means no filter", () => {
    expect(parseHeadBranch(undefined)).toBeUndefined();
    expect(parseHeadBranch(null)).toBeUndefined();
    expect(parseHeadBranch("   ")).toBeUndefined();
  });

  test("strips refs/heads/ and trims", () => {
    expect(parseHeadBranch(" refs/heads/feature/x ")).toBe("feature/x");
  });

  test("throws INVALID with a next step for a bad name", () => {
    try {
      parseHeadBranch("bad name");
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(GitOpsError);
      expect((e as GitOpsError).code).toBe("INVALID");
      expect((e as GitOpsError).message).toContain("feature/my-change");
    }
    expect(() => parseHeadBranch(42)).toThrow(GitOpsError);
  });
});

describe("GitopsManager.listPullRequests headBranch", () => {
  test("passes the filter to the provider and filters the result", async () => {
    const seen: unknown[] = [];
    const m = managerWith([pr(1, "lane/a"), pr(2, "lane/b"), pr(3)], seen);
    const out = await m.listPullRequests("gitops-github", "org/repo", {
      state: "all",
      headBranch: "lane/a",
    });
    expect(out.map((p) => p.number)).toEqual([1]);
    expect(seen[0]).toEqual({ state: "all", headBranch: "lane/a" });
  });

  test("returns everything when no filter is given", async () => {
    const m = managerWith([pr(1, "lane/a"), pr(2)], []);
    const out = await m.listPullRequests("gitops-github", "org/repo");
    expect(out.length).toBe(2);
  });
});
