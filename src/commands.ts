/**
 * CLI surface for `vibe gitops`. Calls the agent's REST API through the
 * plugin SDK's agent client: `--agent-url`, the agent URL from the
 * environment or the host CLI, the key the agent CLI hands to plugin
 * commands, and errors that say what to do next (BOFF-33909).
 */
import {
  agentRequest,
  resolveAgentTarget,
  type TargetFlags,
} from "@vibecontrols/plugin-sdk/agent-client";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

const PLUGIN_PACKAGE = "@vibecontrols/vibe-plugin-gitops";

const AGENT_URL_FLAG = "--agent-url <url>";
const AGENT_URL_HELP =
  "Agent to talk to (default: the agent this CLI targets, else http://localhost:3005)";

export function redactSecretInMessage(
  message: string,
  secret?: string,
): string {
  if (!secret || secret.length === 0) return message;
  return message.split(secret).join("[REDACTED]");
}

async function readStreamText(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"),
    );
  }
  return chunks.join("");
}

async function readHiddenFromTTY(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      "Cannot prompt interactively without a TTY. Pass --token-stdin or --token-env <VAR>.",
    );
  }
  process.stderr.write(promptText);
  const stdin = process.stdin;
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode?.(true);
  stdin.resume();

  return new Promise<string>((resolveToken, rejectToken) => {
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (buf: Buffer | string) => {
      const str = typeof buf === "string" ? buf : buf.toString("utf-8");
      for (const ch of str) {
        if (ch === "\u0003") {
          cleanup();
          rejectToken(new Error("Token prompt cancelled"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolveToken(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export interface ResolveAuthTokenOptions {
  provider: string;
  positionalToken?: string;
  tokenStdin?: boolean;
  tokenEnv?: string;
  env?: Record<string, string | undefined>;
  stdin?: AsyncIterable<Buffer | Uint8Array | string>;
  isTTY?: boolean;
  promptHidden?: (promptText: string) => Promise<string>;
  warn?: (msg: string) => void;
}

/**
 * Resolve a provider personal access token from secure sources first:
 *   1. `--token-stdin`
 *   2. `--token-env <VAR>`
 *   3. `VIBE_GITOPS_<PROVIDER>_TOKEN` or `VIBE_GITOPS_TOKEN`
 *   4. Piped stdin (non-TTY) or interactive hidden TTY prompt
 *   5. Deprecated positional CLI argument (emits warning)
 */
export async function resolveAuthToken(
  options: ResolveAuthTokenOptions,
): Promise<string> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((m: string) => process.stderr.write(`${m}\n`));
  const stdin = options.stdin ?? process.stdin;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
  const promptHidden = options.promptHidden ?? readHiddenFromTTY;

  if (options.positionalToken !== undefined) {
    warn(
      "Warning: passing the token as a positional CLI argument is deprecated and exposes secrets in shell history and process listings. Use --token-stdin, --token-env <VAR>, or the hidden interactive prompt instead.",
    );
    const trimmed = options.positionalToken.trim();
    if (!trimmed) {
      throw new Error("Personal access token must not be empty.");
    }
    return trimmed;
  }

  if (options.tokenStdin) {
    const raw = (await readStreamText(stdin)).trim();
    if (!raw) {
      throw new Error("No token received on standard input.");
    }
    return raw;
  }

  if (options.tokenEnv) {
    const val = env[options.tokenEnv]?.trim();
    if (!val) {
      throw new Error(
        `Environment variable ${options.tokenEnv} is not set or empty.`,
      );
    }
    return val;
  }

  const providerEnvName = `VIBE_GITOPS_${options.provider.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_TOKEN`;
  const fromEnv = (env[providerEnvName] ?? env.VIBE_GITOPS_TOKEN)?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  if (!isTTY) {
    const piped = (await readStreamText(stdin)).trim();
    if (!piped) {
      throw new Error(
        "No token provided. Pipe a token via --token-stdin, pass --token-env <VAR>, or run interactively in a TTY.",
      );
    }
    return piped;
  }

  const entered = (
    await promptHidden(`Enter personal access token for ${options.provider}: `)
  ).trim();
  if (!entered) {
    throw new Error("Personal access token must not be empty.");
  }
  return entered;
}

/**
 * One call to the agent's GitOps API for a command. `secretToRedact` is
 * removed from any error message (the token of `auth set`).
 */
export async function gitopsRequest<T = unknown>(
  host: HostServices | undefined,
  flags: TargetFlags,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  secretToRedact?: string,
  fetchImpl?: typeof fetch,
): Promise<T> {
  try {
    const target = await resolveAgentTarget(flags, host);
    return await agentRequest<T>(target, method, `/gitops${path}`, body, {
      pluginPackage: PLUGIN_PACKAGE,
      fetchImpl,
    });
  } catch (err) {
    if (!secretToRedact) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecretInMessage(msg, secretToRedact), {
      cause: err,
    });
  }
}

interface CommanderLike {
  command(name: string): CommanderLike;
  description(text: string): CommanderLike;
  option(flag: string, description?: string): CommanderLike;
  action<H extends (...args: never[]) => unknown>(handler: H): CommanderLike;
}

export function registerGitopsCommands(
  program: CommanderLike,
  hostServices?: HostServices,
): void {
  const get = <T = unknown>(flags: TargetFlags, path: string) =>
    gitopsRequest<T>(hostServices, flags, "GET", path);

  const cmd = program
    .command("gitops")
    .description(
      "Manage GitOps across providers (GitHub, GitLab, Bitbucket, AzDO)",
    );

  // providers
  const providersCmd = cmd
    .command("providers")
    .description("Manage GitOps providers");

  providersCmd
    .command("ls")
    .description("List registered providers and their auth state")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(async (opts: TargetFlags) => {
      const data = await get<{
        providers: Array<{
          name: string;
          isDefault: boolean;
          registered: boolean;
          authenticated: boolean;
          health: { ok: boolean; message?: string };
        }>;
      }>(opts, "/providers");
      for (const p of data.providers) {
        const star = p.isDefault ? "* " : "  ";
        const auth = p.authenticated ? "authed" : "no-auth";
        const ok = p.health.ok ? "ok" : `error (${p.health.message ?? ""})`;
        console.log(`${star}${p.name}\t[${auth}, ${ok}]`);
      }
    });

  providersCmd
    .command("set-default <name>")
    .description("Set the active provider")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(async (name: string, opts: TargetFlags) => {
      const res = await gitopsRequest(
        hostServices,
        opts,
        "POST",
        "/providers/active",
        { provider: name },
      );
      console.log(JSON.stringify(res, null, 2));
    });

  // auth
  const authCmd = cmd
    .command("auth")
    .description("Manage provider credentials");

  authCmd
    .command("set <provider> [token]")
    .description(
      "Save a PAT for the named provider (reads from --token-stdin, --token-env, env var, or hidden prompt; positional token is deprecated)",
    )
    .option("--token-stdin", "Read the personal access token from stdin")
    .option(
      "--token-env <var>",
      "Read the personal access token from the named environment variable",
    )
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(
      async (
        provider: string,
        positionalToken: string | undefined,
        opts: { tokenStdin?: boolean; tokenEnv?: string } & TargetFlags,
      ) => {
        const token = await resolveAuthToken({
          provider,
          positionalToken,
          tokenStdin: opts?.tokenStdin,
          tokenEnv: opts?.tokenEnv,
        });
        const res = await gitopsRequest(
          hostServices,
          opts,
          "POST",
          `/${encodeURIComponent(provider)}/auth`,
          { kind: "pat", token },
          token,
        );
        console.log(JSON.stringify(res, null, 2));
      },
    );

  authCmd
    .command("validate <provider>")
    .description("Validate stored credentials")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(async (provider: string, opts: TargetFlags) => {
      const res = await get(
        opts,
        `/${encodeURIComponent(provider)}/auth/validate`,
      );
      console.log(JSON.stringify(res, null, 2));
    });

  authCmd
    .command("revoke <provider>")
    .description("Delete stored credentials")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(async (provider: string, opts: TargetFlags) => {
      const res = await gitopsRequest(
        hostServices,
        opts,
        "DELETE",
        `/${encodeURIComponent(provider)}/auth`,
      );
      console.log(JSON.stringify(res, null, 2));
    });

  // repos
  cmd
    .command("repos <provider>")
    .description("List repos for the named provider")
    .option("--org <name>", "Org / group / workspace name")
    .option("--limit <n>", "Maximum repos to fetch (default 30)")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(
      async (
        provider: string,
        opts: { org?: string; limit?: string } & TargetFlags,
      ) => {
        const qs = new URLSearchParams();
        if (opts.org) qs.set("org", opts.org);
        if (opts.limit) qs.set("limit", String(opts.limit));
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const data = await get<{
          items: Array<{ fqn: string; visibility: string; updatedAt: string }>;
        }>(opts, `/${encodeURIComponent(provider)}/repos${suffix}`);
        for (const r of data.items) {
          console.log(`${r.fqn}\t${r.visibility}\t${r.updatedAt}`);
        }
      },
    );

  // runs
  cmd
    .command("runs <provider> <fqn>")
    .description("List recent CI runs for a repo")
    .option("--limit <n>", "Maximum runs to fetch (default 20)")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(
      async (
        provider: string,
        fqn: string,
        opts: { limit?: string } & TargetFlags,
      ) => {
        const b64 = Buffer.from(fqn, "utf-8").toString("base64url");
        const qs = new URLSearchParams();
        if (opts.limit) qs.set("limit", String(opts.limit));
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const data = await get<{
          runs: Array<{
            id: string;
            name: string;
            status: string;
            conclusion?: string;
            branch?: string;
          }>;
        }>(opts, `/${encodeURIComponent(provider)}/repos/${b64}/runs${suffix}`);
        for (const r of data.runs) {
          console.log(
            `${r.id}\t${r.status}/${r.conclusion ?? "-"}\t${r.branch ?? "-"}\t${r.name}`,
          );
        }
      },
    );

  // analytics
  cmd
    .command("analytics <provider> <fqn>")
    .description("Show PR + CI pipeline analytics for a repo")
    .option("--days <n>", "Window in days (default 30)")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(
      async (
        provider: string,
        fqn: string,
        opts: { days?: string } & TargetFlags,
      ) => {
        const b64 = Buffer.from(fqn, "utf-8").toString("base64url");
        const qs = new URLSearchParams();
        if (opts.days) qs.set("days", String(opts.days));
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const base = `/${encodeURIComponent(provider)}/repos/${b64}`;
        const [pr, ci] = await Promise.all([
          get(opts, `${base}/pulls/analytics${suffix}`),
          get(opts, `${base}/pipelines/analytics${suffix}`),
        ]);
        console.log(JSON.stringify({ pulls: pr, pipelines: ci }, null, 2));
      },
    );

  // security
  cmd
    .command("security <provider> <fqn>")
    .description("List security alerts for a repo")
    .option(AGENT_URL_FLAG, AGENT_URL_HELP)
    .action(async (provider: string, fqn: string, opts: TargetFlags) => {
      const b64 = Buffer.from(fqn, "utf-8").toString("base64url");
      const data = await get(
        opts,
        `/${encodeURIComponent(provider)}/repos/${b64}/security/alerts`,
      );
      console.log(JSON.stringify(data, null, 2));
    });
}
