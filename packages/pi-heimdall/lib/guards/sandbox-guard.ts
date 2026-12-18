/**
 * sandbox-guard
 *
 * Pi-facing sandbox guard adapter. Native sandbox policy construction,
 * runtime launch, and filesystem matching live under ../sandbox/.
 */

import {
	createBashToolDefinition,
	isToolCallEventType,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { confirmUser } from "../interaction.js";
import { execSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { HeimdallConfig } from "../types.js";
import { isDotenvPath } from "./env-protect.js";
import { isDenied, isWritable } from "../sandbox/filesystem-policy.js";
import { normalizeSandboxConfig } from "../sandbox/config.js";
import {
	MISSING_BINARY_MESSAGE,
	createSandboxedBashOps,
	ensureNoSandboxFlag,
	resolveHeimdallSandboxBinary,
	setSessionSandbox,
} from "../sandbox/runtime.js";
import type {
	SandboxConfig,
	NormalizedSandboxConfig,
} from "../sandbox/types.js";

/**
 * Whether the host is Oh My Pi rather than Pi.
 *
 * omp injects a `zod` builder on its ExtensionAPI; Pi's API has neither `zod`
 * nor `pi`. The hosts also disagree on renderer contracts, so the entry uses
 * this to decide which host renderer to attach.
 */
export function isOmpHost(pi: ExtensionAPI): boolean {
	const candidate: unknown = pi;
	return (
		candidate !== null &&
		typeof candidate === "object" &&
		"zod" in candidate &&
		candidate.zod !== undefined
	);
}

/**
 * Global claim a companion extension sets after registering its own
 * sandbox-aware `bash` (e.g. @casualjim/pi-bg-tasks). Pi treats the same
 * tool name from two extensions as a fatal load conflict, so ownership must
 * be exclusive: when the claim is present we skip our bash registration,
 * and when we register we mark BASH_REGISTERED_SYMBOL so a companion
 * loading later skips its own instead of crashing the host. Guards, the
 * --no-sandbox flag, heimdall-allow, user_bash sandboxing, and /sandbox
 * stay active either way.
 */
export const COMPANION_BASH_SYMBOL = Symbol.for("pi-heimdall.companion-bash");

/** Set after this guard registers its bash; companions check it before
 * registering theirs to avoid the fatal duplicate-tool conflict. */
export const BASH_REGISTERED_SYMBOL = Symbol.for("pi-heimdall.bash-registered");

/** omp's own bash transcript renderer, injected by the extension entry under omp. */
export interface OmpBashRenderer {
	renderCall: NonNullable<ToolDefinition<any, any, any>["renderCall"]>;
	renderResult: NonNullable<ToolDefinition<any, any, any>["renderResult"]>;
	describeCall?: unknown;
	describeResult?: unknown;
}

type Operation = "read" | "write";

function localPath(cwd: string, path: string): string {
	return resolve(cwd, path.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir()));
}

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(canonicalPath(parent), basename(path));
	}
}

