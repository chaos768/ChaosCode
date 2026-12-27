/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import type { ILogService } from '../../../log/common/log.js';
import {
	ResponsePartKind,
	ToolCallCancellationReason,
	ToolCallConfirmationReason,
	ToolCallStatus,
	ToolResultContentType,
	TurnState,
	MessageKind,
	type ResponsePart,
	type ToolCallCancelledState,
	type ToolCallCompletedState,
	type ToolCallResponsePart,
	type ToolResultContent,
	type Message,
	type Turn,
} from '../../common/state/protocol/state.js';
import { buildSubagentSessionUri } from '../../common/state/sessionState.js';
import { readToolCallMeta } from '../../common/meta/agentToolCallMeta.js';
import { toAgentMessageContinuationMeta } from '../../common/meta/agentMessageContinuationMeta.js';
import { formatGenericToolInput } from '../../common/streamingToolCallDisplay.js';
import { buildClaudeToolMeta, getClaudeInvocationMessage, getClaudePastTenseMessage, getClaudeToolDisplayName, getClaudeToolInputString } from './claudeToolDisplay.js';
import { hasClientToolNamePrefix, stripClientToolNamePrefix } from './clientTools/claudeClientToolMcpServer.js';
import { DEFAULT_CLAUDE_CONTEXT_WINDOW_TOKENS, readClaudeApiUsage, toClaudeContextUsage, type IClaudeApiUsage } from './claudeContextUsage.js';

/**
 * Phase 13 — replay mapper. Reduces a flat `SessionMessage[]` (the SDK's
 * on-disk JSONL transcript) into the protocol's `Turn[]` shape per
 * [CONTEXT.md M7](./CONTEXT.md). Pure function; no I/O, no DI.
 *
 * Distinct from the live mapper (`mapSDKMessageToAgentSignals`) because:
 * - input shape differs (`SessionMessage` envelope vs `SDKMessage` union),
 * - output shape differs (`Turn[]` vs `AgentSignal[]`),
 * - replay has no `'result'` envelope (SDK doesn't persist it) and no
 *   `'stream_event'` lifecycle (terminal states only).
 *
 * Shared invariant with the live mapper: the `Map<tool_use_id, turnId>`
 * attribution rule from M7 — `tool_result` legitimately lands in a later
 * `'user'` envelope and must resolve back to the announcing `tool_use`'s
 * turn. This mapper builds an equivalent local map during its single pass.
 */
/** Where a compacted transcript continues from, recorded on the synthetic continuation turn. */
export interface IClaudeReplayContinuationSource {
	readonly sourceSession: string;
	readonly sourceChat?: string;
	readonly sourceTitle?: string;
	readonly reason?: 'compaction' | 'handoff';
}

export function mapSessionMessagesToTurns(
	messages: readonly SessionMessage[],
	session: URI,
	logService: ILogService,
	continuation?: IClaudeReplayContinuationSource,
	resolveContextWindow?: (modelId: string | undefined) => number | undefined,
): readonly Turn[] {
	const builder = new ReplayBuilder(session, logService, continuation, resolveContextWindow);
	for (const msg of messages) {
		const parsed = parseSessionMessage(msg);
		if (parsed === undefined) {
			continue;
		}
		builder.consume(parsed);
	}
	return builder.finish();
}

/**
 * Phase 6.5 — translate a protocol `turnId` (the last KEPT turn N) into the
 * SDK envelope `uuid` that `forkSession({ upToMessageId })` accepts
 * (INCLUSIVE). Returns the `uuid` of turn N's last `'assistant'` envelope,
 * or `undefined` when `turnId` is not in the transcript or the turn has no
 * assistant envelope yet. Agent Host Protocol request turn IDs are not valid SDK fork UUIDs.
 * Reuses {@link parseSessionMessage} so the turn-boundary rule matches
 * {@link ReplayBuilder}; always returns an envelope `uuid`, never a `msg_…` id.
 */
/**
 * Selects the human-readable title from Claude SDK session metadata, preferring
 * a user-assigned title over the SDK's generated summary.
 */
export function getClaudeContinuationTitle(info: { readonly customTitle?: string; readonly summary?: string } | undefined): string | undefined {
	return info?.customTitle?.trim() || info?.summary?.trim() || undefined;
}

