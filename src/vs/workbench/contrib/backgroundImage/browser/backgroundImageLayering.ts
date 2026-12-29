/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';

const WORKBENCH_CLASS = 'monaco-workbench';
const OVERLAY_CONTENT_CLASS = 'webview-overlay-content';
const WEBVIEW_IFRAME_CLASS = 'webview';
const WEBVIEW_VIEW_PURPOSE_FRAGMENT = 'purpose=webviewView';
const MODAL_EDITOR_CLASS = 'monaco-modal-editor-block';

/** Marks an overlay root that hosts a non-sidebar webview, such as an editor webview. */
const EDITOR_OVERLAY_MARKER_CLASS = 'workbench-background-image-editor-overlay';
/** Marks an overlay root that hosts a sidebar webview (`purpose=webviewView`). */
const WEBVIEW_VIEW_OVERLAY_MARKER_CLASS = 'workbench-background-image-webview-view-overlay';
/** Body state class indicating that at least one editor webview overlay is mounted. */
const EDITOR_WEBVIEW_ACTIVE_CLASS = 'workbench-background-image-editor-webview-active';
/** Body state class indicating that a modal editor block is mounted. */
const MODAL_EDITOR_ACTIVE_CLASS = 'workbench-background-image-modal-editor-active';

interface IOverlayRootState {
	readonly root: Element;
	readonly observer: MutationObserver;
	hasEditorWebview: boolean;
	hasWebviewView: boolean;
}

/**
 * Tracks the workbench-level elements that participate in the background image stacking rules.
 * The state is exposed as classes so the stylesheet can avoid `:has()` selectors, which would
 * invalidate the whole workbench on every chat/layout DOM mutation.
 */
export class WorkbenchBackgroundImageLayeringTracker extends Disposable {

	private readonly overlayRoots = new Map<Element, IOverlayRootState>();
	private workbench: HTMLElement | undefined;
	private workbenchObserver: MutationObserver | undefined;
	private bodyObserver: MutationObserver | undefined;

	constructor(private readonly container: HTMLElement) {
		super();

		const workbench = container.querySelector<HTMLElement>(`.${WORKBENCH_CLASS}`);
		if (workbench) {
			this.attachWorkbench(workbench);
		} else {
			this.bodyObserver = new MutationObserver(() => {
				const found = container.querySelector<HTMLElement>(`.${WORKBENCH_CLASS}`);
				if (found) {
					this.bodyObserver?.disconnect();
					this.bodyObserver = undefined;
					this.attachWorkbench(found);
				}
			});
			this.bodyObserver.observe(container, { childList: true });
		}

		this._register(toDisposable(() => this.disposeTracking()));
	}

	private attachWorkbench(workbench: HTMLElement): void {
		this.workbench = workbench;
		this.workbenchObserver = new MutationObserver(records => this.handleWorkbenchMutations(records));
		this.workbenchObserver.observe(workbench, { childList: true });

		for (const child of workbench.children) {
			this.considerWorkbenchChild(child);
		}
		this.updateAggregateState();
	}

	private handleWorkbenchMutations(records: MutationRecord[]): void {
		let changed = false;
		for (const record of records) {
			for (const node of record.addedNodes) {
				if (node instanceof Element) {
					this.considerWorkbenchChild(node);
					changed = true;
				}
			}
			for (const node of record.removedNodes) {
				if (node instanceof Element) {
					this.removeWorkbenchChild(node);
					changed = true;
				}
			}
		}

		if (changed) {
			this.updateAggregateState();
		}
	}

	private considerWorkbenchChild(child: Element): void {
		if (child.tagName === 'DIV' && this.hasDirectOverlayContent(child)) {
			this.trackOverlayRoot(child);
		}
	}

	private removeWorkbenchChild(child: Element): void {
		const state = this.overlayRoots.get(child);
		if (!state) {
			return;
		}

		state.observer.disconnect();
		state.root.classList.remove(EDITOR_OVERLAY_MARKER_CLASS, WEBVIEW_VIEW_OVERLAY_MARKER_CLASS);
		this.overlayRoots.delete(child);
	}

	private hasDirectOverlayContent(root: Element): boolean {
		for (const child of root.children) {
			if (child.classList.contains(OVERLAY_CONTENT_CLASS)) {
				return true;
			}
		}
		return false;
	}

	private trackOverlayRoot(root: Element): void {
		if (this.overlayRoots.has(root)) {
			return;
		}

		const observer = new MutationObserver(() => this.evaluateOverlayRoot(root));
		observer.observe(root, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ['src']
		});

		this.overlayRoots.set(root, { root, observer, hasEditorWebview: false, hasWebviewView: false });
		this.evaluateOverlayRoot(root);
	}

	private evaluateOverlayRoot(root: Element): void {
		const state = this.overlayRoots.get(root);
		if (!state) {
			return;
		}

		let hasEditorWebview = false;
		let hasWebviewView = false;
		for (const content of root.children) {
			if (!content.classList.contains(OVERLAY_CONTENT_CLASS)) {
				continue;
			}
			for (const child of content.children) {
				if (child.tagName !== 'IFRAME' || !child.classList.contains(WEBVIEW_IFRAME_CLASS)) {
					continue;
				}
				const src = child.getAttribute('src') ?? '';
				if (src.includes(WEBVIEW_VIEW_PURPOSE_FRAGMENT)) {
					hasWebviewView = true;
				} else {
					hasEditorWebview = true;
				}
			}
		}

		if (state.hasEditorWebview === hasEditorWebview && state.hasWebviewView === hasWebviewView) {
			return;
		}

		state.hasEditorWebview = hasEditorWebview;
		state.hasWebviewView = hasWebviewView;
		root.classList.toggle(EDITOR_OVERLAY_MARKER_CLASS, hasEditorWebview);
		root.classList.toggle(WEBVIEW_VIEW_OVERLAY_MARKER_CLASS, hasWebviewView);
		this.updateAggregateState();
	}

	private updateAggregateState(): void {
		let hasEditorWebview = false;
		for (const state of this.overlayRoots.values()) {
			if (state.hasEditorWebview) {
				hasEditorWebview = true;
				break;
			}
		}

		let hasModalEditor = false;
		if (this.workbench) {
			for (const child of this.workbench.children) {
				if (child.classList.contains(MODAL_EDITOR_CLASS)) {
					hasModalEditor = true;
					break;
				}
			}
		}

		this.container.classList.toggle(EDITOR_WEBVIEW_ACTIVE_CLASS, hasEditorWebview);
		this.container.classList.toggle(MODAL_EDITOR_ACTIVE_CLASS, hasModalEditor);
	}

	private disposeTracking(): void {
		this.bodyObserver?.disconnect();
		this.workbenchObserver?.disconnect();
		for (const state of this.overlayRoots.values()) {
			state.observer.disconnect();
			state.root.classList.remove(EDITOR_OVERLAY_MARKER_CLASS, WEBVIEW_VIEW_OVERLAY_MARKER_CLASS);
		}
		this.overlayRoots.clear();
		this.container.classList.remove(EDITOR_WEBVIEW_ACTIVE_CLASS, MODAL_EDITOR_ACTIVE_CLASS);
	}
}
