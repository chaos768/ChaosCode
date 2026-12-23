/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ContextView } from '../../../base/browser/ui/contextview/contextview.js';
import type { IDisposable } from '../../../base/common/lifecycle.js';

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
	createHoverContextView(mode: NativeOverlayMode): ContextView | undefined;
	adopt(element: HTMLElement, options?: INativeOverlayAdoptOptions): INativeOverlayAdoption | undefined;
	refresh(): void;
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
