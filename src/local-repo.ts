/**
 * Read the git state of a folder on the agent's machine (BOFF-25833).
 *
 * The web app's Git tab calls this through the service's GitOps proxy to
 * refresh a vibe's branch, address and commit. It runs only read commands,
 * with no shell, a short time limit, and with repository settings that could
 * run programs (fsmonitor, hooks) switched off: a folder's own git config is
 * not trusted.
 */
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { GitOpsError } from "./errors.js";

export interface LocalRepoState {
  /** Folder that was read. */
  path: string;
  /** Current branch, or null when HEAD is detached. */
  branch: string | null;
  /** Full commit id of HEAD, or null for a repository with no commits yet. */
  commit: string | null;
  /** Address of the `origin` remote (or the first remote) with credentials removed. */
  remote: string | null;
  /** True when tracked files have uncommitted changes. */
  dirty: boolean;
  /** Commits ahead of / behind the upstream branch, when there is one. */
  ahead: number | null;
  behind: number | null;
  /** When the state was read (ISO 8601). */
  readAt: string;
}

export interface GitRunResult {
  code: number;
  stdout: string;
}

export type GitRunner = (
  args: string[],
  timeoutMs: number,
) => Promise<GitRunResult>;

const TIMEOUT_MS = 5000;

// Settings passed on every call so a repository's own config cannot run programs.
const SAFE_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.untrackedCache=false",
  "--no-optional-locks",
];

/** Run git without a shell. Exported for tests through `readLocalRepoState`'s runner argument. */
export const runGit: GitRunner = async (args, timeoutMs) => {
  const proc = Bun.spawn(["git", ...SAFE_CONFIG, ...args], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    return { code, stdout };
  } finally {
    clearTimeout(timer);
  }
};

/** Remove a credential (user, password, query) from a git address. */
export function stripRemoteCredentials(raw: string): string {
  const value = raw.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
  if (!scheme) return value;
  try {
    const url = new URL(value);
    if (scheme === "http" || scheme === "https") url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // An address that cannot be parsed is not returned: it might hold a credential.
    return "";
  }
}

/** Check the folder argument: an absolute path to an existing directory. */
export async function assertReadableFolder(
  path: string | undefined,
): Promise<string> {
  if (!path || !isAbsolute(path) || path.includes("\0")) {
    throw new GitOpsError("INVALID", "path must be an absolute folder path");
  }
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) {
    throw new GitOpsError(
      "NOT_FOUND",
      "The folder does not exist on this machine",
    );
  }
  return path;
}

/** Read branch, commit, remote, dirty and ahead/behind for a folder. */
export async function readLocalRepoState(
  path: string,
  run: GitRunner = runGit,
  now: () => Date = () => new Date(),
): Promise<LocalRepoState> {
  const git = (...args: string[]) => run(["-C", path, ...args], TIMEOUT_MS);

  const inside = await git("rev-parse", "--is-inside-work-tree");
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new GitOpsError("NOT_FOUND", "The folder is not a git repository");
  }

  const [branchRes, commitRes, remotesRes, statusRes, countRes] =
    await Promise.all([
      git("symbolic-ref", "--quiet", "--short", "HEAD"),
      git("rev-parse", "--verify", "--quiet", "HEAD"),
      git("remote"),
      git("status", "--porcelain", "--untracked-files=no"),
      git("rev-list", "--left-right", "--count", "HEAD...@{upstream}"),
    ]);

  const remotes =
    remotesRes.code === 0
      ? remotesRes.stdout
          .split("\n")
          .map((r) => r.trim())
          .filter(Boolean)
      : [];
  const remoteName = remotes.includes("origin") ? "origin" : remotes[0];
  let remote: string | null = null;
  if (remoteName) {
    const urlRes = await git("remote", "get-url", remoteName);
    const cleaned =
      urlRes.code === 0 ? stripRemoteCredentials(urlRes.stdout) : "";
    remote = cleaned || null;
  }

  let ahead: number | null = null;
  let behind: number | null = null;
  if (countRes.code === 0) {
    const [a, b] = countRes.stdout.trim().split(/\s+/).map(Number);
    if (
      typeof a === "number" &&
      typeof b === "number" &&
      Number.isFinite(a) &&
      Number.isFinite(b)
    ) {
      ahead = a;
      behind = b;
    }
  }

  return {
    path,
    branch: branchRes.code === 0 ? branchRes.stdout.trim() || null : null,
    commit: commitRes.code === 0 ? commitRes.stdout.trim() || null : null,
    remote,
    dirty: statusRes.code === 0 && statusRes.stdout.trim().length > 0,
    ahead,
    behind,
    readAt: now().toISOString(),
  };
}
