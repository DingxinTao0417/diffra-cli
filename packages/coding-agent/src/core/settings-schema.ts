import { type Static, type TSchemaOptions, Type } from "typebox";
import { ModelThinkingLevelSchema } from "./diffra-ai-schemas.ts";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";

function nonNegativeSafeInteger(options: { default?: number } = {}) {
	return Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, ...options });
}

function timeoutSetting(options?: TSchemaOptions) {
	return Type.Union([Type.Number({ minimum: 0 }), Type.Literal("disabled")], options);
}

function compactionThresholdPercent(options: { default?: number } = {}) {
	return Type.Integer({
		minimum: 1,
		maximum: 100,
		description: "Percent of the model's context window above which automatic compaction starts.",
		...options,
	});
}

const CompactionModelOverrideSchema = Type.Object({
	thresholdPercent: Type.Optional(compactionThresholdPercent()),
	keepRecentTokens: Type.Optional(nonNegativeSafeInteger()),
});

const CompactionSettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.compaction.enabled })),
	thresholdPercent: Type.Optional(
		compactionThresholdPercent({ default: SETTINGS_DEFAULTS.compaction.thresholdPercent }),
	),
	keepRecentTokens: Type.Optional(nonNegativeSafeInteger({ default: SETTINGS_DEFAULTS.compaction.keepRecentTokens })),
	modelOverrides: Type.Optional(
		Type.Record(Type.String(), CompactionModelOverrideSchema, {
			description: 'Per-model overrides keyed by exact "provider/modelId" strings.',
		}),
	),
});

const BranchSummarySettingsSchema = Type.Object({
	reserveTokens: Type.Optional(
		Type.Number({
			description: "Tokens reserved for the prompt and LLM response.",
			default: SETTINGS_DEFAULTS.branchSummary.reserveTokens,
		}),
	),
	skipPrompt: Type.Optional(
		Type.Boolean({
			description: 'When true, skips the "Summarize branch?" prompt and defaults to no summary.',
			default: SETTINGS_DEFAULTS.branchSummary.skipPrompt,
		}),
	),
});

const ProviderRetrySettingsSchema = Type.Object({
	timeoutMs: Type.Optional(Type.Number({ description: "SDK or provider request timeout in milliseconds." })),
	maxRetries: Type.Optional(Type.Number({ description: "SDK or provider retry attempts." })),
	maxRetryDelayMs: Type.Optional(
		Type.Number({
			description: "Maximum server-requested delay before failing.",
			default: SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		}),
	),
});

const RetrySettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.retry.enabled })),
	maxRetries: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxRetries })),
	baseDelayMs: Type.Optional(
		Type.Number({
			description: "Exponential backoff base delay in milliseconds: 2s, 4s, 8s.",
			default: SETTINGS_DEFAULTS.retry.baseDelayMs,
		}),
	),
	maxAgentDelayMs: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxAgentDelayMs })),
	provider: Type.Optional(ProviderRetrySettingsSchema),
	maxDelayMs: Type.Optional(
		Type.Number({
			description: "Legacy retry delay setting. Use provider.maxRetryDelayMs instead.",
			deprecated: true,
		}),
	),
});

const TerminalSettingsSchema = Type.Object({
	showImages: Type.Optional(
		Type.Boolean({
			description: "Show images when the terminal supports them.",
			default: SETTINGS_DEFAULTS.terminal.showImages,
		}),
	),
	imageWidthCells: Type.Optional(
		Type.Number({
			description: "Preferred inline image width in terminal cells.",
			default: SETTINGS_DEFAULTS.terminal.imageWidthCells,
		}),
	),
	clearOnShrink: Type.Optional(
		Type.Boolean({
			description: "Clear empty rows when content shrinks.",
			default: SETTINGS_DEFAULTS.terminal.clearOnShrink,
		}),
	),
	showTerminalProgress: Type.Optional(
		Type.Boolean({
			description: "Show OSC 9;4 terminal progress indicators.",
			default: SETTINGS_DEFAULTS.terminal.showTerminalProgress,
		}),
	),
	hyperlinks: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("auto")])),
	images: Type.Optional(
		Type.Union([Type.Literal("kitty"), Type.Literal("iterm2"), Type.Literal("auto"), Type.Literal(false)]),
	),
	trueColor: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("auto")])),
});