/**
 * Returns whether a transcript slice contains a synthetic compaction-summary
 * envelope. Callers use this to resolve the continuation title only when a
 * continuation marker will actually be produced.
 */
export function hasCompactSummary(messages: readonly SessionMessage[]): boolean {
	for (const msg of messages) {
		if (msg.type !== 'user') {
			continue;
		}
		const content = readUserContent(msg.message);
		if (content !== undefined && isCompactSummaryMessage(msg, content)) {
			return true;
		}
	}
	return false;
}

export function resolveForkAnchorUuid(messages: readonly SessionMessage[], turnId: string): string | undefined {
	let turnOpen = false;
	let seenTarget = false;
	let lastAssistantUuid: string | undefined;
	for (const msg of messages) {
		const parsed = parseSessionMessage(msg);
		if (parsed === undefined) {
			continue;
		}
		if (parsed.kind === 'user-text' || parsed.kind === 'compact-summary') {
			if (seenTarget) {
				// First genuine user-text after turn N started → turn N is over.
				break;
			}
			turnOpen = true;
			if (parsed.uuid === turnId) {
				seenTarget = true;
			}
		} else if (parsed.kind === 'assistant') {
			if (!turnOpen) {
				// Mirrors {@link ReplayBuilder._consumeAssistant}: an assistant
				// envelope with no turn open starts one keyed on its own uuid
				// (subagent transcript, or a truncated slice that lost its
				// prompt). Without this the resolver can't anchor a fork on
				// such a turn.
				turnOpen = true;
				if (parsed.uuid === turnId) {
					seenTarget = true;
				}
			}
			if (seenTarget) {
				lastAssistantUuid = parsed.uuid;
			}
		}
		// 'user-tool-results' / 'system-notification' never flip the turn.
	}
	if (!seenTarget) {
		return undefined;
	}
	return lastAssistantUuid;
}

// #region Parsed message union — narrow-at-the-seam adapter

interface UserTextBlock { readonly type: 'text'; readonly text: string }
interface UserToolResultBlock { readonly type: 'tool_result'; readonly tool_use_id: string; readonly content: unknown; readonly is_error: boolean }
interface AssistantBlock { readonly type: string; readonly text?: string; readonly thinking?: string; readonly id?: string; readonly name?: string; readonly input?: unknown }

/**
 * Discriminated union of replay-relevant message shapes. Everything that
 * the mapper actually cares about is one of these; everything else (hooks,
 * CLI-echo entries, unallowed system subtypes, malformed envelopes) returns
 * `undefined` from {@link parseSessionMessage}.
 *
 * The split keeps SDK shape detection (this seam) separate from the
 * stateful reduction (the {@link ReplayBuilder}) — see CONTEXT M7.
 */
type ParsedSessionMessage =
	| { readonly kind: 'user-text'; readonly uuid: string; readonly text: string; readonly timestamp?: string }
	| { readonly kind: 'compact-summary'; readonly uuid: string; readonly timestamp?: string }
	| { readonly kind: 'user-tool-results'; readonly uuid: string; readonly results: readonly UserToolResultBlock[]; readonly timestamp?: string }
	| { readonly kind: 'assistant'; readonly uuid: string; readonly blocks: readonly AssistantBlock[]; readonly isInner: boolean; readonly usage?: IClaudeApiUsage; readonly timestamp?: string }
	| { readonly kind: 'system-notification'; readonly uuid: string; readonly subtype: string; readonly text: string; readonly timestamp?: string };

function parseSessionMessage(msg: SessionMessage): ParsedSessionMessage | undefined {
	const timestamp = readTimestamp(msg);
	switch (msg.type) {
		case 'user': return parseUserMessage(msg, timestamp);
		case 'assistant': return parseAssistantMessage(msg, timestamp);
		case 'system': return parseSystemMessage(msg, timestamp);
		default: return undefined;
	}
}

