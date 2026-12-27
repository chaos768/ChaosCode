/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IAgentContextUsage } from '../../common/meta/agentUsageMeta.js';

/**
 * Context-window statistics reported by the Copilot SDK's `session.usage_info`
 * event and by `history.compact`'s result. Token counts and message counts are
 * reported by the runtime; optional component counts are present when known.
 */
export interface ICopilotContextUsageSource {
	readonly currentTokens: number;
	readonly tokenLimit: number;
	readonly messagesLength?: number;
	readonly conversationTokens?: number;
	readonly systemTokens?: number;
	readonly toolDefinitionsTokens?: number;
}

function isTokenCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Converts runtime context-window statistics into the chat usage context
 * metadata shape, dropping malformed optional component counts.
 */
export function toCopilotContextUsage(source: ICopilotContextUsageSource | undefined): IAgentContextUsage | undefined {
	if (!source || !isTokenCount(source.currentTokens) || !isTokenCount(source.tokenLimit) || source.tokenLimit <= 0) {
		return undefined;
	}
	return {
		currentTokens: source.currentTokens,
		tokenLimit: source.tokenLimit,
		messagesLength: isTokenCount(source.messagesLength) ? source.messagesLength : 0,
		...(isTokenCount(source.conversationTokens) ? { conversationTokens: source.conversationTokens } : {}),
		...(isTokenCount(source.systemTokens) ? { systemTokens: source.systemTokens } : {}),
		...(isTokenCount(source.toolDefinitionsTokens) ? { toolDefinitionsTokens: source.toolDefinitionsTokens } : {}),
	};
}