const ImageSettingsSchema = Type.Object({
	autoResize: Type.Optional(
		Type.Boolean({
			description: "Resize images to 2000x2000 maximum for better model compatibility.",
			default: SETTINGS_DEFAULTS.images.autoResize,
		}),
	),
	blockImages: Type.Optional(
		Type.Boolean({
			description: "When true, prevents all images from being sent to LLM providers.",
			default: SETTINGS_DEFAULTS.images.blockImages,
		}),
	),
});

function thinkingBudgetsSettings(options?: TSchemaOptions) {
	return Type.Object(
		{
			minimal: Type.Optional(Type.Number()),
			low: Type.Optional(Type.Number()),
			medium: Type.Optional(Type.Number()),
			high: Type.Optional(Type.Number()),
		},
		options,
	);
}

const ThinkingBudgetsSettingsSchema = thinkingBudgetsSettings();

const MarkdownSettingsSchema = Type.Object({
	codeBlockIndent: Type.Optional(Type.String({ default: SETTINGS_DEFAULTS.markdown.codeBlockIndent })),
	mermaid: Type.Optional(
		Type.Union([Type.Literal("off"), Type.Literal("final"), Type.Literal("streaming")], {
			default: SETTINGS_DEFAULTS.markdown.mermaid,
		}),
	),
});

const WarningSettingsSchema = Type.Object({
	anthropicExtraUsage: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.warnings.anthropicExtraUsage })),
});

function codemodeMode(options?: TSchemaOptions) {
	return Type.Union([Type.Literal("on"), Type.Literal("only")], options);
}

const CodemodeModeSchema = codemodeMode();

const CodemodeSettingsSchema = Type.Object({
	mode: Type.Optional(
		codemodeMode({
			description:
				'How codemode presents tools. "on" keeps direct tools declared and annotates tools callable from scripts; codemode lists only tools without direct exposure. "only" lists every script-callable tool in codemode and does not declare active direct tools.',
			default: SETTINGS_DEFAULTS.codemode.mode,
		}),
	),
	inlineBudget: Type.Optional(
		Type.Number({
			minimum: 0,
			description: "Estimated tokens available for inline codemode tool declarations.",
			default: SETTINGS_DEFAULTS.codemode.inlineBudget,
		}),
	),
});

const WebSearchSettingsSchema = Type.Object({
	enabled: Type.Optional(
		Type.Boolean({
			description:
				"false turns web_search off. Unset, it turns on when the session model's provider can back it (a DashScope-compatible endpoint with an API key). ENABLE_WEB_SEARCH overrides it.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				"Search model as provider/model-id, on a DashScope-compatible endpoint. With WEB_SEARCH_BASE_URL, the plain model id for that endpoint. WEB_SEARCH_MODEL overrides it.",
		}),
	),
	webExtractor: Type.Optional(
		Type.Boolean({
			description:
				"Let the search agent open result pages (billed separately by DashScope). WEB_SEARCH_EXTRACTOR overrides it.",
			default: SETTINGS_DEFAULTS.webSearch.webExtractor,
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			description:
				"Time budget for one search in milliseconds, at most 600000; other values use the default. WEB_SEARCH_TIMEOUT_MS overrides it.",
			default: SETTINGS_DEFAULTS.webSearch.timeoutMs,
		}),
	),
	maxPerSession: Type.Optional(
		Type.Number({
			description:
				"Maximum web_search calls per session, at most 10000; other values use the default. WEB_SEARCH_MAX_PER_SESSION overrides it.",
			default: SETTINGS_DEFAULTS.webSearch.maxPerSession,
		}),
	),
	allowedHosts: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Extra host suffixes trusted as DashScope-compatible search endpoints you configured explicitly. WEB_SEARCH_ALLOWED_HOSTS (comma-separated) overrides it.",
		}),
	),
});