function readTimestamp(msg: SessionMessage & { readonly timestamp?: unknown }): string | undefined {
	if (typeof msg.timestamp !== 'string') {
		return undefined;
	}
	const timestamp = Date.parse(msg.timestamp);
	return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function parseUserMessage(msg: SessionMessage, timestamp: string | undefined): ParsedSessionMessage | undefined {
	const content = readUserContent(msg.message);
	if (content === undefined) {
		return undefined;
	}
	if (isCompactSummaryMessage(msg, content)) {
		return { kind: 'compact-summary', uuid: msg.uuid, timestamp };
	}
	if (isCliEchoContent(content)) {
		return undefined;
	}
	if (typeof content === 'string') {
		if (isTaskNotificationText(content)) {
			return undefined;
		}
		return { kind: 'user-text', uuid: msg.uuid, text: content, timestamp };
	}
	const textBlocks = content.filter((b): b is UserTextBlock => b.type === 'text');
	if (textBlocks.length === 0) {
		const results = content.filter((b): b is UserToolResultBlock => b.type === 'tool_result');
		return results.length > 0 ? { kind: 'user-tool-results', uuid: msg.uuid, results, timestamp } : undefined;
	}
	// The prompt itself is always the first text block; the host/SDK append
	// model-only context blocks (resource references, browser-page status, ...)
	// after it. Drop those synthetic blocks on replay so a restored session
	// shows the same user prompt the live view showed.
	// Task notifications are standalone synthetic user envelopes, so they are
	// dropped even when they are the first (or only) text block.
	const visibleTextBlocks = textBlocks.filter((block, index) => !isTaskNotificationText(block.text) && (index === 0 || !isSyntheticUserTextBlock(block.text)));
	if (visibleTextBlocks.length === 0) {
		return undefined;
	}
	// Mixed or text-only: text wins — matches prior behavior where tool_results
	// in a text-bearing envelope are dropped (they should already have been delivered).
	return { kind: 'user-text', uuid: msg.uuid, text: visibleTextBlocks.map(b => b.text).join('\n'), timestamp };
}

function parseAssistantMessage(msg: SessionMessage, timestamp: string | undefined): ParsedSessionMessage | undefined {
	const blocks = readAssistantBlocks(msg.message);
	if (blocks === undefined || blocks.length === 0) {
		return undefined;
	}
	// Subagent transcripts (from `getSubagentMessages`) carry a
	// `parent_tool_use_id` on every envelope and have no synthetic spawning
	// user prompt, so they legitimately open with an assistant message —
	// `isInner` lets the builder synthesize a turn instead of dropping it.
	const raw = msg.message as { model?: unknown; usage?: unknown };
	const usage = readClaudeApiUsage(raw.model, raw.usage);
	return {
		kind: 'assistant',
		uuid: msg.uuid,
		blocks,
		isInner: msg.parent_tool_use_id !== null,
		...(usage ? { usage } : {}),
		timestamp,
	};
}

function parseSystemMessage(msg: SessionMessage, timestamp: string | undefined): ParsedSessionMessage | undefined {
	const subtype = readSystemSubtype(msg.message);
	if (subtype === undefined || !ALLOWED_SYSTEM_SUBTYPES.has(subtype)) {
		return undefined;
	}
	const text = readSystemText(msg.message) ?? `[${subtype}]`;
	return { kind: 'system-notification', uuid: msg.uuid, subtype, text, timestamp };
}

// #endregion

// #region Builder

/**
 * Allowlist of `system` subtypes that survive replay as
 * {@link ResponsePartKind.SystemNotification} parts on the active turn.
 * Mirrors CONTEXT M7's table — anything not in this set is dropped.
 */
const ALLOWED_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
	'compact_boundary',
	'notification',
]);

/**
 * CLI-echo markers the Claude Code CLI writes into the transcript for
 * replay fidelity. They are `type: 'user'` envelopes whose `message.content`
 * is a raw string starting with one of these tags — `<command-name>` /
 * `<command-args>` (slash-command echoes like `/model claude-opus-4.7`),
 * `<local-command-stdout>` / `<local-command-stderr>` (echo of the local
 * handler's output, e.g. "Set model to claude-opus-4.7"), and
 * `<local-command-caveat>` (the "messages below were generated while…"
 * preamble). The entries don't carry `isSynthetic` / `isMeta` reliably
 * (the `/model` echo lacks both, verified empirically), so the only reliable
 * discriminator is the content shape itself. Drop on replay so the workbench
 * doesn't render them as user turns.
 */
const CLI_ECHO_MARKER_PATTERN = /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/;

