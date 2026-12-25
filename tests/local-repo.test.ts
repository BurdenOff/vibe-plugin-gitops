/**
 * Tests for the local repository reader (BOFF-25833).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitOpsError } from "../src/errors.js";
import {
  assertReadableFolder,
  readLocalRepoState,
  runGit,
  stripRemoteCredentials,
} from "../src/local-repo.js";

let root = "";
let repo = "";
let plain = "";

async function git(cwd: string, ...args: string[]): Promise<void> {
  const res = await runGit(["-C", cwd, ...args], 10_000);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

beforeAll(async () => {
  root = await mkdtemp(
    join(process.env.TMPDIR ?? tmpdir(), "local-repo-test-"),
  );
  repo = join(root, "repo");
  plain = join(root, "plain");
  await mkdir(repo);
  await mkdir(plain);
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.email", "test@example.invalid");
  await git(repo, "config", "user.name", "Test");
  await writeFile(join(repo, "a.txt"), "one\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-q", "-m", "first");
  await git(
    repo,
    "remote",
    "add",
    "origin",
    "https://user:secret@github.com/acme/app.git",
  );
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("stripRemoteCredentials", () => {
  test("removes HTTP credentials and query strings, keeps ssh users", () => {
    expect(stripRemoteCredentials("https://tok@github.com/a/b.git?x=1")).toBe(
      "https://github.com/a/b.git",
    );
    expect(stripRemoteCredentials("ssh://git:pw@host/a/b.git")).toBe(
      "ssh://git@host/a/b.git",
    );
    expect(stripRemoteCredentials("git@github.com:a/b.git\n")).toBe(
      "git@github.com:a/b.git",
    );
  });

  test("drops an address that cannot be parsed", () => {
    expect(stripRemoteCredentials("https://exa mple.com/x")).toBe("");
  });
});

describe("assertReadableFolder", () => {
  test("refuses relative, missing and file paths", async () => {
    await expect(assertReadableFolder("relative/path")).rejects.toBeInstanceOf(
      GitOpsError,
    );
    await expect(assertReadableFolder(undefined)).rejects.toBeInstanceOf(
      GitOpsError,
    );
    await expect(assertReadableFolder(join(root, "missing"))).rejects.toThrow(
      "does not exist",
    );
    await expect(assertReadableFolder(join(repo, "a.txt"))).rejects.toThrow(
      "does not exist",
    );
  });

  test("accepts an existing folder", async () => {
    expect(await assertReadableFolder(repo)).toBe(repo);
  });
});

describe("readLocalRepoState", () => {
  test("reads branch, commit and a credential-free remote", async () => {
    const at = new Date("2026-12-25T06:00:00.000Z");
    const state = await readLocalRepoState(repo, runGit, () => at);
    expect(state.branch).toBe("main");
    expect(state.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(state.remote).toBe("https://github.com/acme/app.git");
    expect(state.dirty).toBe(false);
    expect(state.ahead).toBeNull();
    expect(state.readAt).toBe(at.toISOString());
  });

  test("reports uncommitted changes to tracked files", async () => {
    await writeFile(join(repo, "a.txt"), "two\n");
    const state = await readLocalRepoState(repo);
    expect(state.dirty).toBe(true);
  });

  test("refuses a folder that is not a repository", async () => {
    await expect(readLocalRepoState(plain)).rejects.toThrow(
      "not a git repository",
    );
  });

  test("passes the safe settings and parses ahead and behind", async () => {
    const calls: string[][] = [];
    const state = await readLocalRepoState("/r", async (args) => {
      calls.push(args);
      const cmd = args.slice(2).join(" ");
      if (cmd === "rev-parse --is-inside-work-tree")
        return { code: 0, stdout: "true\n" };
      if (cmd.startsWith("symbolic-ref")) return { code: 1, stdout: "" };
      if (cmd.startsWith("rev-parse --verify"))
        return { code: 0, stdout: "abc\n" };
      if (cmd === "remote") return { code: 0, stdout: "upstream\n" };
      if (cmd === "remote get-url upstream")
        return { code: 0, stdout: "git@host:a/b.git\n" };
      if (cmd.startsWith("rev-list")) return { code: 0, stdout: "2\t3\n" };
      return { code: 0, stdout: "" };
    });
    expect(state).toMatchObject({
      branch: null,
      commit: "abc",
      remote: "git@host:a/b.git",
      ahead: 2,
      behind: 3,
    });
    expect(calls.every((c) => c[0] === "-C" && c[1] === "/r")).toBe(true);
  });
});
