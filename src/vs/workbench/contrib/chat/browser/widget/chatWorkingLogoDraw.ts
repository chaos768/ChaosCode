/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

type Point = [number, number];
export type ChatWorkingLogoDrawBand = 'b' | 'a';

export interface IChatWorkingLogoFace {
	readonly band: ChatWorkingLogoDrawBand;
	readonly d: string;
	readonly fill: string;
}

/** Square logo canvas, matching the 768px ChaosCode mark artwork. */
export const chatWorkingLogoDrawSize = 768;
export const chatWorkingLogoDrawViewBox = `0 0 ${chatWorkingLogoDrawSize} ${chatWorkingLogoDrawSize}`;

/** Stroke width of the round-capped sweep capsule traced along each ribbon's spine. */
export const chatWorkingLogoDrawSweepStrokeWidth = 264;

/** Same-color stroke hides anti-aliasing seams where adjacent folded faces meet. */
export const chatWorkingLogoFaceStrokeWidth = 1.5;

export const chatWorkingLogoDrawDuration = 2667;

/**
 * ChaosCode mark: two 3D folded ribbons crossing in an X, mirrored across the horizontal axis.
 * Ribbon B (purple) sits behind the crossing, ribbon A (blue/cyan) in front.
 */
export const CHAT_WORKING_LOGO_DRAW_PAINT_ORDER: readonly ChatWorkingLogoDrawBand[] = ['b', 'a'];

export const chatWorkingLogoFaces: readonly IChatWorkingLogoFace[] = [
	// Ribbon B (purple), behind at the crossing
	{ band: 'b', fill: '#7341EE', d: 'M476.8 729.5 L484.4 508 L542.9 468.8 L169 162.3 C156.6 152.2 138.1 141.3 126 152 L46 224 C36.3 232.7 28 256.6 37 266 Z' },
	{ band: 'b', fill: '#4931BD', d: 'M45.8 275 L37 266 C28 256.6 36.3 232.7 46 224 L126 152 C138.1 141.3 156.6 152.2 169 162.3 L542.9 468.8 L484.4 508 Z' },
	{ band: 'b', fill: '#A36AFF', d: 'M484.4 508 L478 728 C477.39 746 515.34 742.25 533 726 L722 551 C731.57 542.2 734.63 521.72 725 513 L632 428 C626.07 422.63 609.32 424.46 601 430 Z' },
	// Ribbon A (blue/cyan), in front at the crossing
	{ band: 'a', fill: '#2664ED', d: 'M476.8 38.5 L484.4 260 L542.9 299.2 L169 605.7 C156.6 615.8 138.1 626.7 126 616 L46 544 C36.3 535.3 28 511.4 37 502 Z' },
	{ band: 'a', fill: '#18BAFF', d: 'M476.8 38.5 L484.4 260 L43.7 494.2 Z' },
	{ band: 'a', fill: '#49E1F4', d: 'M484.4 260 L478 40 C477.39 22 515.34 25.75 533 42 L722 217 C731.57 225.8 734.63 246.28 725 255 L632 340 C626.07 345.37 609.32 343.54 601 338 Z' },
];

export interface IChatWorkingLogoDrawFrame {
	readonly paths: Readonly<Record<ChatWorkingLogoDrawBand, string>>;
	readonly tail: number;
	readonly head: number;
	readonly assembled: boolean;
}

/** Ribbon A spine: left leg -> fold -> cyan wing. Ribbon B is its mirror across the logo's horizontal axis. */
const RIBBON_A_SPINE: readonly Point[] = [[105, 585], [492, 150], [660, 310]];
const RIBBON_B_SPINE: readonly Point[] = RIBBON_A_SPINE.map(([x, y]) => [x, chatWorkingLogoDrawSize - y]);

const tieDuration = 0.4;
const holdEnd = 0.55;
const untieEnd = 0.95;

/** Sub-polylines shorter than this (in logo units) render nothing, avoiding leftover round caps. */
const minimumSweepLength = 0.5;