const ApprovalModeSchema = Type.Union(
	[
		Type.Literal("plan"),
		Type.Literal("default"),
		Type.Literal("auto-edit"),
		Type.Literal("auto"),
		Type.Literal("yolo"),
	],
	{
		description:
			'How tools are approved: "plan" is read-only, "default" asks before edits and commands, "auto-edit" allows edits, "auto" lets a classifier decide, "yolo" allows everything.',
		default: SETTINGS_DEFAULTS.approvalMode,
	},
);

const SandboxModeSchema = Type.Union(
	[Type.Literal("off"), Type.Literal("read-only"), Type.Literal("workspace-write")],
	{
		description:
			'What commands run by the bash and powershell tools, and the write and edit tools, may change: "off" applies no sandbox, "read-only" allows no writes, "workspace-write" allows writes in the working folder, the temp folder, and writableRoots, except their .git, .diffra, and .agents folders.',
		default: SETTINGS_DEFAULTS.sandbox.mode,
	},
);

const WindowsSandboxBackendSchema = Type.Union([Type.Literal("unelevated"), Type.Literal("elevated")], {
	description:
		'How the sandbox works on Windows: "unelevated" needs no setup but only limits writes, "elevated" also limits reads and the network and needs `diffra sandbox setup` once, as administrator.',
	default: SETTINGS_DEFAULTS.sandbox.windows,
});

const SandboxSettingsSchema = Type.Object(
	{
		mode: Type.Optional(SandboxModeSchema),
		network: Type.Optional(
			Type.Boolean({
				description: "Let sandboxed commands use the network.",
				default: SETTINGS_DEFAULTS.sandbox.network,
			}),
		),
		writableRoots: Type.Optional(
			Type.Array(Type.String(), {
				description: "More absolute folders that workspace-write mode allows writing; ~ is the home folder.",
			}),
		),
		windows: Type.Optional(WindowsSandboxBackendSchema),
	},
	{
		description:
			"Sandbox for the bash and powershell tools and the write and edit tools. Read from user settings only, so a project cannot loosen it.",
	},
);

const AutoModeHintList = (description: string) => Type.Optional(Type.Array(Type.String(), { description }));

const PermissionsSettingsSchema = Type.Object({
	autoMode: Type.Optional(
		Type.Object({
			hints: Type.Optional(
				Type.Object({
					allow: AutoModeHintList("Actions the auto-mode classifier should allow, in natural language."),
					softDeny: AutoModeHintList(
						"Destructive actions the classifier blocks unless the latest user request asked for exactly that action.",
					),
					hardDeny: AutoModeHintList("Actions the classifier blocks regardless of hints or user intent."),
					deny: AutoModeHintList("Older name for softDeny."),
				}),
			),
			environment: AutoModeHintList("Facts about this environment the classifier should know."),
			classifyAllShell: Type.Optional(
				Type.Boolean({ description: "Send read-only shell commands to the classifier too.", default: false }),
			),
			classifier: Type.Optional(
				Type.Object({
					timeouts: Type.Optional(
						Type.Object({
							stage1Ms: Type.Optional(
								Type.Number({
									description: "Time limit of a classifier request in milliseconds.",
									default: SETTINGS_DEFAULTS.autoModeClassifierTimeoutMs,
								}),
							),
						}),
					),
				}),
			),
		}),
	),
});

const AgentsSettingsSchema = Type.Object({
	defaultBackground: Type.Optional(
		Type.Boolean({
			description:
				"Run subagents in the background when neither the agent call nor the agent definition says otherwise.",
			default: SETTINGS_DEFAULTS.agents.defaultBackground,
		}),
	),
	maxSubagentDepth: Type.Optional(
		Type.Number({
			description: "How deep subagents may nest, from 1 (subagents cannot start subagents) to 100.",
			default: SETTINGS_DEFAULTS.agents.maxSubagentDepth,
		}),
	),
	maxParallelAgents: Type.Optional(
		Type.Number({
			description: "Background subagents that run at once; further ones wait for a slot.",
			default: SETTINGS_DEFAULTS.agents.maxParallelAgents,
		}),
	),
});

