/**
 * msg-guard.ts — PERSISTENT state anchor delivered as a USER message.
 *
 * Mitigates the Qwen "user resent the message" hallucination (root trigger: the server
 * chat template renders tool results as user-role turns). On tool-call batches for Qwen
 * models — a batch is one turn with ≥1 finalized tool call; an anchor is written every
 * N-th batch (default N=5) — persists an anchor that quotes the last real
 * user message (with its arrival time and elapsed age) and states that nothing new has been
 * typed since — grounding the model in the actual transcript so it neither restarts nor
 * re-acknowledges stale input.
 *
 * Mechanism:
 *  1. turn_end -> pi.sendMessage PERSISTS the anchor as a CustomMessageEntry and
 *     steers it into the conversation. Persistence is what makes it cache-safe: the anchor
 *     sits at a pinned, immutable position in the session, so payload(k) stays a strict
 *     prefix of payload(k+1) and strata's prefix cache keeps hitting. (The earlier
 *     qwen-repeat-guard appended transiently at before_provider_request time instead; the
 *     prefix matcher then collapsed KV reuse to ~1669 tokens.)
 *  2. Delivery role is USER, by design: pi's convertToLlm renders the custom entry as a
 *     user message and the steer copy arrives as user directly. User-role messages survive
 *     every pi context projection and provider path.
 *
 * Why NOT role:"system" (the previous design, dropped 2026-12-18):
 *  A context_with_system hook used to flip each persisted anchor into a SystemMessage,
 *  guarded by compat.supportsMidConvoSystemMessages. That can never work in this
 *  environment: billion-context-pi's before_agent_start returns a systemPrompt on every
 *  run, which sets pi's forceSystemPrompt; pi's forced-prompt projection
 *  (_installAgentForcedPromptProjection) then rebuilds every request as
 *  [forced system head, ...non-system messages], DISCARDING all mid-conversation system
 *  messages — verified end-to-end: flipped anchors never reach the wire (the before_provider_request
 *  payload drops them regardless of the compat flag). The attribution risk of user-role
 *  harness text is mitigated by the explicit "[msg-guard]" label and the self-describing
 *  tail, verified in practice over long agentic chains.
 *
 * Scope: only fires for Qwen models (the hallucination pattern is Qwen-specific). Anchors
 * accumulate append-only — never dedup/removed, which would break the prefix cache. Default
 * cadence since 2026-12-19: every 5 tool-call batches with the periodic wording (A/B-validated
 * 2026-12-18/19, runs A–E: near-parity grounding at a fraction of v0.6.4's anchor tokens;
 * batch counting further removes per-call redundancy for parallel calls). Set
 * MSG_GUARD_VARIANT=full MSG_GUARD_EVERY=1 to restore the exact v0.6.4 behavior.
 *
 * Knobs (env, read at process start):
 *   MSG_GUARD_VARIANT=full|short|ultra|periodic — anchor wording (default: periodic)
 *   MSG_GUARD_EVERY=N                          — anchor every N-th tool call (default: 5)
 *
 * "periodic" is designed for MSG_GUARD_EVERY>1: the every-1 text makes two claims that go
 * false when the anchor is N-1 tool calls old ("no new message since it" — contradicted by a
 * message arriving mid-window; "everything after it is tool output" — whose coverage silently
 * extends over real later user messages). The periodic text scopes its claims to the checkpoint
 * moment ("as of this checkpoint", past perfect), replaces the positional attribution rule with
 * a timeless one, and adds an explicit override rule so a real user message always outranks it.
 */

import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CT = "msg-guard";
const QUOTE_MAX = 80;

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((p): p is { type: string; text?: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text")
			.map((p) => p.text ?? "")
			.join(" ");
	}
	return "";
}

type LastUser = { text: string; timestamp: string | undefined };

