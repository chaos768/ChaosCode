/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ContextView, IDelegate } from './ui/contextview/contextview.js';
import type { IDisposable } from '../common/lifecycle.js';

export type NativeOverlayMode = 'passive' | 'interactive' | 'focus';

export interface INativeOverlayAdoptOptions {
	/** Add the editor styling context to the proxy wrapper, for editor-owned hover widgets. */
	readonly monacoEditor?: boolean;
	/** Element whose page rect is the coordinate origin of the adopted element (for non-fixed content widgets). */
	readonly offsetElement?: HTMLElement;
	readonly mode?: NativeOverlayMode;
}

export interface INativeOverlayAdoption extends IDisposable {
	readonly element: HTMLElement;
	readonly isDisposed: boolean;
	setMode(mode: NativeOverlayMode): void;
	refresh(): void;
}

/**
 * A workbench-owned native popup window that hosts DOM popups outside the
 * workbench document, so they can render above native browser pages without
 * pausing them.
 */
export interface INativeOverlayHost {
	readonly isReady: boolean;
	/** Whether the helper popup window currently owns keyboard focus. */
	readonly hasFocus: boolean;
	createHoverContextView(mode: NativeOverlayMode): ContextView | undefined;
	adopt(element: HTMLElement, options?: INativeOverlayAdoptOptions): INativeOverlayAdoption | undefined;
	refresh(): void;
	/** Whether the node lives in the native overlay window (or was adopted into it). */
	isOverlayElement(element: Node | null | undefined): boolean;
	/** A full-viewport container inside the overlay window for popups hosted there. */
	getOverlayContainer(): HTMLElement | undefined;
	/** The context view element inside the overlay window, if the overlay is ready. */
	getContextViewElement(): HTMLElement | undefined;
	/** Runs a DOM mutation without sending intermediate overlay shapes, so a replacement does not flicker. */
	runWithoutRefresh(run: () => void): void;
	/** Shows a context view inside the overlay window, optionally without taking keyboard focus. */
	showOverlayContextView(delegate: IDelegate, mode?: 'interactive' | 'focus'): { close(): void; setMode?(mode: 'interactive' | 'focus'): void } | undefined;
	hideContextView(data?: unknown): void;
	layout(): void;
}

let nativeOverlayHost: INativeOverlayHost | undefined;

export function setNativeOverlayHost(host: INativeOverlayHost | undefined): void {
	nativeOverlayHost = host;
}

export function clearNativeOverlayHost(host: INativeOverlayHost): void {
	if (nativeOverlayHost === host) {
		nativeOverlayHost = undefined;
	}
}

export function getNativeOverlayHost(): INativeOverlayHost | undefined {
	return nativeOverlayHost;
}