/**
 * The synthetic user envelope Claude Code writes after auto-compaction. Its
 * content is model context (a summary of the dropped history), not a prompt a
 * user typed, so replay turns it into a continuation marker instead of a user
 * turn. The SDK sets `isCompactSummary`/`isVisibleInTranscriptOnly`; older or
 * persisted entries only carry the fixed prefix.
 */
const COMPACT_SUMMARY_PREFIX = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';

function isCompactSummaryMessage(
	msg: SessionMessage,
	content: string | ReadonlyArray<UserTextBlock | UserToolResultBlock>,
): boolean {
	const envelope = msg as SessionMessage & { isCompactSummary?: unknown; isVisibleInTranscriptOnly?: unknown; isMeta?: unknown; is_meta?: unknown };
	const text = typeof content === 'string' ? content : content.find((b): b is UserTextBlock => b.type === 'text')?.text;
	if (envelope.isCompactSummary === true && envelope.isVisibleInTranscriptOnly === true) {
		return true;
	}
	return typeof text === 'string' && text.startsWith(COMPACT_SUMMARY_PREFIX);
}

/**
 * Model-only context blocks appended to a user turn's content array after
 * the real prompt. They are context for the model, not user-authored text:
 *   - resource-reference reminders built by `claudePromptResolver`
 *     (`<system-reminder>The user provided the following references: ...`),
 *   - integrated-browser page status injected as a simple attachment's
 *     `modelRepresentation`.
 * Drop them on replay so restored sessions don't render them as part of the
 * user's message.
 */
const SYSTEM_REMINDER_OPEN = '<system-reminder>';
const SYSTEM_REMINDER_CLOSE = '</system-reminder>';
const BROWSER_PAGES_STATUS_PREFIXES: readonly string[] = [
	'The following browser pages are currently shared with you',
	'No browser pages are currently shared with you.',
];

const TASK_NOTIFICATION_OPEN = '<task-notification>';
const TASK_NOTIFICATION_CLOSE = '</task-notification>';

function isTaskNotificationText(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.startsWith(TASK_NOTIFICATION_OPEN) && trimmed.endsWith(TASK_NOTIFICATION_CLOSE);
}

function isSyntheticUserTextBlock(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.startsWith(SYSTEM_REMINDER_OPEN) && trimmed.endsWith(SYSTEM_REMINDER_CLOSE)) {
		return true;
	}
	if (isTaskNotificationText(trimmed)) {
		return true;
	}
	return BROWSER_PAGES_STATUS_PREFIXES.some(prefix => trimmed.startsWith(prefix));
}

/**
 * Stand-in prompt for a turn whose user message is not present in the
 * transcript slice we were handed. This happens when the SDK truncates a
 * large transcript (it returns only the bytes after the last compact
 * boundary), which cuts the opening prompt off mid-turn. Showing the
 * recovered assistant content under a placeholder prompt is strictly better
 * than dropping the turn — dropping can silently empty an entire session.
 */
export function missingPromptPlaceholder(): string {
	return localize('claude.replay.missingPrompt', "Message content could not be retrieved");
}

interface InProgressTurn {
	readonly id: string;
	readonly userText: string;
	/** Message used for the closed turn when it differs from a plain user prompt (e.g. a compaction continuation marker). */
	readonly message?: Message;
	readonly startedAt?: string;
	lastResponseAt?: string;
	readonly responseParts: ResponsePart[];
	/**
	 * `tool_use_id`s announced by THIS turn. Drained when the matching
	 * `tool_result` lands (which may arrive in this turn's user-side
	 * `tool_result` block or a later turn's). At turn close, non-empty →
	 * tail Turn marked `Cancelled`.
	 */
	readonly pendingToolUseIds: Set<string>;
	/**
	 * Stash of completed `ToolCallResponsePart`s waiting on their result
	 * content. `tool_use` opens with a placeholder; the matching
	 * `tool_result` fills it in. Keyed by `tool_use_id`.
	 */
	readonly toolCallParts: Map<string, ToolCallResponsePart>;
	/** Usage of the most recent assistant API response in this turn. */
	lastUsage?: IClaudeApiUsage;
}

