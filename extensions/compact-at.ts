/**
 * compact-at — percent-of-window compaction triggers for pi, with per-model targets.
 *
 * WHY THIS EXISTS
 * ---------------
 * Pi's native auto-compaction trigger is:
 *
 *     contextTokens > contextWindow - compaction.reserveTokens
 *
 * `reserveTokens` is a single global number (settings-manager.js:518), expressed as
 * distance from the ceiling. That cannot express "compact at 30%" across models whose
 * windows differ by 5x. Setting reserveTokens=700000 to get a 300k trigger on a 1M
 * model makes `contextWindow - reserveTokens` negative on a 200k model, so
 * shouldCompact() returns true unconditionally and you summarize after every turn.
 *
 * This extension triggers on PERCENT of the active model's window, with optional
 * per-model overrides. Pi's native trigger stays configured as a backstop; this fires
 * first.
 *
 * Uses only documented API: turn_end / session_compact / model_select events,
 * ctx.getContextUsage() ({ tokens, contextWindow, percent }), ctx.model, ctx.compact(),
 * ctx.ui.notify().
 *
 * CONFIG: ~/.pi/agent/compact-at.json
 *   { "default": 35, "models": { "anthropic/claude-haiku-4-5": 60 } }
 *
 * Precedence: per-model override > PI_COMPACT_AT_PERCENT > file default > built-in 35.
 * The gap guard (MIN_GAP_POINTS) is then applied on top of whatever that resolves to.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	ContextUsage,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Fallback when nothing else is configured. */
const DEFAULT_TARGET_PERCENT = 35;

/**
 * Never compact below this absolute token count, whatever the percentage says.
 * Protects small-window models from compacting a session that is still trivial.
 */
const MIN_TOKENS_FLOOR = 25_000;

/** Minimum turns between automatic compactions. Guards against sawtooth thrash. */
const COOLDOWN_TURNS = 3;

/**
 * Minimum gap (percentage points) required between where a compaction LANDS and the
 * trigger point.
 *
 * keepRecentTokens is an absolute token count, so as a share of the window it grows as
 * the window shrinks: 60k is 6% of a 1M window but 30% of a 200k one. Without this
 * floor, a small-window model compacts down to just under its own trigger and re-crosses
 * it within a couple of turns.
 */
const MIN_GAP_POINTS = 15;

const ENV_KEY = "PI_COMPACT_AT_PERCENT";
const CONFIG_PATH = join(homedir(), ".pi", "agent", "compact-at.json");
const SETTINGS_PATH = join(homedir(), ".pi", "agent", "settings.json");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface CompactAtConfig {
	/** Applies to every model without an explicit entry. */
	default?: number;
	/** Keyed by `provider/id`, e.g. "anthropic/claude-haiku-4-5". */
	models: Record<string, number>;
}

function clampPercent(n: number): number {
	if (!Number.isFinite(n)) return DEFAULT_TARGET_PERCENT;
	return Math.min(95, Math.max(5, Math.round(n)));
}

function envTarget(): number | undefined {
	const raw = process.env[ENV_KEY];
	if (raw === undefined || raw.trim() === "") return undefined;
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isNaN(parsed) ? undefined : clampPercent(parsed);
}

function loadConfig(): CompactAtConfig {
	try {
		const parsed: unknown = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return { models: {} };

		const raw = parsed as { default?: unknown; models?: unknown };
		const models: Record<string, number> = {};
		if (typeof raw.models === "object" && raw.models !== null) {
			for (const [key, value] of Object.entries(raw.models)) {
				if (typeof value === "number" && Number.isFinite(value)) {
					models[key] = clampPercent(value);
				}
			}
		}
		return {
			default:
				typeof raw.default === "number" ? clampPercent(raw.default) : undefined,
			models,
		};
	} catch {
		// Missing or malformed config is not an error; fall back to defaults.
		return { models: {} };
	}
}