const HookEntrySchema = Type.Object(
	{
		type: Type.Union([Type.Literal("command"), Type.Literal("http"), Type.Literal("prompt")]),
		command: Type.Optional(
			Type.String({ description: "Shell command of a command hook; it gets the event as JSON on stdin." }),
		),
		url: Type.Optional(
			Type.String({ description: "Endpoint of an http hook; it gets the event as a JSON POST body." }),
		),
		prompt: Type.Optional(
			Type.String({ description: "Prompt of a prompt hook; $ARGUMENTS becomes the event JSON." }),
		),
		model: Type.Optional(Type.String({ description: "Model of a prompt hook, as provider/model-id." })),
		name: Type.Optional(Type.String()),
		description: Type.Optional(Type.String()),
		timeout: Type.Optional(Type.Number({ description: "Seconds; defaults: command 60, http 600, prompt 30." })),
		async: Type.Optional(Type.Boolean({ description: "Command hooks: run in the background without waiting." })),
		env: Type.Optional(Type.Record(Type.String(), Type.String())),
		shell: Type.Optional(Type.Union([Type.Literal("bash"), Type.Literal("powershell")])),
		statusMessage: Type.Optional(Type.String()),
		headers: Type.Optional(Type.Record(Type.String(), Type.String())),
		allowedEnvVars: Type.Optional(Type.Array(Type.String())),
		once: Type.Optional(Type.Boolean({ description: "Http hooks: run once per event per session." })),
	},
	{ additionalProperties: true },
);

const HooksSettingsSchema = Type.Record(
	Type.String(),
	Type.Array(
		Type.Object(
			{
				matcher: Type.Optional(Type.String()),
				sequential: Type.Optional(Type.Boolean()),
				hooks: Type.Array(HookEntrySchema),
			},
			{ additionalProperties: true },
		),
	),
	{
		description:
			"Hooks by lifecycle event: matcher groups of command, http, or prompt hooks. Hooks of user and project settings all run, project ones first.",
	},
);

const MemorySettingsSchema = Type.Object({
	enableManagedAutoMemory: Type.Optional(
		Type.Boolean({
			description: "Save durable facts from conversations to auto memory in the background after each turn.",
			default: SETTINGS_DEFAULTS.memory.enableManagedAutoMemory,
		}),
	),
	enableManagedAutoDream: Type.Optional(
		Type.Boolean({
			description: "Consolidate auto memory in the background, at most once a day after 5 other sessions.",
			default: SETTINGS_DEFAULTS.memory.enableManagedAutoDream,
		}),
	),
	agentMaxTurns: Type.Optional(Type.Number({ description: "Turn limit of the memory agents; 0 for none." })),
	agentTimeoutMinutes: Type.Optional(
		Type.Number({ description: "Time limit of the memory agents in minutes; 0 for none." }),
	),
});

const GoalsSettingsSchema = Type.Object({
	tokenBudget: Type.Optional(
		Type.Integer({
			description:
				"Tokens a Goal may spend before it winds down and stops, counted over its turns, foreground subagents, and verifier checks. -1 for none; at most 300,000,000.",
			default: SETTINGS_DEFAULTS.goals.tokenBudget,
		}),
	),
	maxTurns: Type.Optional(
		Type.Integer({
			description: "Goal turns a Goal may run before it winds down and stops. -1 or unset for none; at most 10,000.",
		}),
	),
	maxActiveMinutes: Type.Optional(
		Type.Integer({
			description:
				"Minutes a Goal may stay active before it winds down and stops. -1 or unset for none; at most 10,080 (one week).",
		}),
	),
});

