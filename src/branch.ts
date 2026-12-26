/**
 * Validation for branch names passed in from the UI or CLI, for example
 * the `head` filter on the pull request list. It accepts the names Git
 * itself accepts for ordinary branches and refuses anything that could be
 * read as an option, a range or a path escape by a provider API.
 */

import { GitOpsError } from "./errors.js";

const MAX_BRANCH_LENGTH = 255;
const BRANCH_PATTERN = /^[A-Za-z0-9._\-/+@]+$/;

/** True when `name` is a branch name this plugin will forward upstream. */
export function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_BRANCH_LENGTH) return false;
  if (!BRANCH_PATTERN.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) {
    return false;
  }
  if (name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) {
    return false;
  }
  return true;
}

/**
 * Read an optional `head` query value. Empty or missing means "no
 * filter"; anything else must be a valid branch name.
 */
export function parseHeadBranch(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new GitOpsError("INVALID", "head must be a branch name.");
  }
  const value = raw.trim().replace(/^refs\/heads\//, "");
  if (value === "") return undefined;
  if (!isValidBranchName(value)) {
    throw new GitOpsError(
      "INVALID",
      `"${value.slice(0, 80)}" is not a valid branch name. Use the branch the pull request was opened from, for example feature/my-change.`,
    );
  }
  return value;
}
