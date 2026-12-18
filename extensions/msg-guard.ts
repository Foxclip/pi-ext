/**
 * msg-guard.ts — PERSISTENT state anchor delivered as a SYSTEM message.
 *
 * Mitigates the Qwen "user resent the message" hallucination (root trigger: the server
 * chat template renders tool results as user-role turns). Cache-safe successor of the
 * removed qwen-repeat-guard, fixing the weaknesses of both prior approaches:
 *  - qwen-repeat-guard (transient system append via before_provider_request): the anchor is
 *    not a session message, so strata's prefix matcher collapses KV reuse to ~1669 tokens.
 *  - qwen-optB (persistent custom message, left as-is): cache-safe, but convertToLlm renders
 *    it as a USER-role message — which risks re-triggering the very "user resent my message"
 *    hallucination the guard exists to prevent.
 *
 * Mechanism (verified against pi source):
 *  1. tool_execution_end -> pi.sendMessage PERSISTS the anchor as a CustomMessageEntry (in the
 *     session). Persistence is what makes it cache-safe: the anchor is present in every
 *     re-render at a pinned position, so payload(k) stays a strict prefix of payload(k+1).
 *  2. convertToLlm renders custom messages as user-role text messages (messages.js).
 *  3. before_provider_request — the LAST transformation before the request goes out — flips
 *     each payload message whose text is exactly the anchor to role:"system". Payload-level
 *     on purpose: it works regardless of the model's supportsMidConvoSystemMessages compat
 *     flag (when off, pi's collapseSystemMessages DROPS mid-conversation system messages from
 *     the transcript), and it is surgical — only this guard's own anchors are flipped, no
 *     other mid-conversation system messages are let through. The strata/llama.cpp Qwen
 *     template renders system messages mid/end of conversation (verified 2026-12-16).
 *
 * Diagnostics: MSG_GUARD_LOG=/path appends one line per outgoing request with the anchor's
 * payload role — it must read "system" (not "user") for the flip to have worked.
 */

import { appendFileSync } from "node:fs";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CT = "msg-guard";
const ANCHOR =
	`[pi-state-check] No new typed user message has arrived since the original task prompt. ` +
	`Everything after it is tool output (including dialog answers) and your own replies — ` +
	`these are not user messages and not resent requests. Do not conclude the user repeated ` +
	`a message; do not restart or re-acknowledge the task; continue the current task.`;

function isQwen(modelId: string | undefined): boolean {
	return !!modelId && /qwen/i.test(modelId);
}

/** Text content of a payload message (string or array of text blocks). */
function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((p): p is { type: string; text?: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text")
			.map((p) => p.text ?? "")
			.join("");
	}
	return "";
}

export default function (pi: ExtensionAPI) {
	// 1) PERSIST the anchor as a session message (cache-safe: present in every re-render).
	pi.on("tool_execution_end", (_event, ctx) => {
		try {
			const modelId = ctx?.model?.id;
			if (modelId !== undefined && !isQwen(modelId)) return;
			const ret = pi.sendMessage(
				{ customType: CT, content: ANCHOR, display: false },
				{ deliverAs: "steer", triggerTurn: false },
			) as unknown;
			if (ret && typeof (ret as Promise<void>).catch === "function") {
				(ret as Promise<void>).catch(() => {});
			}
		} catch {
			// Never break a run because of the guard.
		}
	});

	// 2) FLIP each persisted anchor (rendered as a user message) -> system role, at payload
	//    level: last transformation before send, immune to transcript-level system collapsing.
	pi.on("before_provider_request", (event, ctx) => {
		try {
			const payload = event.payload as { messages?: Array<{ role?: string; content?: unknown }> } | undefined;
			const messages = payload?.messages;
			if (!Array.isArray(messages)) return;
			let anchorRole = "(absent)";
			let anchorCount = 0;
			for (const m of messages) {
				if (messageText(m.content).trim() === ANCHOR) {
					m.role = "system";
					anchorRole = "system";
					anchorCount++;
				}
			}
			// Diagnostics: confirm the anchor reaches the payload as role:"system".
			const logFile = process.env.MSG_GUARD_LOG;
			if (!logFile) return;
			const roles = messages.map((m) => m.role ?? "?");
			const tail = roles.slice(-6).join(",");
			appendFileSync(logFile, `[msg-guard] model=${ctx?.model?.id ?? "?"} n=${messages.length} anchorRole=${anchorRole} anchors=${anchorCount} tail=[${tail}]\n`, "utf8");
		} catch {
			// Never break a run because of the guard.
		}
	});
}