/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const MESSAGE_CONTINUATION_META_KEY = 'vscode.chat.continuation';

interface IHasMessageContinuationMeta {
	readonly _meta?: Record<string, unknown>;
}

export type AgentMessageContinuationReason = 'compaction' | 'handoff';

export interface IAgentMessageContinuationMeta {
	readonly sourceSession: string;
	readonly sourceChat?: string;
	readonly sourceTitle?: string;
	readonly reason?: AgentMessageContinuationReason;
}

/** Parses recognized Agent Host message-continuation metadata. */
export function parseAgentMessageContinuationMeta(value: unknown): IAgentMessageContinuationMeta | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const candidate = value as Record<string, unknown>;
	const sourceSession = candidate.sourceSession;
	if (typeof sourceSession !== 'string' || sourceSession.length === 0) {
		return undefined;
	}
	const reason = candidate.reason === 'compaction' || candidate.reason === 'handoff' ? candidate.reason : undefined;
	return {
		sourceSession,
		...(typeof candidate.sourceChat === 'string' && candidate.sourceChat.length > 0 ? { sourceChat: candidate.sourceChat } : {}),
		...(typeof candidate.sourceTitle === 'string' && candidate.sourceTitle.length > 0 ? { sourceTitle: candidate.sourceTitle } : {}),
		...(reason ? { reason } : {}),
	};
}

/** Reads recognized Agent Host message-continuation metadata. */
export function readAgentMessageContinuationMeta(source: IHasMessageContinuationMeta): IAgentMessageContinuationMeta | undefined {
	return parseAgentMessageContinuationMeta(source._meta?.[MESSAGE_CONTINUATION_META_KEY]);
}

/** Serializes Agent Host message-continuation metadata for the open protocol bag. */
export function toAgentMessageContinuationMeta(meta: IAgentMessageContinuationMeta): Record<string, unknown> {
	return { [MESSAGE_CONTINUATION_META_KEY]: meta };
}

/** Removes Agent Host message-continuation metadata while preserving unrelated metadata. */
export function withoutAgentMessageContinuationMeta(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, MESSAGE_CONTINUATION_META_KEY)) {
		return metadata;
	}
	const result = { ...metadata };
	delete result[MESSAGE_CONTINUATION_META_KEY];
	return Object.keys(result).length > 0 ? result : undefined;
}