class ReplayBuilder {
	private readonly _turns: Turn[] = [];
	private _active: InProgressTurn | undefined;
	/**
	 * Cross-turn tool-use tracking. Keyed by `tool_use_id`:
	 * - `turnId` — the announcing turn (so a late `tool_result` in a
	 *   later `user` envelope can attach back to the right turn per M7).
	 * - `parsedInput` — the original `tool_use.input`, looked up at
	 *   `_attachToolResult` so the past-tense message can include the
	 *   original parameters. Mirrors the live mapper's `_toolCallInfo`
	 *   pattern but simpler (replay has the full input synchronously on
	 *   the `tool_use` block).
	 */
	private readonly _toolUses = new Map<string, { readonly turnId: string; readonly parsedInput: Record<string, unknown> | undefined; readonly isClientTool: boolean }>();

	/** Turns opened from a leading assistant envelope because the prompt was missing. Reported once by {@link finish}. */
	private _recoveredPromptlessTurns = 0;

	/** `tool_result` blocks whose announcing `tool_use` was not in the slice. Reported once by {@link finish}. */
	private _orphanToolResults = 0;

	constructor(
		private readonly _session: URI,
		private readonly _logService: ILogService,
		private readonly _continuation?: IClaudeReplayContinuationSource,
		private readonly _resolveContextWindow?: (modelId: string | undefined) => number | undefined,
	) { }

	consume(msg: ParsedSessionMessage): void {
		switch (msg.kind) {
			case 'user-text':
				this._closeActive();
				this._active = {
					id: msg.uuid,
					userText: msg.text,
					startedAt: msg.timestamp,
					responseParts: [],
					pendingToolUseIds: new Set(),
					toolCallParts: new Map(),
				};
				return;
			case 'compact-summary':
				this._closeActive();
				this._active = {
					id: msg.uuid,
					userText: '',
					startedAt: msg.timestamp,
					message: {
						text: '',
						origin: { kind: MessageKind.SystemNotification },
						...(this._continuation ? { _meta: toAgentMessageContinuationMeta(this._continuation) } : {}),
					},
					responseParts: [],
					pendingToolUseIds: new Set(),
					toolCallParts: new Map(),
				};
				return;
			case 'user-tool-results': {
				let updatesActiveTurn = false;
				for (const block of msg.results) {
					updatesActiveTurn = this._attachToolResult(block) === this._active?.id || updatesActiveTurn;
				}
				if (updatesActiveTurn && this._active && msg.timestamp) {
					this._active.lastResponseAt = msg.timestamp;
				}
				return;
			}
			case 'assistant':
				this._consumeAssistant(msg);
				return;
			case 'system-notification':
				if (this._active === undefined) {
					// System notification before any user message — drop. Without an active turn there's nowhere to attach.
					return;
				}
				this._active.responseParts.push({
					kind: ResponsePartKind.SystemNotification,
					content: msg.text,
				});
				if (msg.timestamp) {
					this._active.lastResponseAt = msg.timestamp;
				}
				return;
		}
	}

	finish(): readonly Turn[] {
		this._closeActive();
		// One summary line per replay instead of one warn per envelope: a
		// truncated transcript produces these by the hundred, and the
		// per-envelope form drowned out the fact that the whole session had
		// been reduced to nothing.
		if (this._recoveredPromptlessTurns > 0 || this._orphanToolResults > 0) {
			this._logService.warn(`[claudeReplayMapper] incomplete transcript for ${this._session.toString()}: ${this._recoveredPromptlessTurns} turn(s) recovered without their prompt, ${this._orphanToolResults} orphaned tool_result(s)`);
		}
		return this._turns;
	}

