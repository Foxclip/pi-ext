/**
 * qwen-repeat-guard.ts
 *
 * Mitigation for the Qwen "user resent the message" hallucination.
 *
 * Observed failure (verified across 37 session transcripts on this machine):
 * during long tool chains, Qwen confabulates that a new typed user message has
 * arrived repeating the original request — fabricating refs (citing refs that
 * resolve to its own assistant messages), escalating the count per round-trip
 * (3rd → 4th → 5th → 7th). Happens with or without context compression.
 * Root trigger: the server chat template renders tool results as user-role
 * turns, so every round-trip looks like "a new user message arrived"; in
 * degraded long contexts Qwen fills in the content with the original request.
 *
 * Fix: on every tool-continuation request for a Qwen model, append a trailing
 * system message (payload-level, via before_provider_request — the last
 * transformation before the request goes out) stating the real conversation
 * state. A trailing system message mutates no existing message, so the
 * provider's prefix cache still hits through the previous tail; verified that
 * the strata/llama.cpp Qwen template renders system messages mid/end of
 * conversation (tested 2026-12-16 against 192.168.1.100:47832).
 *
 * Debug: QWEN_REPEAT_GUARD_DEBUG=1 logs to stderr; QWEN_REPEAT_GUARD_LOG=/path
 * appends to a file instead.
 */

import { appendFileSync } from "node:fs";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";

type AnyMessage = { role?: string; content?: unknown };

function isQwen(modelId: string | undefined): boolean {
	return !!modelId && /qwen/i.test(modelId);
}

/** Find the most recent typed user message in the payload; return its acp ref (if tagged) and a snippet. */
function lastTypedUser(messages: AnyMessage[]): { ref?: string; snippet: string } {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "user") continue;
		let text = "";
		if (typeof m.content === "string") text = m.content;
		else if (Array.isArray(m.content)) {
			text = m.content
				.filter((p): p is { type: string; text?: string } => !!p && typeof p === "object" && (p as any).type === "text")
				.map((p) => p.text ?? "")
				.join("\n");
		}
		if (!text.trim()) continue; // skip empty/system-injected user shells
		const refMatch = text.match(/<acp[^>]*>(m\d+)<\/acp>/);
		const clean = text.replace(/<acp[^>]*>m\d+<\/acp>\s*/g, "").trim();
		// First line only: skip harness-injected metadata blocks that ride along
		// in the message text (e.g. advisory notices).
		const firstLine = clean.split("\n")[0].trim();
		const snippet = firstLine.length > 60 ? firstLine.slice(0, 60) + "…" : firstLine;
		return { ref: refMatch?.[1], snippet };
	}
	return { snippet: "" };
}

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		try {
			if (!isQwen(ctx.model?.id)) return;
			const payload = event.payload as { messages?: AnyMessage[] } | undefined;
			const messages = payload?.messages;
			if (!Array.isArray(messages) || messages.length === 0) return;

			// Only anchor tool continuations: the request must end with a tool result.
			// (New-turn requests end with a real user message — no confabulation surface,
			// and an anchor there would be wrong.)
			const last = messages[messages.length - 1];
			if (last?.role !== "tool") return;

			const { ref, snippet } = lastTypedUser(messages);
			if (!ref && !snippet) return;

			const who = ref ? `${ref} ("${snippet}")` : `the message beginning "${snippet}"`;
			const anchor =
				`[pi-state-check] Conversation state: the most recent typed user message is ${who}. ` +
				`No typed user message has arrived after it. Everything after it is tool output ` +
				`(including dialog answers) and your own replies — these are not user messages and ` +
				`not resent requests. Do not conclude the user repeated a message; do not restart or ` +
				`re-acknowledge the task on that basis; continue the current task.`;

			const debug = process.env.QWEN_REPEAT_GUARD_DEBUG;
			const logFile = process.env.QWEN_REPEAT_GUARD_LOG;
			if (debug || logFile) {
				const line = `[qwen-repeat-guard] anchored (model=${ctx.model?.id}, user ref=${ref ?? "none"})\n`;
				if (logFile) appendFileSync(logFile, line, "utf8");
				else process.stderr.write(line);
			}

			return { ...payload, messages: [...messages, { role: "system", content: anchor }] };
		} catch {
			// Never break a request because of this guard.
			return;
		}
	});
}