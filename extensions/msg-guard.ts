/**
 * msg-guard.ts — PERSISTENT state anchor delivered as a SYSTEM message.
 *
 * Mitigates the Qwen "user resent the message" hallucination (root trigger: the server
 * chat template renders tool results as user-role turns). Cache-safe successor of the
 * removed qwen-repeat-guard, fixing the weaknesses of both prior approaches:
 *  - qwen-repeat-guard (transient system append via before_provider_request): the anchor is
 *    not a session message, so strata's prefix matcher collapses KV reuse to ~1669 tokens.
 *  - qwen-optB (persistent custom message): cache-safe, but convertToLlm renders it as a
 *    USER-role message — which risks re-triggering the very "user resent my message"
 *    hallucination the guard exists to prevent.
 *
 * Mechanism (verified against pi source):
 *  1. tool_execution_end -> pi.sendMessage PERSISTS the anchor as a CustomMessageEntry (in the
 *     session). Persistence is what makes it cache-safe: the anchor is present in every
 *     re-render at a pinned position, so payload(k) stays a strict prefix of payload(k+1).
 *     The anchor quotes the last real user message (whitespace-collapsed, <=80 chars) to ground
 *     the model in the actual transcript; falls back to the static text when none is found.
 *  2. context_with_system runs on the AgentMessage[] transcript BEFORE convertToLlm, while
 *     customType is still present (runner.js emitContext -> sdk transformContext). This handler
 *     flips each persisted custom anchor into a real SystemMessage. convertToLlm then passes
 *     role:"system" through untouched (messages.js). SystemMessage explicitly supports
 *     non-leading positions ("later, additional instructions" — pi-ai types.d.ts).
 *
 * Prerequisite: the active provider's compat block in ~/.pi/agent/models.json must set
 * "supportsMidConvoSystemMessages": true for Qwen models. Without it pi folds mid-conversation
 * system messages into the leading system prompt — the anchor loses its pinned position and
 * prefix-cache reuse collapses to ~0. The flag is consumed deep inside the provider stream
 * (getCompat -> resolveTranscript), so the extension cannot set it at runtime; instead the
 * guard REFUSES TO OPERATE without it: no anchor is persisted, anchors already persisted in
 * the session are stripped from the transcript (never flipped — unflipped custom anchors
 * would render as user-role messages, the very hallucination trigger), and ctx.ui.notify
 * warns at session_start / model_select.
 *
 * Diagnostics: MSG_GUARD_LOG=/path appends one line per outgoing request with the anchor's
 * payload role — it must read "system" (not "user") for the flip to have worked.
 */

import { appendFileSync } from "node:fs";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CT = "msg-guard";
const LEGACY_CT = "qwen-optB-sys"; // anchors persisted under the old name, before the rename
// Anchors persisted before the [msg-guard] prefix change carry "[pi-state-check]"; the flip
// matches on customType, so old and new anchors both keep working.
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

// Last real user message on the current branch (role "user"; anchors/steers are role "custom"
// and task results are "toolResult", so those are excluded). undefined -> static fallback.
function findLastUserText(ctx: { sessionManager?: { getBranch?: () => unknown[] } } | undefined): string | undefined {
	try {
		const entries = ctx?.sessionManager?.getBranch?.() as
			| Array<{ type?: string; message?: { role?: string; content?: unknown } }>
			| undefined;
		if (!Array.isArray(entries)) return undefined;
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e?.type !== "message" || e.message?.role !== "user") continue;
			const t = userText(e.message.content).replace(/\s+/g, " ").trim();
			if (t.length === 0) continue;
			return t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX)}…` : t;
		}
	} catch {
		// ignore — fall back to the static anchor
	}
	return undefined;
}

const ANCHOR_TAIL =
	`Everything after it is tool output (including dialog answers) and your own replies — ` +
	`these are not user messages and not resent requests. Do not conclude the user repeated ` +
	`a message; do not restart or re-acknowledge the task; continue the current task.`;

function buildAnchor(lastUserText: string | undefined): string {
	return lastUserText !== undefined
		? `[msg-guard] Last user message: "${lastUserText}". No new typed user message has arrived since it. ${ANCHOR_TAIL}`
		: `[msg-guard] No new typed user message has arrived since the original task prompt. ${ANCHOR_TAIL}`;
}

type ModelLike = { id?: string; provider?: string; compat?: { supportsMidConvoSystemMessages?: boolean } };

const FLAG_WARN =
	`msg-guard is DISABLED for this model: compat.supportsMidConvoSystemMessages is not set, so pi ` +
	`would fold the anchor into the leading system prompt (prefix-cache reuse lost). Add ` +
	`"supportsMidConvoSystemMessages": true to the provider's compat block in ~/.pi/agent/models.json to enable it.`;