const ExperimentalSettingsSchema = Type.Object({
	cron: Type.Optional(
		Type.Boolean({
			description:
				"Scheduled tasks: the cron_create, cron_list, cron_delete, and loop_wakeup tools and /loop. Read at session start.",
			default: SETTINGS_DEFAULTS.experimental.cron,
		}),
	),
	cronRecurringMaxAgeDays: Type.Optional(
		Type.Number({
			description:
				"Days after which a recurring scheduled job fires one last time and is deleted; 0 for never. DIFFRA_CRON_MAX_AGE_DAYS overrides it.",
			default: SETTINGS_DEFAULTS.experimental.cronRecurringMaxAgeDays,
		}),
	),
});

const WorktreeSettingsSchema = Type.Object({
	symlinkDirectories: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Directories, relative to the repository root, to link into new worktrees instead of copying, such as node_modules. Absolute paths and entries with .. are ignored.",
		}),
	),
});

const UiSettingsSchema = Type.Object({
	hideBuiltinWorktreeIndicator: Type.Optional(
		Type.Boolean({ description: "Hide the active worktree in the footer.", default: false }),
	),
});

const ToolsSettingsSchema = Type.Object({
	lspEnabled: Type.Optional(
		Type.Boolean({
			description:
				"Turn on LSP code intelligence (experimental): the lsp tool and the servers of the project's .lsp.json. Read from user settings only.",
			default: false,
		}),
	),
});

const PackageSourceSchema = Type.Union(
	[
		Type.String({ description: "Load all resources from the package." }),
		Type.Object({
			source: Type.String(),
			autoload: Type.Optional(
				Type.Boolean({ description: "When false, start empty and only apply explicit resource patterns." }),
			),
			extensions: Type.Optional(Type.Array(Type.String())),
			skills: Type.Optional(Type.Array(Type.String())),
			prompts: Type.Optional(Type.Array(Type.String())),
			themes: Type.Optional(Type.Array(Type.String())),
		}),
	],
	{
		description:
			"Package source for npm or git packages. Use the string form to load all resources or the object form to filter resources.",
	},
);

const StringArraySchema = Type.Array(Type.String());
const SkillsInputSchema = Type.Union(
	[
		StringArraySchema,
		Type.Object(
			{
				enableSkillCommands: Type.Optional(Type.Boolean()),
				customDirectories: Type.Optional(StringArraySchema),
			},
			{ deprecated: true },
		),
	],
	{ description: "Local skill file paths or directories." },
);