	private _consumeAssistant(msg: ParsedSessionMessage & { kind: 'assistant' }): void {
		if (this._active === undefined) {
			// Two ways a transcript legitimately opens with an assistant
			// envelope:
			// - Subagent transcript (`isInner`): every envelope carries
			//   `parent_tool_use_id` and the SDK omits the synthetic spawning
			//   prompt, so there is genuinely no prompt to show.
			// - Truncated parent transcript: the SDK drops everything before
			//   the last compact boundary for transcripts over its size
			//   threshold, which can cut the prompt off mid-turn.
			// Either way, synthesize a turn to hold the reply. Dropping would
			// discard the assistant content — and when the truncated slice
			// contains no user message at all (one long agentic turn), that
			// means discarding the entire session.
			if (!msg.isInner) {
				this._recoveredPromptlessTurns++;
			}
			this._active = {
				id: msg.uuid,
				userText: msg.isInner ? '' : missingPromptPlaceholder(),
				startedAt: msg.timestamp,
				responseParts: [],
				pendingToolUseIds: new Set(),
				toolCallParts: new Map(),
			};
		}
		let textPartCounter = 0;
		let reasoningPartCounter = 0;
		for (const block of msg.blocks) {
			if (block.type === 'text' && typeof block.text === 'string') {
				this._active.responseParts.push({
					kind: ResponsePartKind.Markdown,
					id: `${this._active.id}#${msg.uuid}#text-${textPartCounter++}`,
					content: block.text,
				});
			} else if (block.type === 'thinking' && typeof block.thinking === 'string') {
				this._active.responseParts.push({
					kind: ResponsePartKind.Reasoning,
					id: `${this._active.id}#${msg.uuid}#thinking-${reasoningPartCounter++}`,
					content: block.thinking,
				});
			} else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
				// Strip the in-process MCP server prefix so the workbench resolves
				// the workbench-registered tool by its unprefixed name (matches the
				// live stream mapper). Without this, replayed client-tool calls
				// fall back to the generic "Run MCP tool" rendering.
				this._openToolUse(block.id, stripClientToolNamePrefix(block.name), block.input, hasClientToolNamePrefix(block.name));
			}
			// Other block types (server_tool_use, etc.) are dropped silently per M7.
		}
		if (msg.usage) {
			this._active.lastUsage = msg.usage;
		}
		if (msg.timestamp) {
			this._active.lastResponseAt = msg.timestamp;
		}
	}

	private _openToolUse(toolUseId: string, toolName: string, input: unknown, isClientTool: boolean): void {
		if (this._active === undefined) {
			return;
		}
		const displayName = isClientTool ? toolName : getClaudeToolDisplayName(toolName);
		const parsedInput = input !== null && typeof input === 'object' ? input as Record<string, unknown> : undefined;
		const meta = isClientTool ? undefined : buildClaudeToolMeta(toolName);
		// Build a placeholder Cancelled state by default; replaced with Completed when the tool_result lands.
		const placeholder: ToolCallCancelledState = {
			status: ToolCallStatus.Cancelled,
			toolCallId: toolUseId,
			toolName,
			displayName,
			invocationMessage: isClientTool ? displayName : getClaudeInvocationMessage(toolName, displayName, parsedInput),
			toolInput: parsedInput !== undefined
				? isClientTool ? formatGenericToolInput(parsedInput) : getClaudeToolInputString(toolName, parsedInput)
				: (typeof input === 'string' ? input : input !== undefined ? safeStringify(input) : undefined),
			reason: ToolCallCancellationReason.Skipped,
			...(meta ? { _meta: meta } : {}),
		};
		const part: ToolCallResponsePart = {
			kind: ResponsePartKind.ToolCall,
			toolCall: placeholder,
		};
		this._active.responseParts.push(part);
		this._active.toolCallParts.set(toolUseId, part);
		this._active.pendingToolUseIds.add(toolUseId);
		this._toolUses.set(toolUseId, { turnId: this._active.id, parsedInput, isClientTool });
	}

	private _attachToolResult(block: UserToolResultBlock): string | undefined {
		const entry = this._toolUses.get(block.tool_use_id);
		if (entry === undefined) {
			this._orphanToolResults++;
			return undefined;
		}
		const announcingTurnId = entry.turnId;
		// Find the part — it lives on the announcing turn (which may be `_active` or one already pushed to `_turns`).
		const part = this._findToolCallPart(announcingTurnId, block.tool_use_id);
		if (part === undefined) {
			return undefined;
		}
		const isError = block.is_error;
		const previousState = part.toolCall;
		const isSubagent = readToolCallMeta(previousState).toolKind === 'subagent';
		const content: ToolResultContent[] = extractToolResultContent(block.content) ?? [];
		const resultText = content
			.filter((c): c is { type: ToolResultContentType.Text; text: string } => c.type === ToolResultContentType.Text)
			.map(c => c.text)
			.join('\n');
		if (isSubagent) {
			content.push({
				type: ToolResultContentType.Subagent,
				resource: buildSubagentSessionUri(this._session.toString(), previousState.toolCallId),
				title: previousState.displayName,
			});
		}
		const completed: ToolCallCompletedState = {
			status: ToolCallStatus.Completed,
			toolCallId: previousState.toolCallId,
			toolName: previousState.toolName,
			displayName: previousState.displayName,
			invocationMessage: previousState.invocationMessage ?? previousState.displayName,
			toolInput: previousState.status === ToolCallStatus.Streaming ? undefined : previousState.toolInput,
			confirmed: ToolCallConfirmationReason.NotNeeded,
			success: !isError,
			pastTenseMessage: entry.isClientTool
				? previousState.displayName
				: getClaudePastTenseMessage(previousState.toolName, previousState.displayName, entry.parsedInput, !isError, resultText),
			content: content.length > 0 ? content : undefined,
			...(previousState._meta ? { _meta: previousState._meta } : {}),
		};
		part.toolCall = completed;
		// Drain pending tracker on the announcing turn — but only if that
		// turn is still in progress. Committed turns have their state
		// locked at close time per Fixture 6b ("orphan in turn N does
		// NOT cancel turn N+1"); a late-arriving tool_result for a
		// committed turn doesn't re-promote it.
		if (this._active?.id === announcingTurnId) {
			this._active.pendingToolUseIds.delete(block.tool_use_id);
		}
		return announcingTurnId;
	}

	private _findToolCallPart(turnId: string, toolUseId: string): ToolCallResponsePart | undefined {
		if (this._active && this._active.id === turnId) {
			return this._active.toolCallParts.get(toolUseId);
		}
		// Already-closed turn: search committed Turns. Linear scan is fine — replay is one-shot per session and turns are O(tens-hundreds).
		for (let i = this._turns.length - 1; i >= 0; i--) {
			if (this._turns[i].id !== turnId) {
				continue;
			}
			for (const part of this._turns[i].responseParts) {
				if (part.kind === ResponsePartKind.ToolCall && part.toolCall.toolCallId === toolUseId) {
					return part;
				}
			}
			return undefined;
		}
		return undefined;
	}

	private _closeActive(): void {
		if (this._active === undefined) {
			return;
		}
		const a = this._active;
		const state = a.pendingToolUseIds.size === 0 ? TurnState.Complete : TurnState.Cancelled;
		const startedAt = a.startedAt === undefined ? undefined : Date.parse(a.startedAt);
		const endedAt = a.lastResponseAt === undefined ? undefined : Date.parse(a.lastResponseAt);
		const duration = startedAt !== undefined && endedAt !== undefined && Number.isFinite(startedAt) && Number.isFinite(endedAt)
			? Math.max(0, endedAt - startedAt)
			: undefined;
		const turn: Turn = {
			id: a.id,
			startedAt: a.startedAt,
			duration,
			message: a.message ?? { text: a.userText, origin: { kind: MessageKind.User } },
			responseParts: a.responseParts,
			usage: buildReplayTurnUsage(a.lastUsage, this._resolveContextWindow),
			state,
		};
		this._turns.push(turn);
		this._active = undefined;
	}
}