export function registerSandboxGuard(
	pi: ExtensionAPI,
	getHeimdallConfig: () => HeimdallConfig,
	getConfigPath?: () => string | undefined,
	ompBashRenderer?: OmpBashRenderer,
): void {
	let sandboxConfig: NormalizedSandboxConfig | null = null;
	let sessionAllowance = new Map<string, Operation>();
	let sessionId: string | undefined;
	let sandboxCwd = process.cwd();
	let sandboxBinary = resolveHeimdallSandboxBinary().binaryPath;

	ensureNoSandboxFlag(pi);

	const activeSandbox = (): NormalizedSandboxConfig | null => {
		if (!sandboxConfig || !sessionAllowance.size) return sandboxConfig;
		return {
			...sandboxConfig,
			policy: {
				...sandboxConfig.policy,
				filesystem: {
					...sandboxConfig.policy.filesystem,
					grants: Object.fromEntries(sessionAllowance),
				},
			},
		};
	};

	const approvalPath = (
		rawPath: string,
		operation: Operation,
	): string | undefined => {
		if (!rawPath.trim()) return;
		const path = localPath(sandboxCwd, rawPath);
		try {
			const metadata = statSync(path, { throwIfNoEntry: false });
			if (metadata ? !metadata.isFile() : operation === "write") return;
			const target = metadata ? realpathSync(path) : canonicalPath(path);
			for (const entry of [
				relative(sandboxCwd, path),
				relative(canonicalPath(sandboxCwd), target),
			]) {
				const root = entry.split("/", 1)[0]!;
				if (
					[".git", ".agents", ".pi"].includes(root) ||
					root.startsWith(".heimdall-")
				)
					return;
			}
			if (
				Object.hasOwn(sandboxConfig?.policy.filesystem?.virtual ?? {}, target)
			)
				return;
			if (
				!getHeimdallConfig().disabled?.includes("env-protect") &&
				(isDotenvPath(path) || isDotenvPath(target))
			)
				return;
			return target;
		} catch {
			return;
		}
	};

	const approve = (target: string, operation: Operation) => {
		if (sessionAllowance.get(target) !== "write")
			sessionAllowance.set(target, operation);
	};

	pi.on("session_start", async (_event, ctx) => {
		sandboxCwd = ctx.cwd;
		if (sessionId) setSessionSandbox(sessionId);
		sessionAllowance = new Map();
		sessionId = ctx.sessionManager?.getSessionId();
		if (sessionId) setSessionSandbox(sessionId, activeSandbox);
		const noSandbox = pi.getFlag("no-sandbox") as boolean;
		if (noSandbox) {
			sandboxConfig = null;
			ctx.ui.notify("heimdall sandbox: disabled via --no-sandbox", "warning");
			return;
		}

		const config = normalizeSandboxConfig(
			getHeimdallConfig().sandbox as SandboxConfig | undefined,
			getConfigPath?.(),
		);
		const binaryResolution = resolveHeimdallSandboxBinary(config.binaryPath);
		sandboxBinary = binaryResolution.binaryPath;
		sandboxConfig = null;
		if (!config.enabled) {
			return;
		}

		if (!binaryResolution.found) {
			ctx.ui.notify(MISSING_BINARY_MESSAGE, "warning");
		}

		sandboxConfig = config;

		const writeCount = config.policy.filesystem?.writable?.length ?? 0;
		const envDenyCount = config.policy.env?.deny?.length ?? 0;
		renderSandboxStatus(ctx, writeCount, envDenyCount);
		ctx.ui.notify("heimdall sandbox: active", "info");
	});

	pi.on("session_shutdown", async () => {
		if (sessionId) setSessionSandbox(sessionId);
		sessionId = undefined;
		sandboxConfig = null;
		sessionAllowance = new Map();
	});

	/** Renders the session status widget from the current sandbox config. */
	const renderSandboxStatus = (
		ctx: {
			ui: {
				setStatus(key: string, text: string | undefined): void;
				theme: { fg(color: string, value: string): string };
			};
		},
		writeCount: number,
		envDenyCount: number,
	): void => {
		const envIcon = envDenyCount > 0 ? `🔒${envDenyCount}` : "";
		const networkIcon = sandboxConfig!.policy.network === "host" ? "↔" : "⊘";
		const theme = ctx.ui.theme;
		ctx.ui.setStatus(
			"heimdall-sandbox",
			[
				theme.fg("accent", "🛡"),
				theme.fg("success", `✎${writeCount}`),
				theme.fg("muted", envIcon),
				theme.fg(
					sandboxConfig!.policy.network === "host" ? "success" : "warning",
					networkIcon,
				),
			].join(theme.fg("dim", "│")),
		);
	};

	const defaultOps = () =>
		createSandboxedBashOps(activeSandbox()!, sandboxCwd, {
			binaryPath: sandboxBinary,
		});
	const localCwd = process.cwd();
	// Definition form, not `createBashTool`: the latter wraps through
	// `wrapToolDefinition`, which drops `renderCall`/`renderResult`, so Pi would
	// lose its native bash rendering (prompt-prefixed call row, elapsed time,
	// truncation hint).
	const localBash = createBashToolDefinition(localCwd);
	const executeBash = async (
		id: string,
		params: { command: string; timeout?: number },
		signal: AbortSignal | undefined,
		onUpdate: Parameters<typeof localBash.execute>[3],
		ctx: Parameters<NonNullable<ToolDefinition<any, any, any>["execute"]>>[4],
	) => {
		if (!sandboxConfig) {
			return localBash.execute(id, params, signal, onUpdate, ctx);
		}

		const ops = defaultOps();
		const sandboxedBash = createBashToolDefinition(sandboxCwd, {
			operations: ops,
		});
		return sandboxedBash.execute(id, params, signal, onUpdate, ctx);
	};

	// A companion that claimed bash ownership supersedes this registration; see
	// COMPANION_BASH_SYMBOL. The flag, guards, heimdall-allow, user_bash, and
	// /sandbox below still register.
	const companionClaim: unknown = (globalThis as Record<PropertyKey, unknown>)[
		COMPANION_BASH_SYMBOL
	];
	if (typeof companionClaim === "string") {
		// Companion owns bash; nothing to register.
	} else {
		if (isOmpHost(pi)) {
			// omp: Pi's renderers do not work here (their contract is
			// `(args, theme, ctx)`; omp calls `(args, options, theme)`), so drop them
			// and attach the host's own renderers. renderCall draws the command card
			// while the call runs — the only window in which escape can interrupt, so
			// the command must be visible there. mergeCallAndResult makes omp drop
			// that card once a result exists, leaving the host's merged
			// command+output card as the settled row with no duplication. The flag
			// travels because the extension wrapper proxies every own key of this
			// definition onto the AgentTool omp's ToolExecutionComponent reads;
			// upstream Pi ignores the extra field.
			const ompBashDefinition = {
				...localBash,
				label: "bash (heimdall sandbox)",
				renderCall: undefined,
				renderShell: undefined,
				...(ompBashRenderer
					? {
							renderCall: ompBashRenderer.renderCall,
							renderResult: ompBashRenderer.renderResult,
							describeCall: ompBashRenderer.describeCall,
							describeResult: ompBashRenderer.describeResult,
							mergeCallAndResult: true,
						}
					: {}),
				execute: executeBash,
			} as ToolDefinition<any, any, any>;
			pi.registerTool(ompBashDefinition);
		} else {
			// Pi: keep the host definition's own renderers as-is, which is what makes
			// the sandboxed tool render exactly like Pi's native bash.
			pi.registerTool({
				...localBash,
				label: "bash (heimdall sandbox)",
				execute: executeBash,
			});
		}
		(globalThis as Record<PropertyKey, unknown>)[BASH_REGISTERED_SYMBOL] =
			"bash (heimdall sandbox)";
	}

	pi.on("user_bash", async (_event) => {
		if (!sandboxConfig) return undefined;

		return {
			operations: defaultOps(),
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!sandboxConfig) return undefined;

		const filesystem = sandboxConfig.policy.filesystem;

		const block = (operation: "read" | "write", path: string) => {
			const reason =
				`Blocked: ${event.toolName} attempted to ${operation} "${path}" denied by heimdall sandbox filesystem policy. ` +
				`Adjust .config/heimdall.json to allow this path. ` +
				(ctx.hasUI
					? `If this access is genuinely needed, call the heimdall-allow tool with path "${path}" and operation "${operation}" plus a short justification; the user will be asked to approve it for this session.`
					: `The user can approve it for this session by running /heimdall-allow ${operation} ${path} in an interactive session.`);
			if (ctx.hasUI)
				ctx.ui.notify(
					`heimdall sandbox: blocked ${event.toolName} ${path}`,
					"warning",
				);
			return { block: true as const, reason };
		};

		const input = event.input as Record<string, unknown>;
		const path = typeof input.path === "string" ? input.path : ".";
		const absolute = localPath(sandboxCwd, path);
		const canonical = canonicalPath(absolute);
		const isWrite =
			isToolCallEventType("write", event) || isToolCallEventType("edit", event);
		const mode = sessionAllowance.get(canonical);
		if (mode && approvalPath(canonical, mode) === canonical) {
			return isWrite && mode === "read" ? block("write", path) : undefined;
		}

		if (
			isDenied(filesystem, sandboxCwd, absolute) ||
			isDenied(filesystem, sandboxCwd, canonical)
		) {
			return block(isWrite ? "write" : "read", path);
		}

		if (
			isWrite &&
			(!isWritable(filesystem, sandboxCwd, absolute) ||
				!isWritable(filesystem, sandboxCwd, canonical))
		) {
			return block("write", path);
		}

		return undefined;
	});

	/** Session-scoped approval: the agent requests, the human confirms in the UI. */
	pi.registerTool({
		name: "heimdall-allow",
		label: "Heimdall: request sandbox access",
		description:
			"Request user approval for one file blocked by the heimdall sandbox filesystem policy. Write approval includes reading the file. " +
			"Only call this after a tool call was blocked and the access is genuinely needed; " +
			"the user gets a confirmation dialog and the approval lasts for this session only.",
		promptSnippet:
			"Ask the user to approve a heimdall sandbox-blocked path for this session (confirmation dialog).",
		promptGuidelines: [
			"Call heimdall-allow after a tool call was blocked by the heimdall sandbox and you genuinely need that path; include a one-line reason. Never use it to probe paths.",
		],
		parameters: Type.Object({
			path: Type.String({
				description: "The blocked path, as it appeared in the block message",
			}),
			operation: StringEnum(["read", "write"], {
				description: "Which access kind was blocked",
			}),
			reason: Type.Optional(
				Type.String({ description: "One line on why this access is needed" }),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!sandboxConfig) {
				return {
					content: [
						{
							type: "text",
							text: "Heimdall sandbox is disabled; no approval needed. Retry the tool call.",
						},
					],
					details: {},
				};
			}
			if (!ctx.hasUI) {
				return {
					content: [
						{
							type: "text",
							text: "No interactive UI in this session; the user cannot confirm here. Ask them to add the path to .config/heimdall.json instead.",
						},
					],
					details: {},
				};
			}
			const operation =
				params.operation === "read" || params.operation === "write"
					? params.operation
					: undefined;
			const target =
				operation === undefined
					? undefined
					: approvalPath(params.path, operation);
			if (target === undefined || operation === undefined) {
				return {
					content: [
						{
							type: "text",
							text: "Heimdall can only approve local file paths; write approval requires an existing file.",
						},
					],
					details: {},
				};
			}
			const requestedIn = sessionAllowance;
			const approved = await confirmUser(
				ctx,
				pi,
				"Heimdall sandbox access",
				`Allow ${operation} access to ${target} for this session?\n\n${params.reason ?? "(no reason given)"}`,
			);
			if (!approved) {
				ctx.ui.notify(
					`heimdall sandbox: request denied for ${params.path}`,
					"warning",
				);
				return {
					content: [
						{
							type: "text",
							text: "User declined this request. Do not retry; work without that path.",
						},
					],
					details: {},
				};
			}
			if (
				!sandboxConfig ||
				requestedIn !== sessionAllowance ||
				approvalPath(target, operation) !== target
			) {
				return {
					content: [
						{
							type: "text",
							text: "The session or file path changed before Heimdall could apply the approval.",
						},
					],
					details: {},
				};
			}
			approve(target, operation);
			ctx.ui.notify(
				`heimdall sandbox: approved ${params.operation} ${params.path} (this session)`,
				"info",
			);
			return {
				content: [
					{
						type: "text",
						text: `Approved for this session: ${params.operation} access to ${params.path}. Retry the blocked tool call now.`,
					},
				],
				details: {},
			};
		},
	});

	pi.registerCommand("heimdall-allow", {
		description:
			"Approve a sandbox-blocked path for this session. Usage: /heimdall-allow <read|write> <path>",
		handler: async (args, ctx) => {
			const match = /^(read|write)\s+(.+)$/.exec(args.trim());
			const [, operation, rawPath] = match ?? [];
			if ((operation !== "read" && operation !== "write") || !rawPath) {
				ctx.ui.notify("Usage: /heimdall-allow <read|write> <path>", "warning");
				return;
			}
			if (!sandboxConfig) {
				ctx.ui.notify(
					"heimdall sandbox is disabled; nothing to allow.",
					"info",
				);
				return;
			}
			const target = approvalPath(rawPath, operation);
			if (target === undefined) {
				ctx.ui.notify(
					"Heimdall can only approve local file paths; write approval requires an existing file.",
					"warning",
				);
				return;
			}
			approve(target, operation);
			ctx.ui.notify(
				`heimdall sandbox: approved ${operation} ${rawPath} (this session)`,
				"info",
			);
		},
	});

	pi.registerCommand("sandbox", {
		description:
			"Show heimdall sandbox configuration; /sandbox on|off toggles it for this session",
		handler: async (args, ctx) => {
			const mode = args.trim().toLowerCase();

			if (mode === "off") {
				sandboxConfig = null;
				ctx.ui.setStatus("heimdall-sandbox", undefined);
				ctx.ui.notify(
					"heimdall sandbox: off (this session; config unchanged)",
					"warning",
				);
				return;
			}

			if (mode === "on") {
				const config = normalizeSandboxConfig(
					{
						...(getHeimdallConfig().sandbox as SandboxConfig | undefined),
						enabled: true,
					},
					getConfigPath?.(),
				);
				sandboxBinary = resolveHeimdallSandboxBinary(
					config.binaryPath,
				).binaryPath;
				sandboxConfig = config;
				renderSandboxStatus(
					ctx,
					config.policy.filesystem?.writable?.length ?? 0,
					config.policy.env?.deny?.length ?? 0,
				);
				ctx.ui.notify(
					"heimdall sandbox: on (explicit session enable; config unchanged)",
					"info",
				);
				return;
			}

			if (!sandboxConfig) {
				ctx.ui.notify("heimdall sandbox: disabled", "info");
				return;
			}

			let version = "unknown";
			try {
				version = execSync(`"${sandboxBinary}" --version`, {
					encoding: "utf-8",
				}).trim();
			} catch {
				/* ignore */
			}

			const lines = [
				"heimdall sandbox configuration:",
				"",
				`Binary: ${sandboxBinary}`,
				`Version: ${version}`,
				"Policy fragment:",
				JSON.stringify(sandboxConfig.policy, null, 2),
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
