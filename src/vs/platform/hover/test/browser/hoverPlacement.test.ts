/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { placeHoverAroundPages } from '../../browser/hoverPlacement.js';

suite('Native browser hover placement', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const viewport = { left: 0, top: 0, width: 1230, height: 768 };
	const page = { left: 448, top: 92, width: 778, height: 365 };
	const button = { left: 1180, top: 32, width: 24, height: 24 };
	const long = { left: 1104, top: 58, width: 124, height: 37 };
	const gap = 2;

	test('split editor: avoid the page, restore the short Alt tooltip, then avoid again', () => {
		const place = (height: number) => placeHoverAroundPages({ ...long, height }, button, viewport, [page], gap);
		const moved = place(long.height);
		assert.ok(moved.top + moved.height <= page.top);
		assert.ok(moved.left + moved.width <= button.left);
		assert.deepStrictEqual(place(20), { ...long, height: 20 });
		assert.deepStrictEqual(place(long.height), moved);
	});

	test('tab near the left edge can move right', () => {
		const tab = { left: 2, top: 30, width: 200, height: 26 };
		const moved = placeHoverAroundPages({ ...long, left: 2 }, tab, viewport, [{ ...page, left: 0 }], gap);
		assert.ok(moved.left >= tab.left + tab.width && moved.top + moved.height <= page.top);
	});

	test('wide video title stays beside the pointer instead of jumping below the video', () => {
		const tab = { left: 508, top: 30, width: 343, height: 28 };
		const video = { left: 333, top: 92, width: 890, height: 345 };
		const title = { left: 720, top: 58, width: 448, height: 38 };
		const moved = placeHoverAroundPages(title, tab, viewport, [video], gap, 710);
		assert.ok(moved.top + moved.height <= video.top);
		const clearance = Math.max(moved.left - 710, 710 - moved.left - moved.width);
		assert.ok(clearance > 0 && clearance <= tab.height);
	});

	test('no nearby space: keep the anchor rather than jumping to the far edge', () => {
		const tab = { left: 400, top: 30, width: 400, height: 28 };
		const title = { left: 300, top: 58, width: 800, height: 60 };
		assert.strictEqual(placeHoverAroundPages(title, tab, viewport, [page], gap, 600), title);
	});

	test('left toolbar avoids both split pages', () => {
		const target = { left: 420, top: 220, width: 25, height: 25 };
		const second = { ...page, left: 300, width: 100, height: 150 };
		const moved = placeHoverAroundPages({ ...long, left: 446, top: 220 }, target, viewport, [page, second], gap);
		assert.ok(moved.left + moved.width <= page.left && moved.top >= second.top + second.height);
	});

	test('preserves normal placement without a browser or when there is no space', () => {
		assert.strictEqual(placeHoverAroundPages(long, button, viewport, [], gap), long);
		assert.strictEqual(placeHoverAroundPages(long, button, viewport, [viewport], gap), long);
	});
});