export const SettingsSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String({ description: "JSON Schema reference." })),
		lastChangelogVersion: Type.Optional(Type.String()),
		extensionChangelogVersions: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Last seen changelog version per extension package.",
			}),
		),
		defaultProvider: Type.Optional(Type.String()),
		defaultModel: Type.Optional(Type.String()),
		defaultThinkingLevel: Type.Optional(ModelThinkingLevelSchema),
		modelThinkingLevels: Type.Optional(
			Type.Record(Type.String(), ModelThinkingLevelSchema, {
				description: 'Per-model default thinking level overrides keyed by "provider/modelId".',
			}),
		),
		transport: Type.Optional(
			Type.Union(
				[Type.Literal("auto"), Type.Literal("sse"), Type.Literal("websocket"), Type.Literal("websocket-cached")],
				{ default: SETTINGS_DEFAULTS.transport },
			),
		),
		sessionShareDestination: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("gist"), Type.Literal("radius")], {
				description:
					'Destination used by /share. "auto" uses Radius when authenticated and otherwise creates a GitHub gist.',
				default: SETTINGS_DEFAULTS.sessionShareDestination,
			}),
		),
		steeringMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				default: SETTINGS_DEFAULTS.steeringMode,
			}),
		),
		followUpMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				default: SETTINGS_DEFAULTS.followUpMode,
			}),
		),
		theme: Type.Optional(Type.String()),
		compaction: Type.Optional(CompactionSettingsSchema),
		branchSummary: Type.Optional(BranchSummarySettingsSchema),
		retry: Type.Optional(RetrySettingsSchema),
		hideThinkingBlock: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.hideThinkingBlock })),
		showCacheMissNotices: Type.Optional(
			Type.Boolean({
				description: "Show cache cost and provider recovery notices.",
				default: SETTINGS_DEFAULTS.showCacheMissNotices,
			}),
		),
		externalEditor: Type.Optional(
			Type.String({ description: "Command for Ctrl+G external editor; takes precedence over VISUAL and EDITOR." }),
		),
		shellPath: Type.Optional(
			Type.String({
				description: "Custom shell path, for example for Cygwin on Windows, with support for leading ~ expansion.",
			}),
		),
		quietStartup: Type.Optional(
			Type.Union([Type.Boolean(), Type.Literal("header")], {
				description: 'When true, hide all startup output. When "header", keep only the startup header.',
				default: SETTINGS_DEFAULTS.quietStartup,
			}),
		),
		defaultProjectTrust: Type.Optional(
			Type.Union([Type.Literal("ask"), Type.Literal("always"), Type.Literal("never")], {
				description: "Global setting only.",
				default: SETTINGS_DEFAULTS.defaultProjectTrust,
			}),
		),
		shellCommandPrefix: Type.Optional(
			Type.String({ description: "Prefix prepended to every bash command, for example to enable shell aliases." }),
		),
		npmCommand: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'Command used for npm package lookup and installation, in argv form such as ["mise", "exec", "node@20", "--", "npm"].',
			}),
		),
		selfUpdateCommand: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				description:
					'Command `diffra update` runs to update Diffra itself, in argv form such as ["mise", "use", "-g", "npm:{packageName}@{version}"]. Placeholders: {packageName}, {version}, {installSpec}. DIFFRA_SELF_UPDATE_COMMAND takes precedence. Global setting only.',
			}),
		),
		collapseChangelog: Type.Optional(
			Type.Boolean({
				description: "Show the condensed changelog after update; use /changelog for the full changelog.",
				default: SETTINGS_DEFAULTS.collapseChangelog,
			}),
		),
		enableInstallTelemetry: Type.Optional(
			Type.Boolean({
				description: "Send attribution headers that identify diffra as a CLI agent to selected providers.",
				default: SETTINGS_DEFAULTS.enableInstallTelemetry,
			}),
		),
		enableAnalytics: Type.Optional(
			Type.Boolean({
				description: "Opt in to analytics data sharing.",
				default: SETTINGS_DEFAULTS.enableAnalytics,
			}),
		),
		trackingId: Type.Optional(
			Type.String({ description: "Analytics tracking identifier, generated when analytics is enabled." }),
		),
		packages: Type.Optional(
			Type.Array(PackageSourceSchema, {
				description: "npm or git package sources, as strings or objects with resource filtering.",
			}),
		),
		extensions: Type.Optional(
			Type.Array(Type.String(), { description: "Local extension file paths or directories." }),
		),
		deviceId: Type.Optional(
			Type.String({
				description: "Stable installation UUID, generated when authentication first needs it. Global only.",
			}),
		),
		skills: Type.Optional(SkillsInputSchema),
		prompts: Type.Optional(
			Type.Array(Type.String(), { description: "Local prompt template file paths or directories." }),
		),
		themes: Type.Optional(Type.Array(Type.String(), { description: "Local theme file paths or directories." })),
		enableSkillCommands: Type.Optional(
			Type.Boolean({
				description: "Register skills as /skill:name commands.",
				default: SETTINGS_DEFAULTS.enableSkillCommands,
			}),
		),
		terminal: Type.Optional(TerminalSettingsSchema),
		images: Type.Optional(ImageSettingsSchema),
		enabledModels: Type.Optional(
			Type.Array(Type.String(), {
				description: "Model patterns for cycling, in the same format as the --models CLI flag.",
			}),
		),
		defaultTools: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Initial tool selection. Plain names replace the inherited selection; +name and -name entries add or remove tools.",
			}),
		),
		doubleEscapeAction: Type.Optional(
			Type.Union([Type.Literal("fork"), Type.Literal("tree"), Type.Literal("none")], {
				description: "Action for double-escape with an empty editor.",
				default: SETTINGS_DEFAULTS.doubleEscapeAction,
			}),
		),
		treeFilterMode: Type.Optional(
			Type.Union(
				[
					Type.Literal("default"),
					Type.Literal("no-tools"),
					Type.Literal("user-only"),
					Type.Literal("labeled-only"),
					Type.Literal("all"),
				],
				{
					description: "Default filter when opening /tree.",
					default: SETTINGS_DEFAULTS.treeFilterMode,
				},
			),
		),
		thinkingBudgets: Type.Optional(
			thinkingBudgetsSettings({
				description: "Custom token budgets for thinking levels.",
			}),
		),
		editorPaddingX: Type.Optional(
			Type.Number({
				description: "Horizontal padding for the input editor.",
				default: SETTINGS_DEFAULTS.editorPaddingX,
			}),
		),
		outputPad: Type.Optional(
			Type.Union([Type.Literal(0), Type.Literal(1)], {
				description: "Horizontal padding for transcript content.",
				default: SETTINGS_DEFAULTS.outputPad,
			}),
		),
		autocompleteMaxVisible: Type.Optional(
			Type.Number({
				description: "Maximum visible items in the autocomplete dropdown.",
				default: SETTINGS_DEFAULTS.autocompleteMaxVisible,
			}),
		),
		showHardwareCursor: Type.Optional(
			Type.Boolean({ description: "Show the terminal cursor while still positioning it for IME." }),
		),
		markdown: Type.Optional(MarkdownSettingsSchema),
		warnings: Type.Optional(WarningSettingsSchema),
		codemode: Type.Optional(CodemodeSettingsSchema),
		fastModel: Type.Optional(
			Type.String({
				description:
					"Model for side requests such as web_fetch reading a page, as provider/model-id. Empty uses the session model.",
			}),
		),
		webSearch: Type.Optional(WebSearchSettingsSchema),
		approvalMode: Type.Optional(ApprovalModeSchema),
		sandbox: Type.Optional(SandboxSettingsSchema),
		agents: Type.Optional(AgentsSettingsSchema),
		hooks: Type.Optional(HooksSettingsSchema),
		memory: Type.Optional(MemorySettingsSchema),
		goals: Type.Optional(GoalsSettingsSchema),
		experimental: Type.Optional(ExperimentalSettingsSchema),
		worktree: Type.Optional(WorktreeSettingsSchema),
		ui: Type.Optional(UiSettingsSchema),
		tools: Type.Optional(ToolsSettingsSchema),
		disableAllHooks: Type.Optional(Type.Boolean({ description: "Run no hooks.", default: false })),
		permissions: Type.Optional(PermissionsSettingsSchema),
		sessionDir: Type.Optional(
			Type.String({
				description: "Custom session storage directory, in the same format as the --session-dir CLI flag.",
			}),
		),
		httpProxy: Type.Optional(
			Type.String({ description: "Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients." }),
		),
		httpIdleTimeoutMs: Type.Optional(
			timeoutSetting({
				description: 'HTTP header or body idle timeout in milliseconds; 0 or "disabled" disables it.',
			}),
		),
		cacheWarming: Type.Optional(
			Type.Union([Type.Literal("off"), Type.Literal("streaming"), Type.Literal("idle")], {
				description:
					'Cache-warming profile. "idle" also warms between agent runs. Global only because each refresh costs money.',
				default: SETTINGS_DEFAULTS.cacheWarming,
			}),
		),
		websocketConnectTimeoutMs: Type.Optional(
			timeoutSetting({
				description: 'WebSocket connect or open handshake timeout in milliseconds; 0 or "disabled" disables it.',
			}),
		),
		tuiMode: Type.Optional(
			Type.Union([Type.Literal("regular"), Type.Literal("fullscreen")], {
				default: SETTINGS_DEFAULTS.tuiMode,
			}),
		),
		fullscreenExitOutput: Type.Optional(
			Type.Union([Type.Literal("transcript"), Type.Literal("resume-hint")], {
				description: "No effect in regular TUI mode.",
				default: SETTINGS_DEFAULTS.fullscreenExitOutput,
			}),
		),
		fullscreenScrollbar: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("always"), Type.Literal("hidden")], {
				description: "No effect in regular TUI mode.",
				default: SETTINGS_DEFAULTS.fullscreenScrollbar,
			}),
		),
		fullscreenCopyOnSelect: Type.Optional(
			Type.Boolean({
				description: "No effect in regular TUI mode.",
				default: SETTINGS_DEFAULTS.fullscreenCopyOnSelect,
			}),
		),
		fullscreenWheelScrollLines: Type.Optional(
			Type.Union([Type.Number(), Type.Literal("auto")], {
				description: "Lines scrolled per wheel event in fullscreen mode; numeric values are clamped from 1 to 100.",
				default: SETTINGS_DEFAULTS.fullscreenWheelScrollLines,
			}),
		),
		queueMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				description: "Legacy setting migrated to steeringMode.",
				deprecated: true,
			}),
		),
		websockets: Type.Optional(
			Type.Boolean({ description: "Legacy setting migrated to transport.", deprecated: true }),
		),
	},
	{ additionalProperties: true },
);

