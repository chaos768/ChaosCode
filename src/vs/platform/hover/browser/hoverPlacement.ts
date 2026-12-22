/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IRect } from '../../../base/common/layout.js';

export const managedHoverMouseOffset = 10;

/** Keep the normal placement unless the rendered hover would cover a native page. */
export function placeHoverAroundPages(hover: IRect, target: IRect, viewport: IRect, pages: readonly IRect[], gap: number, mouseX?: number): IRect {
	const { width, height } = hover;
	const overlaps = (rect: IRect, other: IRect) =>
		rect.left < other.left + other.width && rect.left + rect.width > other.left &&
		rect.top < other.top + other.height && rect.top + rect.height > other.top;
	if (!pages.some(page => overlaps(hover, page))) {
		return hover;
	}

	const minX = viewport.left + gap;
	const minY = viewport.top + gap;
	const maxX = viewport.left + viewport.width - width - gap;
	const maxY = viewport.top + viewport.height - height - gap;
	const left = Math.max(minX, Math.min(hover.left, maxX));
	const top = Math.max(minY, Math.min(target.top + (target.height - height) / 2, maxY));
	const columns = new Set([left, minX, maxX, target.left - width - gap, target.left + target.width + gap]);
	const rows = new Set([top, target.top - height - gap, target.top + target.height + gap]);
	// Combine edges: in a split view the nearest free corner may belong to two different pages.
	for (const page of pages) {
		columns.add(page.left - width - gap);
		columns.add(page.left + page.width + gap);
		rows.add(page.top - height - gap);
		rows.add(page.top + page.height + gap);
	}
	// Limit the gap between the two rectangles, not the travel of the top-left
	// corner: flipping a wide tooltip to the other side can still keep it adjacent.
	const maxGap = Math.max(gap, target.height);
	const nearby = (rect: IRect) => Math.hypot(
		Math.max(0, target.left - rect.left - width, rect.left - target.left - target.width),
		Math.max(0, target.top - rect.top - height, rect.top - target.top - target.height)
	) <= maxGap;
	const distance = (rect: IRect) => Math.hypot(rect.left - hover.left, rect.top - hover.top);
	let best: IRect | undefined;
	for (const x of columns) {
		for (const y of rows) {
			const rect = { left: x, top: y, width, height };
			if (x < minX || x > maxX || y < minY || y > maxY ||
				!nearby(rect) || overlaps(rect, target) || pages.some(page => overlaps(rect, page))) {
				continue;
			}
			if (!best || distance(rect) < distance(best)) {
				best = rect;
			}
		}
	}
	// A long tab can put its edges far from the pointer. Keep the pointer clear
	// while allowing the tooltip to cover the unused part of the label.
	if (mouseX !== undefined && mouseX >= target.left && mouseX <= target.left + target.width &&
		(!best || best.left > mouseX + maxGap || best.left + width < mouseX - maxGap)) {
		const pointer = { ...target, left: mouseX - managedHoverMouseOffset, width: managedHoverMouseOffset * 2 };
		const adjacent = placeHoverAroundPages(hover, pointer, viewport, pages, gap);
		if (adjacent !== hover) {
			return adjacent;
		}
	}
	return best ?? hover;
}