function clamp(value: number): number {
	return value < 0 ? 0 : value > 1 ? 1 : value;
}

function easeOutCubic(value: number): number {
	const amount = clamp(value);
	const remaining = 1 - amount;
	return 1 - remaining * remaining * remaining;
}

function easeInCubic(value: number): number {
	const amount = clamp(value);
	return amount * amount * amount;
}

class Spine {
	readonly cumulative: number[] = [0];
	readonly length: number;

	constructor(readonly points: readonly Point[]) {
		for (let index = 1; index < points.length; index++) {
			const [x1, y1] = points[index - 1];
			const [x2, y2] = points[index];
			this.cumulative.push(this.cumulative[index - 1] + Math.hypot(x2 - x1, y2 - y1));
		}
		this.length = this.cumulative[this.cumulative.length - 1];
	}

	pointAt(distance: number): Point {
		if (distance <= 0) {
			return this.points[0];
		}
		if (distance >= this.length) {
			return this.points[this.points.length - 1];
		}
		for (let index = 1; index < this.points.length; index++) {
			if (distance <= this.cumulative[index]) {
				const segmentLength = this.cumulative[index] - this.cumulative[index - 1];
				const amount = segmentLength > 0 ? (distance - this.cumulative[index - 1]) / segmentLength : 0;
				const [x1, y1] = this.points[index - 1];
				const [x2, y2] = this.points[index];
				return [x1 + (x2 - x1) * amount, y1 + (y2 - y1) * amount];
			}
		}
		return this.points[this.points.length - 1];
	}

	/** Mask stroke path for the visible sub-polyline between distances `from` and `to`. */
	subPath(from: number, to: number): string {
		if (to - from < minimumSweepLength) {
			return '';
		}
		const points: Point[] = [this.pointAt(from)];
		for (let index = 1; index < this.points.length - 1; index++) {
			if (this.cumulative[index] > from + 0.01 && this.cumulative[index] < to - 0.01) {
				points.push(this.points[index]);
			}
		}
		points.push(this.pointAt(to));
		let path = `M${format(points[0][0])} ${format(points[0][1])}`;
		for (let index = 1; index < points.length; index++) {
			path += ` L${format(points[index][0])} ${format(points[index][1])}`;
		}
		return path;
	}
}

function format(value: number): string {
	const rounded = Math.round(value * 10) / 10;
	return Object.is(rounded, -0) ? '0' : String(rounded);
}

const spines: Readonly<Record<ChatWorkingLogoDrawBand, Spine>> = {
	b: new Spine(RIBBON_B_SPINE),
	a: new Spine(RIBBON_A_SPINE),
};
const sweepLength = spines.a.length;

function allBands(pathAt: (spine: Spine) => string): Readonly<Record<ChatWorkingLogoDrawBand, string>> {
	return { b: pathAt(spines.b), a: pathAt(spines.a) };
}

const emptyPaths = allBands(() => '');
const fullPaths = allBands(spine => spine.subPath(0, spine.length));

export function getChatWorkingLogoDrawFrame(progress: number): IChatWorkingLogoDrawFrame {
	const wrapped = progress >= 0 && progress < 1 ? progress : ((progress % 1) + 1) % 1;
	if (wrapped < tieDuration) {
		const head = sweepLength * easeOutCubic(wrapped / tieDuration);
		return { paths: head > 0 ? allBands(spine => spine.subPath(0, head)) : emptyPaths, tail: 0, head, assembled: false };
	}
	if (wrapped < holdEnd) {
		return { paths: fullPaths, tail: 0, head: sweepLength, assembled: true };
	}
	if (wrapped < untieEnd) {
		const tail = sweepLength * easeInCubic((wrapped - holdEnd) / (untieEnd - holdEnd));
		return { paths: allBands(spine => spine.subPath(tail, spine.length)), tail, head: sweepLength, assembled: false };
	}
	return { paths: emptyPaths, tail: sweepLength, head: sweepLength, assembled: false };
}