/** Persist config. Returns an error message on failure, undefined on success. */
function saveConfig(config: CompactAtConfig): string | undefined {
	try {
		writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * Read compaction.keepRecentTokens from pi settings so reports and the gap guard know
 * where a compaction will actually land. Advisory only — never throws.
 */
function readKeepRecentTokens(): number {
	const fallback = 20_000; // pi's documented default
	try {
		const value = JSON.parse(readFileSync(SETTINGS_PATH, "utf8"))?.compaction
			?.keepRecentTokens;
		return typeof value === "number" && value > 0 ? value : fallback;
	} catch {
		return fallback;
	}
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

type ModelLike = { provider: string; id: string } | undefined;

function modelKey(model: ModelLike): string | undefined {
	if (!model) return undefined;
	return `${model.provider}/${model.id}`;
}

/** Words that cannot be used as a model name because the grammar claims them. */
const RESERVED_WORDS = new Set(["default", "clear", "list", "all"]);

interface KeyLookup {
	key?: string;
	/** Set when resolution failed; ready to show the user. */
	error?: string;
}

/**
 * Candidate models for name resolution: the session-scoped set first (what `/model`
 * cycles through), then the wider available catalogue.
 *
 * pi's own `findExactModelReferenceMatch` does this but is not exported from the package
 * root, so resolution is reimplemented here to avoid depending on a deep dist path.
 */
function candidateModels(
	ctx: CommandCtx,
): { provider: string; id: string; name?: string }[] {
	const scoped = ctx.scopedModels.map((entry) => entry.model);
	let available: { provider: string; id: string; name?: string }[] = [];
	try {
		available = ctx.modelRegistry.getAvailable();
	} catch {
		available = [];
	}
	const seen = new Set<string>();
	const out: { provider: string; id: string; name?: string }[] = [];
	for (const model of [...scoped, ...available]) {
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(model);
	}
	return out;
}

/**
 * Resolve a user-typed model reference to a canonical `provider/id` key.
 *
 * Accepts a canonical `provider/id`, a bare model id, or a unique case-insensitive
 * substring of either (or of the display name). Ambiguous matches are rejected with the
 * candidate list rather than guessing. A reference containing "/" that matches nothing is
 * accepted verbatim, so a target can be set for a model that is not currently configured.
 */
function resolveModelReference(input: string, ctx: CommandCtx): KeyLookup {
	const needle = input.trim().toLowerCase();
	if (needle === "") return { error: "Empty model reference." };
	if (RESERVED_WORDS.has(needle)) {
		return {
			error: `"${needle}" is a reserved word, not a model reference.\n${USAGE}`,
		};
	}

	const models = candidateModels(ctx);
	const keyOf = (m: { provider: string; id: string }) =>
		`${m.provider}/${m.id}`;

	const exactKey = models.find((m) => keyOf(m).toLowerCase() === needle);
	if (exactKey) return { key: keyOf(exactKey) };

	const exactId = models.filter((m) => m.id.toLowerCase() === needle);
	if (exactId.length === 1) return { key: keyOf(exactId[0]) };
	if (exactId.length > 1) {
		return {
			error: `"${input}" matches ${exactId.length} providers:\n${exactId.map((m) => `  ${keyOf(m)}`).join("\n")}\nUse the full provider/id form.`,
		};
	}

	const partial = models.filter(
		(m) =>
			keyOf(m).toLowerCase().includes(needle) ||
			m.id.toLowerCase().includes(needle) ||
			(m.name ?? "").toLowerCase().includes(needle),
	);
	if (partial.length === 1) return { key: keyOf(partial[0]) };
	if (partial.length > 1) {
		const shown = partial.slice(0, 8).map((m) => `  ${keyOf(m)}`);
		if (partial.length > shown.length)
			shown.push(`  ... ${partial.length - shown.length} more`);
		return {
			error: `"${input}" is ambiguous:\n${shown.join("\n")}\nBe more specific.`,
		};
	}

	// Unknown but well-formed: allow pre-configuring a model that is not installed here.
	if (input.includes("/")) return { key: input.trim() };

	return {
		error: `No model matches "${input}". Use /compact-at list, or pass a full provider/id.`,
	};
}

interface Resolved {
	/** Target before the gap guard. */
	configured: number;
	/** Where the target came from, for the status report. */
	source: "model" | "env" | "default" | "built-in";
}

function resolveConfigured(
	config: CompactAtConfig,
	key: string | undefined,
): Resolved {
	if (key !== undefined && key in config.models) {
		return { configured: config.models[key], source: "model" };
	}
	const fromEnv = envTarget();
	if (fromEnv !== undefined) return { configured: fromEnv, source: "env" };
	if (config.default !== undefined) {
		return { configured: config.default, source: "default" };
	}
	return { configured: DEFAULT_TARGET_PERCENT, source: "built-in" };
}

/**
 * Raise the configured target when needed so a compaction cannot land within
 * MIN_GAP_POINTS of the trigger.
 */
function effectiveTarget(
	configured: number,
	contextWindow: number,
	keepRecent: number,
): number {
	if (contextWindow <= 0) return configured;
	const landPercent = (keepRecent / contextWindow) * 100;
	return clampPercent(Math.max(configured, landPercent + MIN_GAP_POINTS));
}

function fmt(n: number): string {
	return n.toLocaleString("en-US");
}

function resolvePercent(
	tokens: number,
	contextWindow: number,
	reported: number | null,
): number {
	return reported ?? (contextWindow > 0 ? (tokens / contextWindow) * 100 : 0);
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function buildStatusReport(
	usage: ContextUsage | undefined,
	config: CompactAtConfig,
	key: string | undefined,
): string {
	const { configured, source } = resolveConfigured(config, key);
	const lines: string[] = [
		`Model:       ${key ?? "(unknown)"}`,
		`Target:      ${configured}% (from ${source})`,
	];

	if (!usage || usage.contextWindow <= 0) {
		lines.push("Context usage unavailable for the active model.");
	} else {
		const window = usage.contextWindow;
		const keepRecent = readKeepRecentTokens();
		const target = effectiveTarget(configured, window, keepRecent);
		const landPercent = (keepRecent / window) * 100;

		lines.push(`Window:      ${fmt(window)} tokens`);
		lines.push(
			usage.tokens === null
				? "Current:     unknown (just compacted)"
				: `Current:     ${fmt(usage.tokens)} (${resolvePercent(usage.tokens, window, usage.percent).toFixed(1)}%)`,
		);
		lines.push(`Effective:   ${target}%`);
		lines.push(
			`Triggers at: ${fmt(Math.floor((window * target) / 100))} tokens`,
		);
		lines.push(
			`Lands near:  ${fmt(keepRecent)} (${landPercent.toFixed(1)}%) + summary — gap ${(target - landPercent).toFixed(1)}pp`,
		);

		if (target > configured) {
			lines.push("");
			lines.push(
				`Raised ${configured}% -> ${target}% to keep a ${MIN_GAP_POINTS}pp gap: keepRecentTokens ` +
					`(${fmt(keepRecent)}) is ${landPercent.toFixed(1)}% of this window.`,
			);
		}
	}

	lines.push("");
	lines.push(
		`Floor ${fmt(MIN_TOKENS_FLOOR)} tokens · cooldown ${COOLDOWN_TURNS} turns`,
	);
	lines.push("/compact-at <pct> · default <pct> · clear [all] · list");

	return lines.join("\n");
}

function buildListReport(
	config: CompactAtConfig,
	key: string | undefined,
): string {
	const fromEnv = envTarget();
	const lines: string[] = [
		`Default: ${config.default ?? DEFAULT_TARGET_PERCENT}%${config.default === undefined ? " (built-in)" : ""}`,
	];
	if (fromEnv !== undefined) {
		lines.push(
			`${ENV_KEY}: ${fromEnv}% (overrides default, not per-model entries)`,
		);
	}

	const entries = Object.entries(config.models).sort(([a], [b]) =>
		a.localeCompare(b),
	);
	lines.push("");
	if (entries.length === 0) {
		lines.push("No per-model overrides.");
	} else {
		lines.push("Per-model overrides:");
		for (const [modelId, percent] of entries) {
			lines.push(`  ${modelId === key ? "*" : " "} ${modelId}  ${percent}%`);
		}
		if (key !== undefined && key in config.models) lines.push("");
		lines.push("* = active model");
	}
	lines.push("");
	lines.push(`Config: ${CONFIG_PATH}`);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/** Mutable state shared by the event handlers and the slash command. */
interface RunState {
	config: CompactAtConfig;
	inFlight: boolean;
	turnsSince: number;
}

type CommandCtx = ExtensionCommandContext;

/** Persist config and report the outcome. */
function persist(ctx: CommandCtx, state: RunState, message: string): void {
	const failure = saveConfig(state.config);
	ctx.ui.notify(
		failure === undefined
			? message
			: `${message}\nWARNING: not saved — ${failure}`,
		failure === undefined ? "info" : "error",
	);
}

function parsePercent(raw: string): number | undefined {
	const parsed = Number.parseInt(raw.replace(/%$/, ""), 10);
	return Number.isNaN(parsed) ? undefined : clampPercent(parsed);
}

const USAGE =
	"Usage: /compact-at [<pct> | <model> <pct> | default <pct> | clear [all|<model>] | list]";

/**
 * Structurally matches `AutocompleteItem` from @earendil-works/pi-tui. Declared locally so
 * a loose extension file does not need to resolve that package.
 */
interface Completion {
	value: string;
	label: string;
	description?: string;
}

/** First-token completions: keywords plus every model key we know about. */
function buildCompletions(
	prefix: string,
	state: RunState,
): Completion[] | null {
	const needle = prefix.toLowerCase();
	const items: Completion[] = [
		{
			value: "default",
			label: "default",
			description: "Set the fallback target",
		},
		{
			value: "list",
			label: "list",
			description: "Show default and all overrides",
		},
		{ value: "clear", label: "clear", description: "Remove an override" },
	];

	for (const key of Object.keys(state.config.models).sort((a, b) =>
		a.localeCompare(b),
	)) {
		items.push({
			value: key,
			label: key,
			description: `override: ${state.config.models[key]}%`,
		});
	}

	const filtered = items.filter((item) =>
		item.value.toLowerCase().includes(needle),
	);
	return filtered.length > 0 ? filtered : null;
}

function handleClear(
	ctx: CommandCtx,
	state: RunState,
	activeKey: string | undefined,
	reference: string | undefined,
): void {
	if (reference === "all") {
		state.config = { default: state.config.default, models: {} };
		persist(ctx, state, "Cleared all per-model overrides.");
		return;
	}

	let key = activeKey;
	if (reference !== undefined) {
		const lookup = resolveModelReference(reference, ctx);
		if (lookup.key === undefined) {
			ctx.ui.notify(
				lookup.error ?? `Could not resolve "${reference}".`,
				"error",
			);
			return;
		}
		key = lookup.key;
	}

	if (key === undefined) {
		ctx.ui.notify(
			"No active model to clear. Name one: /compact-at clear <model>.",
			"error",
		);
		return;
	}
	if (!(key in state.config.models)) {
		ctx.ui.notify(`No override set for ${key}.`, "info");
		return;
	}
	const { [key]: _removed, ...rest } = state.config.models;
	state.config = { default: state.config.default, models: rest };
	persist(ctx, state, `Cleared override for ${key}.`);
}

function handleSetDefault(
	ctx: CommandCtx,
	state: RunState,
	raw: string | undefined,
): void {
	const percent = raw === undefined ? undefined : parsePercent(raw);
	if (percent === undefined) {
		ctx.ui.notify("Usage: /compact-at default <percent>", "error");
		return;
	}
	state.config = { ...state.config, default: percent };
	persist(
		ctx,
		state,
		`Default target set to ${percent}% (models without an override).`,
	);
}

function handleSetModel(
	ctx: CommandCtx,
	state: RunState,
	key: string | undefined,
	raw: string,
): void {
	const percent = parsePercent(raw);
	if (percent === undefined) {
		ctx.ui.notify(`Unrecognized: "${raw}"\n${USAGE}`, "error");
		return;
	}
	if (key === undefined) {
		ctx.ui.notify(
			"No active model — name one explicitly: /compact-at <model> <percent>.",
			"error",
		);
		return;
	}
	state.config = {
		...state.config,
		models: { ...state.config.models, [key]: percent },
	};
	persist(ctx, state, `Target for ${key} set to ${percent}%.`);
}

/** `/compact-at <model> <percent>` — set a target without switching models. */
function handleSetNamedModel(
	ctx: CommandCtx,
	state: RunState,
	reference: string,
	raw: string,
): void {
	const percent = parsePercent(raw);
	if (percent === undefined) {
		ctx.ui.notify(`"${raw}" is not a percent.\n${USAGE}`, "error");
		return;
	}
	const lookup = resolveModelReference(reference, ctx);
	if (lookup.key === undefined) {
		ctx.ui.notify(lookup.error ?? `Could not resolve "${reference}".`, "error");
		return;
	}
	state.config = {
		...state.config,
		models: { ...state.config.models, [lookup.key]: percent },
	};
	const note =
		lookup.key.toLowerCase() === reference.trim().toLowerCase()
			? ""
			: ` (matched "${reference}")`;
	persist(ctx, state, `Target for ${lookup.key} set to ${percent}%${note}.`);
}

function runCommand(args: string, ctx: CommandCtx, state: RunState): void {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	const key = modelKey(ctx.model);

	if (parts.length === 0) {
		ctx.ui.notify(
			buildStatusReport(ctx.getContextUsage(), state.config, key),
			"info",
		);
		return;
	}

	const [head, tail] = parts;
	if (head === "list") {
		ctx.ui.notify(buildListReport(state.config, key), "info");
		return;
	}
	if (head === "clear") {
		handleClear(ctx, state, key, tail);
		return;
	}
	if (head === "default") {
		handleSetDefault(ctx, state, tail);
		return;
	}
	// Two tokens and the first is not a keyword: treat it as a model reference.
	if (tail !== undefined) {
		handleSetNamedModel(ctx, state, head, tail);
		return;
	}
	handleSetModel(ctx, state, key, head);
}

/** turn_end body: compact when the active model crosses its effective target. */
function evaluateTurn(ctx: ExtensionContext, state: RunState): void {
	if (state.turnsSince !== Number.POSITIVE_INFINITY) state.turnsSince += 1;
	if (state.inFlight) return;

	const usage = ctx.getContextUsage();
	// tokens is null immediately after a compaction, before the next LLM response.
	if (!usage || usage.tokens === null || usage.contextWindow <= 0) return;
	if (usage.tokens < MIN_TOKENS_FLOOR) return;
	if (state.turnsSince < COOLDOWN_TURNS) return;

	const percent = resolvePercent(
		usage.tokens,
		usage.contextWindow,
		usage.percent,
	);
	const { configured } = resolveConfigured(state.config, modelKey(ctx.model));
	const target = effectiveTarget(
		configured,
		usage.contextWindow,
		readKeepRecentTokens(),
	);
	if (percent <= target) return;

	state.inFlight = true;
	state.turnsSince = 0;

	if (ctx.hasUI) {
		ctx.ui.notify(
			`Compacting at ${percent.toFixed(1)}% of ${fmt(usage.contextWindow)} (target ${target}%)`,
			"info",
		);
	}

	ctx.compact({
		onComplete: () => {
			state.inFlight = false;
			if (ctx.hasUI) ctx.ui.notify("Compaction completed", "info");
		},
		onError: (error) => {
			state.inFlight = false;
			if (ctx.hasUI)
				ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
		},
	});
}

export default function (pi: ExtensionAPI) {
	const state: RunState = {
		config: loadConfig(),
		inFlight: false,
		turnsSince: Number.POSITIVE_INFINITY,
	};

	pi.on("turn_end", (_event, ctx) => {
		evaluateTurn(ctx, state);
	});

	// Reset cooldown for compactions we did not initiate (manual /compact, native
	// threshold backstop, overflow recovery).
	pi.on("session_compact", () => {
		state.turnsSince = 0;
		state.inFlight = false;
	});

	// A new model means a different window, so turns counted against the previous budget
	// no longer mean anything. Let the next turn evaluate the new target freely.
	pi.on("model_select", () => {
		state.turnsSince = Number.POSITIVE_INFINITY;
	});

	pi.registerCommand("compact-at", {
		description:
			"Show or set the per-model percent-of-window compaction trigger",
		getArgumentCompletions: (prefix: string): Completion[] | null => {
			// Only the first token is completable; after a space the user is typing a
			// percent, which has nothing useful to suggest.
			if (/\s/.test(prefix)) return null;
			return buildCompletions(prefix, state);
		},
		// eslint-disable-next-line @typescript-eslint/require-await -- handler must return Promise<void>
		handler: async (args: string, ctx: CommandCtx) => {
			runCommand(args, ctx, state);
		},
	});
}