type SettingsInput = Static<typeof SettingsSchema>;

export interface CompactionModelOverride extends Static<typeof CompactionModelOverrideSchema> {}
export interface CompactionSettings extends Static<typeof CompactionSettingsSchema> {}
export interface BranchSummarySettings extends Static<typeof BranchSummarySettingsSchema> {}
export interface ProviderRetrySettings extends Static<typeof ProviderRetrySettingsSchema> {}
export interface RetrySettings extends Omit<Static<typeof RetrySettingsSchema>, "maxDelayMs"> {}
export interface TerminalSettings extends Static<typeof TerminalSettingsSchema> {}
export interface ImageSettings extends Static<typeof ImageSettingsSchema> {}
export interface ThinkingBudgetsSettings extends Static<typeof ThinkingBudgetsSettingsSchema> {}
export type MermaidRenderingMode = NonNullable<Static<typeof MarkdownSettingsSchema>["mermaid"]>;
export interface MarkdownSettings extends Static<typeof MarkdownSettingsSchema> {}
export interface WarningSettings extends Static<typeof WarningSettingsSchema> {}
export type CodemodeMode = Static<typeof CodemodeModeSchema>;
export interface CodemodeSettings extends Static<typeof CodemodeSettingsSchema> {}
export interface WebSearchSettings extends Static<typeof WebSearchSettingsSchema> {}
export interface PermissionsSettings extends Static<typeof PermissionsSettingsSchema> {}
export interface AgentsSettings extends Static<typeof AgentsSettingsSchema> {}
export type DefaultProjectTrust = NonNullable<SettingsInput["defaultProjectTrust"]>;
export type QuietStartup = NonNullable<SettingsInput["quietStartup"]>;
export type TransportSetting = NonNullable<SettingsInput["transport"]>;
export type SessionShareDestination = NonNullable<SettingsInput["sessionShareDestination"]>;
export type PackageSource = Static<typeof PackageSourceSchema>;
export type FullscreenExitOutput = NonNullable<SettingsInput["fullscreenExitOutput"]>;
export type TuiMode = NonNullable<SettingsInput["tuiMode"]>;
export type CacheWarmingMode = NonNullable<SettingsInput["cacheWarming"]>;
export type SandboxMode = Static<typeof SandboxModeSchema>;
export type WindowsSandboxBackend = Static<typeof WindowsSandboxBackendSchema>;
export interface Settings extends Omit<SettingsInput, "queueMode" | "retry" | "skills" | "websockets"> {
	retry?: RetrySettings;
	skills?: string[];
}