function isQwen(modelId: string | undefined): boolean {
	return !!modelId && /qwen/i.test(modelId);
}

function midConvoFlagOk(model: ModelLike | undefined): boolean {
	return model?.compat?.supportsMidConvoSystemMessages === true;
}

export default function (pi: ExtensionAPI) {
	// 1) PERSIST the anchor as a session message (cache-safe: present in every re-render).
	pi.on("tool_execution_end", (_event, ctx) => {
		try {
			const modelId = ctx?.model?.id;
			if (modelId !== undefined && !isQwen(modelId)) return;
			if (!midConvoFlagOk(ctx?.model as ModelLike | undefined)) return; // refuse to operate without the flag
			const ret = pi.sendMessage(
				{ customType: CT, content: buildAnchor(findLastUserText(ctx)), display: false },
				{ deliverAs: "steer", triggerTurn: false },
			) as unknown;
			if (ret && typeof (ret as Promise<void>).catch === "function") {
				(ret as Promise<void>).catch(() => {});
			}
		} catch {
			// Never break a run because of the guard.
		}
	});

	// 2) FLIP each persisted custom anchor -> real system message, before convertToLlm runs.
	//    Without the compat flag, STRIP anchors instead: unflipped custom anchors would render
	//    as user-role messages (the hallucination trigger), and flipped ones would be folded
	//    into the leading system prompt anyway.
	pi.on("context_with_system", (event, ctx) => {
		try {
			const flip = midConvoFlagOk(ctx?.model as ModelLike | undefined);
			const messages = event.messages
				.filter((m) => !(m.role === "custom" && (m.customType === CT || m.customType === LEGACY_CT)) || flip)
				.map((m) => {
					if (flip && m.role === "custom" && (m.customType === CT || m.customType === LEGACY_CT)) {
						return {
							role: "system" as const,
							content: typeof m.content === "string" ? m.content : "",
							timestamp: m.timestamp,
						};
					}
					return m;
				});
			return { messages };
		} catch {
			return undefined; // on error, let Pi keep the original messages
		}
	});

	// 3) WARN at startup / model switch when the mid-convo-system flag is missing on a Qwen model.
	const flagWarned = new Set<string>();
	const needsFlagWarn = (model: ModelLike | undefined): boolean => {
		try {
			if (!model || !isQwen(model.id)) return false;
			if (midConvoFlagOk(model)) return false;
			const key = `${model.provider ?? "?"}/${model.id ?? "?"}`;
			if (flagWarned.has(key)) return false;
			flagWarned.add(key);
			return true;
		} catch {
			return false; // Never break a run because of the warning.
		}
	};

	pi.on("session_start", (_event, ctx) => {
		try {
			if (needsFlagWarn(ctx?.model as ModelLike | undefined)) ctx.ui.notify(FLAG_WARN, "warning");
		} catch {
			// Never break a run because of the warning.
		}
	});

	pi.on("model_select", (event, ctx) => {
		try {
			if (needsFlagWarn(event.model as ModelLike | undefined)) ctx.ui.notify(FLAG_WARN, "warning");
		} catch {
			// Never break a run because of the warning.
		}
	});

	// Diagnostics: confirm the anchor reaches the payload as role:"system".
	pi.on("before_provider_request", (event, ctx) => {
		try {
			const logFile = process.env.MSG_GUARD_LOG;
			if (!logFile) return;
			const payload = event.payload as { messages?: Array<{ role?: string; content?: unknown }> } | undefined;
			const messages = payload?.messages;
			if (!Array.isArray(messages)) return;
			let anchorRole = "(absent)";
			let anchorCount = 0;
			const roles: string[] = [];
			for (const m of messages) {
				roles.push(m.role ?? "?");
				let text = "";
				if (typeof m.content === "string") text = m.content;
				else if (Array.isArray(m.content)) {
					text = m.content
						.filter((p: unknown): p is { type: string; text?: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text")
						.map((p) => p.text ?? "")
						.join(" ");
				}
				if (text.includes("[msg-guard]") || text.includes("[pi-state-check]")) {
					anchorRole = m.role ?? "?";
					anchorCount++;
				}
			}
			const tail = roles.slice(-6).join(",");
			appendFileSync(logFile, `[msg-guard] model=${ctx?.model?.id ?? "?"} n=${messages.length} anchorRole=${anchorRole} anchors=${anchorCount} tail=[${tail}]\n`, "utf8");
		} catch {
			// ignore diagnostics failures
		}
	});
}