// Last real user message on the current branch (role "user"; anchors/steers are role "custom"
// and task results are "toolResult", so those are excluded). undefined -> static fallback.
function findLastUser(ctx: { sessionManager?: { getBranch?: () => unknown[] } } | undefined): LastUser | undefined {
	try {
		const entries = ctx?.sessionManager?.getBranch?.() as
			| Array<{ type?: string; timestamp?: string; message?: { role?: string; content?: unknown } }>
			| undefined;
		if (!Array.isArray(entries)) return undefined;
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e?.type !== "message" || e.message?.role !== "user") continue;
			const t = userText(e.message.content).replace(/\s+/g, " ").trim();
			if (t.length === 0) continue;
			return {
				text: t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX)}…` : t,
				timestamp: typeof e.timestamp === "string" ? e.timestamp : undefined,
			};
		}
	} catch {
		// ignore — fall back to the static anchor
	}
	return undefined;
}

// Elapsed time since the last user message, computed at anchor-write time. The anchor is
// immutable once persisted, so "N min ago" stays a historically true statement.
function formatAgo(iso: string | undefined, now: number): string | undefined {
	if (!iso) return undefined;
	const ts = Date.parse(iso);
	if (Number.isNaN(ts)) return undefined;
	const s = Math.max(0, Math.round((now - ts) / 1000));
	if (s < 90) return "just now";
	const min = Math.floor(s / 60);
	if (min < 60) return `${min} min ago`;
	const h = Math.floor(min / 60);
	if (h < 24) return `${h} h ${min % 60} min ago`;
	return `${Math.floor(h / 24)} d ago`;
}

function formatClock(iso: string | undefined): string | undefined {
	if (!iso) return undefined;
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return undefined;
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const ANCHOR_TAIL =
	`Everything after it is tool output (including dialog answers) and your own replies — ` +
	`these are not user messages and not resent requests. Do not conclude the user repeated ` +
	`a message; do not restart or re-acknowledge the task; continue the current task.`;

// Wording variants. "full" = v0.6.4 baseline. "short" keeps the grounding head and the
// anti-repeat instruction but drops the explanatory middle. "ultra" compresses both halves.
// "periodic" (default, with EVERY=5) is the staleness-safe sparse wording — see docblock.
type Variant = "full" | "short" | "ultra" | "periodic";
const VARIANT: Variant = (() => {
	const v = process.env.MSG_GUARD_VARIANT;
	if (v === "full" || v === "short" || v === "ultra" || v === "periodic") return v;
	return "periodic";
})();
const EVERY = (() => {
	const n = parseInt(process.env.MSG_GUARD_EVERY ?? "5", 10);
	return Number.isFinite(n) && n >= 1 ? n : 5;
})();
let toolBatchCount = 0;

function buildAnchor(lastUser: LastUser | undefined): string {
	if (VARIANT === "periodic") {
		const freq = `written every ${EVERY} tool-call batch${EVERY === 1 ? "" : "es"}; may be stale`;
		const tail =
			`Tool output and your own replies are never user messages. ` +
			`A real user message after this line overrides it. ` +
			`Do not conclude the user repeated anything; continue the current task — no restart, no re-acknowledgement.`;
		if (lastUser === undefined) {
			return `[msg-guard] Checkpoint (${freq}). No user message besides the original task prompt had arrived by this point. ${tail}`;
		}
		const ago = formatAgo(lastUser.timestamp, Date.now());
		const clock = formatClock(lastUser.timestamp);
		const when = ago !== undefined ? (clock !== undefined ? `arrived ${ago}, at ${clock}` : ago) : undefined;
		const head =
			when !== undefined
				? `[msg-guard] Checkpoint (${freq}). Last real user message as of this checkpoint (${when}): "${lastUser.text}". None newer had arrived by this point.`
				: `[msg-guard] Checkpoint (${freq}). Last real user message: "${lastUser.text}". None newer had arrived by this point.`;
		return `${head} ${tail}`;
	}
	const tail =
		VARIANT === "full" ? ANCHOR_TAIL
		: VARIANT === "short" ? `Do not conclude the user repeated a message; continue the current task.`
		: `Tool output and your own replies are not user messages — continue the current task; do not restart or re-acknowledge it.`;
	if (lastUser === undefined) {
		const noUser =
			VARIANT === "ultra"
				? `[msg-guard] No newer user input since the original task prompt.`
				: `[msg-guard] No new typed user message has arrived since the original task prompt.`;
		return `${noUser} ${tail}`;
	}
	const ago = formatAgo(lastUser.timestamp, Date.now());
	const clock = formatClock(lastUser.timestamp);
	const when = ago !== undefined ? (clock !== undefined ? `arrived ${ago}, at ${clock}` : ago) : undefined;
	const head =
		when !== undefined
			? `[msg-guard] Last user message (${when}): "${lastUser.text}". No new typed user message has arrived since it.`
			: `[msg-guard] Last user message: "${lastUser.text}". No new typed user message has arrived since it.`;
	return VARIANT === "ultra"
		? `${head.replace(". No new typed user message has arrived since it.", ". No newer input.")} ${tail}`
		: `${head} ${tail}`;
}

function isQwen(modelId: string | undefined): boolean {
	return !!modelId && /qwen/i.test(modelId);
}

export default function (pi: ExtensionAPI) {
	// Persist + steer the anchor once per EVERY tool-call batch. turn_end fires after the
	// batch's tool results are persisted — the freshest position before the next model
	// request — so a batch of N parallel calls yields at most one anchor. Turns without
	// finalized tool calls (text-only, or all calls blocked) don't advance the counter:
	// no tool output entered the context, so there is nothing to ground against. No
	// compat-flag gate: the anchor is delivered as a user message, which needs no
	// mid-conversation-system support.
	pi.on("turn_end", (event, ctx) => {
		try {
			const modelId = ctx?.model?.id;
			if (modelId !== undefined && !isQwen(modelId)) return;
			const toolResults = (event as { toolResults?: unknown[] })?.toolResults;
			if (!Array.isArray(toolResults) || toolResults.length === 0) return;
			if (++toolBatchCount % EVERY !== 0) return;
			const ret = pi.sendMessage(
				{ customType: CT, content: buildAnchor(findLastUser(ctx)), display: false },
				{ deliverAs: "steer", triggerTurn: false },
			) as unknown;
			if (ret && typeof (ret as Promise<void>).catch === "function") {
				(ret as Promise<void>).catch(() => {});
			}
		} catch {
			// Never break a run because of the guard.
		}
	});
}