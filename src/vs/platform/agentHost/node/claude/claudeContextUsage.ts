/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Token usage reported by one top-level Claude API response. Anthropic reports
 * cache reads/writes separately from `input_tokens`, so the context-window
 * occupancy is the sum of all four token buckets.
 */
export interface IClaudeApiUsage {
	readonly model?: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheCreationInputTokens: number;
	readonly cacheReadInputTokens: number;
}

export interface IClaudeContextUsage {
	readonly currentTokens: number;
	readonly tokenLimit: number;
}

/**
 * Context window assumed when a replayed transcript does not carry the SDK's
 * `modelUsage` map. The Claude Code CLI falls back to 200k for models it does
 * not recognize (including custom-endpoint models), matching the auto-compact
 * boundaries observed for those models.
 */
export const DEFAULT_CLAUDE_CONTEXT_WINDOW_TOKENS = 200_000;

function readTokenCount(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Reads one API response's model and token usage from an SDK message payload.
 * Returns `undefined` when no token counts were reported so callers can keep
 * their fallback instead of overwriting it with zeros.
 */
export function readClaudeApiUsage(model: unknown, usage: unknown): IClaudeApiUsage | undefined {
	if (usage === null || typeof usage !== 'object') {
		return undefined;
	}
	const raw = usage as Record<string, unknown>;
	const inputTokens = readTokenCount(raw.input_tokens);
	const outputTokens = readTokenCount(raw.output_tokens);
	const cacheCreationInputTokens = readTokenCount(raw.cache_creation_input_tokens);
	const cacheReadInputTokens = readTokenCount(raw.cache_read_input_tokens);
	if (inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens <= 0) {
		return undefined;
	}
	return {
		...(typeof model === 'string' && model.length > 0 ? { model } : {}),
		inputTokens,
		outputTokens,
		cacheCreationInputTokens,
		cacheReadInputTokens,
	};
}

export function claudeContextTokens(usage: IClaudeApiUsage): number {
	return usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens + usage.outputTokens;
}

export function toClaudeContextUsage(usage: IClaudeApiUsage | undefined, tokenLimit: number | undefined): IClaudeContextUsage | undefined {
	if (!usage || typeof tokenLimit !== 'number' || !Number.isFinite(tokenLimit) || tokenLimit <= 0) {
		return undefined;
	}
	return { currentTokens: claudeContextTokens(usage), tokenLimit };
}
