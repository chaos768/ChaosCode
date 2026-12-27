/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseAgentMessageContinuationMeta, readAgentMessageContinuationMeta, toAgentMessageContinuationMeta, withoutAgentMessageContinuationMeta } from '../../common/meta/agentMessageContinuationMeta.js';

suite('AgentMessageContinuationMeta', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('round-trips recognized continuation metadata', () => {
		const meta = {
			sourceSession: 'claude:/source',
			sourceChat: 'claude-chat:/source/default',
			sourceTitle: 'Original conversation',
			reason: 'handoff' as const,
		};
		const bag = toAgentMessageContinuationMeta(meta);
		assert.deepStrictEqual(readAgentMessageContinuationMeta({ _meta: bag }), meta);
		assert.deepStrictEqual(withoutAgentMessageContinuationMeta(bag), undefined);
	});

	test('keeps unrelated metadata when removing continuation metadata', () => {
		const bag = { ...toAgentMessageContinuationMeta({ sourceSession: 'claude:/source' }), other: true };
		assert.deepStrictEqual(withoutAgentMessageContinuationMeta(bag), { other: true });
		const untouched = { other: true };
		assert.strictEqual(withoutAgentMessageContinuationMeta(untouched), untouched);
	});

	test('rejects malformed metadata', () => {
		for (const value of [undefined, null, [], {}, { sourceSession: '' }, { sourceSession: 1 }]) {
			assert.strictEqual(parseAgentMessageContinuationMeta(value), undefined);
		}
		assert.deepStrictEqual(parseAgentMessageContinuationMeta({ sourceSession: 'claude:/source', reason: 'unknown' }), { sourceSession: 'claude:/source' });
	});
});