// #endregion

// #region Helpers — replay usage projection

/**
 * Projects the turn's last assistant API usage into the protocol {@link UsageInfo}.
 * The transcript has no `modelUsage` map, so the context window comes from the
 * supplied resolver when available and otherwise falls back to the CLI default.
 */
function buildReplayTurnUsage(usage: IClaudeApiUsage | undefined, resolveContextWindow: ((modelId: string | undefined) => number | undefined) | undefined): Turn['usage'] {
	if (!usage) {
		return undefined;
	}
	const resolvedLimit = resolveContextWindow?.(usage.model);
	const tokenLimit = typeof resolvedLimit === 'number' && Number.isFinite(resolvedLimit) && resolvedLimit > 0
		? resolvedLimit
		: DEFAULT_CLAUDE_CONTEXT_WINDOW_TOKENS;
	const contextUsage = toClaudeContextUsage(usage, tokenLimit);
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadInputTokens,
		...(usage.model ? { model: usage.model } : {}),
		...(contextUsage ? { _meta: { contextUsage } } : {}),
	};
}

// #endregion

// #region Helpers — narrow-at-the-seam shape readers

/**
 * Returns string content (legacy form) or an array of recognised user
 * blocks (text + tool_result). Anything else returns `undefined` and the
 * caller drops the message — matches the production extension's parser
 * semantics per CONTEXT M7 glossary.
 */
