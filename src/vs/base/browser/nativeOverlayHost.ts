/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ContextView, IDelegate } from './ui/contextview/contextview.js';
import { Emitter, type Event } from '../common/event.js';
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
	/** Fires when the overlay container is created or released. */
	readonly onDidChangeContainer: Event<HTMLElement | undefined>;
	/** The context view element inside the overlay window, if the overlay is ready. */
	getContextViewElement(): HTMLElement | undefined;
	/** Runs a DOM mutation without sending intermediate overlay shapes, so a replacement does not flicker. */
	runWithoutRefresh(run: () => void): void;
	/** Pastes clipboard content into the focused element of the overlay window, if it owns focus. */
	triggerPaste(): Promise<boolean>;
	/** Shows a context view inside the overlay window, optionally without taking keyboard focus. */
	showOverlayContextView(delegate: IDelegate, mode?: 'interactive' | 'focus'): { close(): void; setMode?(mode: 'interactive' | 'focus'): void } | undefined;
	hideContextView(data?: unknown): void;
	layout(): void;
}

let nativeOverlayHost: INativeOverlayHost | undefined;
const onDidChangeNativeOverlayHostEmitter = new Emitter<INativeOverlayHost | undefined>();
export const onDidChangeNativeOverlayHost = onDidChangeNativeOverlayHostEmitter.event;

export function setNativeOverlayHost(host: INativeOverlayHost | undefined): void {
	if (nativeOverlayHost === host) {
		return;
	}
	nativeOverlayHost = host;
	onDidChangeNativeOverlayHostEmitter.fire(host);
}

export function clearNativeOverlayHost(host: INativeOverlayHost): void {
	if (nativeOverlayHost === host) {
		nativeOverlayHost = undefined;
		onDidChangeNativeOverlayHostEmitter.fire(undefined);
	}
}

export function getNativeOverlayHost(): INativeOverlayHost | undefined {
	return nativeOverlayHost;
}