function readUserContent(raw: unknown): string | ReadonlyArray<UserTextBlock | UserToolResultBlock> | undefined {
	if (raw === null || typeof raw !== 'object') {
		return undefined;
	}
	const content = (raw as { content?: unknown }).content;
	if (typeof content === 'string') {
		return content.length > 0 ? content : undefined;
	}
	if (!Array.isArray(content) || content.length === 0) {
		return undefined;
	}
	const out: (UserTextBlock | UserToolResultBlock)[] = [];
	for (const block of content) {
		if (block === null || typeof block !== 'object') {
			continue;
		}
		const b = block as { type?: unknown; text?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
		if (b.type === 'text' && typeof b.text === 'string') {
			out.push({ type: 'text', text: b.text });
		} else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
			out.push({ type: 'tool_result', tool_use_id: b.tool_use_id, content: b.content, is_error: b.is_error === true });
		}
	}
	return out.length > 0 ? out : undefined;
}

function readAssistantBlocks(raw: unknown): readonly AssistantBlock[] | undefined {
	if (raw === null || typeof raw !== 'object') {
		return undefined;
	}
	const content = (raw as { content?: unknown }).content;
	if (!Array.isArray(content)) {
		return undefined;
	}
	const out: AssistantBlock[] = [];
	for (const block of content) {
		if (block === null || typeof block !== 'object') {
			continue;
		}
		const b = block as { type?: unknown; text?: unknown; thinking?: unknown; id?: unknown; name?: unknown; input?: unknown };
		if (typeof b.type !== 'string') {
			continue;
		}
		out.push({
			type: b.type,
			text: typeof b.text === 'string' ? b.text : undefined,
			thinking: typeof b.thinking === 'string' ? b.thinking : undefined,
			id: typeof b.id === 'string' ? b.id : undefined,
			name: typeof b.name === 'string' ? b.name : undefined,
			input: b.input,
		});
	}
	return out;
}

function readSystemSubtype(raw: unknown): string | undefined {
	if (raw === null || typeof raw !== 'object') {
		return undefined;
	}
	const subtype = (raw as { subtype?: unknown }).subtype;
	return typeof subtype === 'string' ? subtype : undefined;
}

function readSystemText(raw: unknown): string | undefined {
	if (raw === null || typeof raw !== 'object') {
		return undefined;
	}
	const r = raw as { text?: unknown; message?: unknown };
	if (typeof r.text === 'string') {
		return r.text;
	}
	if (typeof r.message === 'string') {
		return r.message;
	}
	return undefined;
}

/**
 * Mirror of the live mapper's helper — kept inline so the two mappers
 * don't yet need a shared module. If a third consumer appears, factor
 * to `claudeToolResultContent.ts`.
 */
function extractToolResultContent(content: unknown): { type: ToolResultContentType.Text; text: string }[] | undefined {
	if (typeof content === 'string') {
		return content.length > 0 ? [{ type: ToolResultContentType.Text, text: content }] : undefined;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const out: { type: ToolResultContentType.Text; text: string }[] = [];
	for (const block of content) {
		if (block === null || typeof block !== 'object') {
			continue;
		}
		const b = block as { type?: unknown; text?: unknown };
		if (b.type === 'text' && typeof b.text === 'string') {
			out.push({ type: ToolResultContentType.Text, text: b.text });
		}
	}
	return out.length > 0 ? out : undefined;
}

function safeStringify(v: unknown): string | undefined {
	try {
		return JSON.stringify(v);
	} catch {
		return undefined;
	}
}

/**
 * True when the message content is a CLI slash-command echo (e.g.
 * `<command-name>/model</command-name>...`) that the subprocess writes
 * to the transcript for restore fidelity but is not a user-authored prompt.
 * Checks the first text fragment only; mixed messages where the first
 * content block is a real prompt are NOT filtered.
 */
function isCliEchoContent(content: string | ReadonlyArray<UserTextBlock | UserToolResultBlock>): boolean {
	if (typeof content === 'string') {
		return CLI_ECHO_MARKER_PATTERN.test(content);
	}
	const firstText = content.find((b): b is UserTextBlock => b.type === 'text');
	return firstText !== undefined && CLI_ECHO_MARKER_PATTERN.test(firstText.text);
}

// #endregion
