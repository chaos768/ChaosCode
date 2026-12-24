/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Menu } from '../../../../base/browser/ui/menu/menu.js';
import { defaultMenuStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { ContextView, ContextViewDOMPosition, IDelegate } from '../../../../base/browser/ui/contextview/contextview.js';
import { cloneGlobalStylesheets, isGlobalStylesheet } from '../../../../base/browser/domStylesheets.js';
import { mainWindow, ensureCodeWindow } from '../../../../base/browser/window.js';
import { getZoomFactor, onDidChangeZoomLevel } from '../../../../base/browser/browser.js';
import { Emitter } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { ipcRenderer } from '../../../../base/parts/sandbox/electron-browser/globals.js';
import type { IContextViewDelegate, IContextViewService, IOpenContextView } from '../../../../platform/contextview/browser/contextView.js';
import { clearNativeOverlayHost, INativeOverlayAdoption, INativeOverlayAdoptOptions, INativeOverlayHost, NativeOverlayMode } from '../../../../base/browser/nativeOverlayHost.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { isEditableElement, registerExternalFocusChecker } from '../../../../base/browser/dom.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IContextKey, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { InputFocusedContext } from '../../../../platform/contextkey/common/contextkeys.js';

const ticketChannel = 'vscode:pageMenuTicket';
const shapeChannel = 'vscode:pageMenuShape';
const zoomChannel = 'vscode:pageMenuZoom';
const pasteChannel = 'vscode:pageMenuPaste';
const styleTimeout = 2500;
const prewarmDelay = 400;
const maxRegions = 64;
const menuSelector = '.monaco-menu-container, .monaco-submenu';
const hoverSelector = '.workbench-hover, .workbench-hover-pointer';
const editorHoverSelector = '.monaco-resizable-hover';
const workbenchSelector = '.monaco-workbench';

const overlayCss = `
html, body { background: transparent !important; background-color: transparent !important; background-image: none !important; margin: 0 !important; padding: 0 !important; width: 100% !important; height: 100% !important; overflow: hidden !important; }
html::before, html::after, body::before, body::after { display: none !important; content: none !important; }
body { clip-path: none !important; }
*, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
.chaos-page-overlay-root { position: relative !important; width: 100% !important; height: 100% !important; overflow: hidden !important; contain: none !important; background: transparent !important; background-color: transparent !important; background-image: none !important; }
.chaos-page-overlay-root::before, .chaos-page-overlay-root::after { display: none !important; content: none !important; }
.chaos-page-overlay-layer { position: fixed !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; background-color: transparent !important; background-image: none !important; overflow: visible !important; pointer-events: none !important; z-index: 50; }
.chaos-page-overlay-layer.monaco-editor { background-color: transparent !important; color: var(--vscode-editor-foreground); contain: none !important; }
.chaos-page-overlay-layer.chaos-page-overlay-offset { inset: auto !important; width: 0 !important; height: 0 !important; }
.chaos-page-overlay-adopted { pointer-events: auto !important; }
.chaos-page-overlay-layer > .menubar-menu-items-holder { position: fixed !important; z-index: 2000 !important; }
.chaos-page-overlay-layer > .menubar-menu-items-holder.monaco-menu-container { outline: 0 !important; border: none !important; }
.chaos-page-overlay-layer > .menubar-menu-items-holder.monaco-menu-container :focus { outline: 0 !important; }
.chaos-page-overlay-layer > .tabbed-action-list-overflow-menu { position: fixed !important; z-index: 2000 !important; }
.chaos-page-overlay-root > .context-view.monaco-menu-container:not(.monaco-submenu) > .monaco-scrollable-element,
.chaos-page-overlay-root > .chaos-page-overlay-layer > .monaco-menu-container:not(.monaco-submenu) > .monaco-scrollable-element {
	animation: chaos-overlay-popup-open 220ms cubic-bezier(0.22, 1, 0.36, 1) backwards !important;
	transform-origin: top left;
}
.chaos-page-overlay-root > .context-view.monaco-menu-container.right:not(.monaco-submenu) > .monaco-scrollable-element { transform-origin: top right; }
.chaos-page-overlay-root > .context-view.monaco-menu-container.top:not(.monaco-submenu) > .monaco-scrollable-element { transform-origin: bottom left; }
.chaos-page-overlay-root > .context-view.monaco-menu-container.top.right:not(.monaco-submenu) > .monaco-scrollable-element { transform-origin: bottom right; }
.chaos-page-overlay-root .quick-input-widget:not(.quick-input-widget-overlay) {
	animation: chaos-overlay-popup-open 220ms cubic-bezier(0.22, 1, 0.36, 1) backwards !important;
	transform-origin: top center;
}
@keyframes chaos-overlay-popup-open {
	0% { opacity: 0; transform: scale(0.97); }
	100% { opacity: 1; transform: scale(1); }
}
`;

interface IAdoptionRecord {
	readonly element: HTMLElement;
	readonly wrapper: HTMLElement;
	readonly originalParent: Node | null;
	readonly originalNextSibling: Node | null;
	readonly offsetElement: HTMLElement | undefined;
	mode: NativeOverlayMode;
	disposed: boolean;
	adoption: INativeOverlayAdoption;
}

interface IHoverView {
	readonly view: ContextView;
	mode: NativeOverlayMode;
}

/** One shaped native window per workbench, hosting menus, hovers and adopted popup DOM. */
export class PageMenuOverlay implements IContextViewService, INativeOverlayHost {
	declare readonly _serviceBrand: undefined;
	private inputFocusedKey?: IContextKey<boolean>;
	private child?: Window;
	private root?: HTMLElement;
	private view?: ContextView;
	private domView?: ContextView;
	private domViewVisible = false;
	private domViewToken = 0;
	private injectedStyle?: HTMLStyleElement;
	private opening?: Promise<boolean>;
	private prewarmTimer?: number;
	private appearanceFrame?: number;
	private shapeFrame?: number;
	private prewarmed = false;
	private globalStylesClones?: { dispose(): void };
	private globalStyles: Node[] = [];
	private menuToken = 0;
	private readonly resources = new DisposableStore();
	private readonly onDidChangeContainerEmitter = new Emitter<HTMLElement | undefined>();
	readonly onDidChangeContainer = this.onDidChangeContainerEmitter.event;
	private readonly styleClones = new Map<Node, Node>();
	private readonly hoverViews = new Map<HTMLElement, IHoverView>();
	private readonly adoptions = new Map<HTMLElement, IAdoptionRecord>();
	private revision = 0;
	private active = false;
	private contextViewMode: NativeOverlayMode = 'passive';
	private collectContextView = false;
	private suppressHideRefresh = false;
	private refreshSuspended = 0;
	private pendingRefresh = false;
	private pendingRefreshForce = false;
	private releasing = false;
	private lastShape = '';
	private disposed = false;

	constructor(
		private readonly keybindingService?: IKeybindingService,
		contextKeyService?: IContextKeyService,
	) {
		if (contextKeyService) {
			this.inputFocusedKey = InputFocusedContext.bindTo(contextKeyService);
		}
	}

	get isReady(): boolean {
		return !this.disposed && !!this.child && !this.child.closed && !!this.root && !!this.view;
	}

	get hasFocus(): boolean {
		return !this.disposed && !!this.child && !this.child.closed && this.child.document.visibilityState !== 'hidden' && this.child.document.hasFocus();
	}

	async triggerPaste(): Promise<boolean> {
		if (!this.isReady || !this.child || this.child.closed || !this.child.document.hasFocus()) {
			return false;
		}
		let active = this.child.document.activeElement;
		while (active?.shadowRoot?.activeElement) {
			active = active.shadowRoot.activeElement;
		}
		if (!active || active === this.child.document.body) {
			return false;
		}
		try {
			return await ipcRenderer.invoke(pasteChannel) === true;
		} catch (error) {
			console.warn('Overlay paste failed', error);
			return false;
		}
	}

	isOverlayElement(element: Node | null | undefined): boolean {
		return !!element && !!this.child && !this.child.closed && element.ownerDocument === this.child.document;
	}

	getOverlayContainer(): HTMLElement | undefined {
		return this.isReady ? this.root : undefined;
	}

	runWithoutRefresh(run: () => void): void {
		this.refreshSuspended++;
		try {
			run();
		} finally {
			this.refreshSuspended--;
			if (!this.refreshSuspended && this.pendingRefresh) {
				const force = this.pendingRefreshForce;
				this.pendingRefresh = false;
				this.pendingRefreshForce = false;
				this.updateShape(true, force);
			}
		}
	}

	/** Create the hidden helper window ahead of the first popup so showing is instant. */
	prewarm(): void {
		if (this.disposed || this.prewarmed || this.opening) {
			return;
		}
		const tryWarm = () => {
			if (this.disposed) {
				return;
			}
			const workbench = mainWindow.document.querySelector(workbenchSelector);
			if (!workbench || mainWindow.document.readyState === 'loading') {
				this.prewarmTimer = mainWindow.setTimeout(tryWarm, 250);
				return;
			}
			this.prewarmed = true;
			void this.openChild();
		};
		this.prewarmTimer = mainWindow.setTimeout(tryWarm, prewarmDelay);
	}

	private openChild(): Promise<boolean> {
		if (!this.opening) {
			this.opening = this.create().catch(error => {
				console.warn('Page menu unavailable', error);
				this.release();
				return false;
			}).finally(() => {
				this.opening = undefined;
			});
		}
		return this.opening;
	}

	cancel(): void {
		this.revision++;
		this.active = false;
		this.contextViewMode = 'passive';
		this.hideContextView(true);
		if (!this.suppressHideRefresh) {
			this.refresh();
		}
	}

	open(show: () => void, fallback: () => void): void {
		this.suppressHideRefresh = true;
		try {
			this.cancel();
			const request = this.revision;
			if (this.isReady) {
				try {
					void this.syncStyles().catch(error => console.warn('Overlay style sync failed', error));
					this.syncAppearance();
					show();
				} catch (error) {
					console.warn('Page menu unavailable', error);
					this.release();
					fallback();
				}
				return;
			}
			void this.openAsync(request, show, fallback);
		} finally {
			this.suppressHideRefresh = false;
		}
	}

	private async openAsync(request: number, show: () => void, fallback: () => void): Promise<void> {
		const ready = await this.openChild();
		if (this.disposed || request !== this.revision) {
			return;
		}
		if (!ready || !this.isReady) {
			fallback();
			return;
		}
		void this.syncStyles().catch(error => console.warn('Overlay style sync failed', error));
		this.syncAppearance();
		show();
	}

	private async create(): Promise<boolean> {
		if (this.isReady && Math.abs(this.child!.innerWidth - mainWindow.innerWidth) <= 1 && Math.abs(this.child!.innerHeight - mainWindow.innerHeight) <= 1) {
			return true;
		}
		this.release();
		if (this.disposed) {
			return false;
		}
		const ticket = await ipcRenderer.invoke(ticketChannel);
		if (this.disposed || typeof ticket !== 'string') {
			return false;
		}
		const child = mainWindow.open('about:blank', ticket, 'popup=yes');
		if (!child) {
			return false;
		}
		this.child = child;
		ensureCodeWindow(child, -mainWindow.vscodeWindowId);
		// The overlay is not part of the registered workbench windows, so report it
		// as an external focus owner to keep `getActiveDocument`/`getActiveElement`
		// pointing at the popup content while it owns focus.
		this.resources.add(registerExternalFocusChecker(() => ({
			hasFocus: !child.closed && child.document.hasFocus(),
			window: !child.closed ? child : undefined,
		})));
		this.syncZoom();
		Menu.ensureGlobalStyleSheet(defaultMenuStyles);

		const doc = child.document;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.defaultPrevented || e.isComposing || !this.keybindingService) {
				return;
			}
			const keyEvent = new StandardKeyboardEvent(e);
			if (this.keybindingService.dispatchEvent(keyEvent, e.target as HTMLElement)) {
				keyEvent.preventDefault();
			}
		};
		const onFocusIn = (e: FocusEvent) => {
			const target = e.target as Node | null;
			if (this.inputFocusedKey && target && target.nodeType === 1) {
				this.inputFocusedKey.set(isEditableElement(target as Element));
			}
		};
		const onChildBlur = () => {
			mainWindow.setTimeout(() => {
				if (this.releasing || this.disposed || !this.child || this.child.closed || this.child.document.hasFocus() || !this.inputFocusedKey) {
					return;
				}
				this.inputFocusedKey.set(mainWindow.document.hasFocus() && !!mainWindow.document.activeElement && isEditableElement(mainWindow.document.activeElement));
			}, 0);
			// Losing focus to the workbench window keeps the context view alive until its trigger
			// handles the click; losing focus to anything else dismisses it.
			mainWindow.setTimeout(() => {
				if (this.releasing || this.disposed || !this.child || this.child.closed) {
					return;
				}
				if (this.collectContextView && !this.child.document.hasFocus() && !mainWindow.document.hasFocus()) {
					this.hideContextView();
				}
			}, 150);
		};
		// A workbench click activates the parent window before the component's focusout
		// handlers run; keep those handlers from hiding a popup whose trigger is about to
		// handle the click (and possibly toggle the popup closed instead of reopening it).
		const onFocusLoss = (e: FocusEvent) => {
			// Only suppress the real focus loss caused by activating the workbench window;
			// synthetic focus loss dispatched by the context view host is intentional.
			if (e.isTrusted && this.collectContextView && !doc.hasFocus() && e.relatedTarget === null) {
				e.stopImmediatePropagation();
			}
		};
		doc.addEventListener('focusout', onFocusLoss, true);
		doc.addEventListener('blur', onFocusLoss, true);
		child.addEventListener('keydown', onKeyDown);
		doc.addEventListener('focusin', onFocusIn, true);
		child.addEventListener('blur', onChildBlur);
		this.resources.add({ dispose: () => {
			doc.removeEventListener('focusout', onFocusLoss, true);
			doc.removeEventListener('blur', onFocusLoss, true);
		} });
		const injectedStyle = this.injectedStyle = doc.createElement('style');
		injectedStyle.textContent = overlayCss;
		injectedStyle.setAttribute('data-chaos-overlay-style', '');
		try {
			await this.syncStyles(true);
		} catch (error) {
			console.warn('Page menu unavailable', error);
			this.release();
			return false;
		}
		if (this.disposed || child.closed) {
			return false;
		}

		const root = this.root = doc.body.appendChild(doc.createElement('div'));
		root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;background:transparent';
		// Create the context view before cloning global stylesheets so its global styles exist in the helper.
		this.view = new ContextView(root, ContextViewDOMPosition.ABSOLUTE);
		this.resources.add(this.view);
		this.globalStyles = this.getGlobalStyles();
		this.globalStylesClones = cloneGlobalStylesheets(child);
		doc.head.appendChild(injectedStyle);
		this.syncAppearance();

		const shape = new MutationObserver(() => this.updateShape(false));
		shape.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'], characterData: true });
		const appearance = new MutationObserver(() => {
			this.syncStyles();
			this.scheduleAppearance();
		});
		appearance.observe(mainWindow.document.head, { childList: true, characterData: true, subtree: true });
		const workbench = mainWindow.document.querySelector(workbenchSelector);
		if (workbench) {
			appearance.observe(workbench, { attributes: true, attributeFilter: ['class', 'style'] });
		}
		const refreshShape = () => this.refresh(true);
		const onPopupAnimationEnd = (e: AnimationEvent) => {
			if (e.animationName === 'chaos-overlay-popup-open') {
				this.refresh(true);
			}
		};
		root.addEventListener('animationend', onPopupAnimationEnd, true);
		root.addEventListener('animationcancel', onPopupAnimationEnd, true);
		const cancel = () => this.cancel();
		const onMainPointerDown = () => {
			// Generic context views close through their own focus/toggle handlers or the
			// capture-phase click in ContextViewHandler; canceling here would hide a
			// popup before its trigger's mousedown can toggle it closed.
			if (this.collectContextView) {
				return;
			}
			this.cancel();
		};
		const blurThenRefresh = () => {
			mainWindow.setTimeout(() => {
				if (!this.releasing && !this.disposed) {
					this.refresh(true);
				}
			}, 10);
		};
		mainWindow.addEventListener('pointerdown', onMainPointerDown, true);
		mainWindow.addEventListener('resize', cancel);
		mainWindow.addEventListener('focus', refreshShape);
		mainWindow.addEventListener('blur', blurThenRefresh);
		child.addEventListener('resize', refreshShape);
		child.addEventListener('blur', blurThenRefresh);
		child.addEventListener('pagehide', cancel);
		const zoomListener = onDidChangeZoomLevel(windowId => {
			if (windowId === mainWindow.vscodeWindowId) {
				this.syncZoom();
			}
		});
		this.resources.add(zoomListener);
		this.resources.add({ dispose: () => {
			shape.disconnect();
			appearance.disconnect();
			if (this.appearanceFrame !== undefined) {
				mainWindow.cancelAnimationFrame(this.appearanceFrame);
				this.appearanceFrame = undefined;
			}
			if (this.shapeFrame !== undefined) {
				mainWindow.cancelAnimationFrame(this.shapeFrame);
				this.shapeFrame = undefined;
			}
			mainWindow.removeEventListener('pointerdown', onMainPointerDown, true);
			mainWindow.removeEventListener('resize', cancel);
			mainWindow.removeEventListener('focus', refreshShape);
			mainWindow.removeEventListener('blur', blurThenRefresh);
			child.removeEventListener('resize', refreshShape);
			child.removeEventListener('blur', blurThenRefresh);
			child.removeEventListener('pagehide', cancel);
			root.removeEventListener('animationend', onPopupAnimationEnd, true);
			root.removeEventListener('animationcancel', onPopupAnimationEnd, true);
			child.removeEventListener('keydown', onKeyDown);
			doc.removeEventListener('focusin', onFocusIn, true);
			child.removeEventListener('blur', onChildBlur);
		} });
		this.syncZoom();
		this.onDidChangeContainerEmitter.fire(root);
		return true;
	}

	private syncZoom(): void {
		if (this.releasing || this.disposed || !this.child || this.child.closed) {
			return;
		}
		ipcRenderer.send(zoomChannel, getZoomFactor(mainWindow));
	}

	private scheduleAppearance(): void {
		if (this.appearanceFrame !== undefined || !this.isReady) {
			return;
		}
		this.appearanceFrame = mainWindow.requestAnimationFrame(() => {
			this.appearanceFrame = undefined;
			if (this.isReady) {
				this.syncAppearance();
				this.updateShape(false);
			}
		});
	}

	private getGlobalStyles(): Node[] {
		return Array.from(mainWindow.document.head.querySelectorAll('style')).filter(node => isGlobalStylesheet(node));
	}

	private refreshGlobalStylesIfNeeded(): void {
		if (!this.root || !this.child || this.child.closed) {
			return;
		}
		const globals = this.getGlobalStyles();
		if (globals.length === this.globalStyles.length && globals.every((node, index) => node === this.globalStyles[index])) {
			return;
		}
		this.globalStyles = globals;
		this.globalStylesClones?.dispose();
		this.globalStylesClones = cloneGlobalStylesheets(this.child);
		const head = this.child.document.head;
		if (this.injectedStyle?.parentNode === head) {
			head.appendChild(this.injectedStyle);
		}
	}

	private syncStyles(awaitLinks = false): Promise<void> {
		if (!this.child || this.child.closed) {
			return Promise.resolve();
		}
		this.refreshGlobalStylesIfNeeded();
		const doc = this.child.document;
		const pending: Promise<void>[] = [];
		const current = new Set<Node>();
		for (const node of Array.from(mainWindow.document.head.querySelectorAll('link[rel="stylesheet"],style'))) {
			if (isGlobalStylesheet(node)) {
				continue;
			}
			current.add(node);
			let clone = this.styleClones.get(node);
			if (!clone) {
				clone = node.cloneNode(true) as HTMLElement;
				if (node.tagName === 'LINK' && awaitLinks) {
					const link = clone as HTMLLinkElement;
					pending.push(new Promise<void>((resolve, reject) => {
						link.onload = () => resolve();
						link.onerror = () => reject(new Error('Overlay style failed to load'));
					}));
				}
				const reference = this.injectedStyle?.parentNode === doc.head ? this.injectedStyle : null;
				doc.head.insertBefore(clone, reference);
				this.styleClones.set(node, clone);
			} else if (node.tagName === 'STYLE') {
				if (clone.textContent !== node.textContent) {
					clone.textContent = node.textContent;
				}
			}
		}
		for (const [source, clone] of Array.from(this.styleClones)) {
			if (!current.has(source)) {
				clone.parentNode?.removeChild(clone);
				this.styleClones.delete(source);
			}
		}
		if (!awaitLinks || !pending.length) {
			return Promise.resolve();
		}
		let timer: number | undefined;
		return Promise.race([Promise.all(pending).then(() => undefined), new Promise<never>((_, reject) => {
			timer = mainWindow.setTimeout(() => reject(new Error('Overlay stylesheet timeout')), styleTimeout);
		})]).finally(() => mainWindow.clearTimeout(timer));
	}

	private stripMotion(className: string): string {
		return className.split(/\s+/).filter(name => name && name !== 'monaco-enable-motion').join(' ');
	}

	private syncAppearance(): void {
		if (!this.root || !this.child || this.child.closed) {
			return;
		}
		const source = mainWindow.document;
		const doc = this.root.ownerDocument;
		const workbench = source.querySelector<HTMLElement>(workbenchSelector) ?? source.body;
		doc.documentElement.className = this.stripMotion(source.documentElement.className);
		doc.body.className = this.stripMotion(source.body.className);
		this.root.className = `${this.stripMotion(workbench.className)} chaos-page-overlay-root`.trim();

		const theme = mainWindow.getComputedStyle(workbench);
		let menuBackground = '';
		let hoverBackground = '';
		for (const name of Array.from(theme)) {
			if (!name.startsWith('--vscode-')) {
				continue;
			}
			const value = theme.getPropertyValue(name).trim();
			if (!value) {
				continue;
			}
			if (name === '--vscode-menu-background') {
				menuBackground = value;
			} else if (name === '--vscode-editorHoverWidget-background') {
				hoverBackground = value;
			}
			this.root.style.setProperty(name, value);
		}

		const highContrast = workbench.classList.contains('hc-black') || workbench.classList.contains('hc-light');
		const frostedGlass = !highContrast && workbench.classList.contains('modern-ui-frosted-glass');
		if (frostedGlass) {
			const configured = parseFloat(theme.getPropertyValue('--modern-ui-glass-opacity'));
			const opacity = Number.isFinite(configured) ? Math.min(Math.max(configured, 50), 75) : 75;
			this.root.style.setProperty('--modern-ui-glass-opacity', `${opacity}%`);
		} else {
			this.root.style.removeProperty('--modern-ui-glass-opacity');
		}
		if (!highContrast && !frostedGlass) {
			if (menuBackground) {
				this.root.style.setProperty('--vscode-menu-background', `color-mix(in srgb, ${menuBackground} 78%, transparent)`);
			}
			if (hoverBackground) {
				this.root.style.setProperty('--vscode-editorHoverWidget-background', `color-mix(in srgb, ${hoverBackground} 78%, transparent)`);
			}
		}
	}

	private applyOffset(record: IAdoptionRecord): void {
		if (!record.offsetElement) {
			return;
		}
		const rect = record.offsetElement.getBoundingClientRect();
		record.wrapper.style.setProperty('left', `${rect.left}px`, 'important');
		record.wrapper.style.setProperty('top', `${rect.top}px`, 'important');
	}

	private hasFocusWithin(): boolean {
		if (!this.root) {
			return false;
		}
		if (this.domViewVisible) {
			return true;
		}
		if (this.root.querySelector('.workbench-hover-container:focus-within, .monaco-resizable-hover:focus-within, .chaos-page-overlay-adopted:focus-within')) {
			return true;
		}
		for (const entry of this.hoverViews.values()) {
			if (entry.mode === 'focus' && entry.view.getViewElement().isConnected) {
				return true;
			}
		}
		for (const record of this.adoptions.values()) {
			if (record.mode === 'focus' && !record.disposed) {
				return true;
			}
		}
		return false;
	}

	/** Layout box ignoring a scale-only open animation, so the native shape never lags behind the scaled content. */
	private layoutRect(element: HTMLElement): { left: number; top: number; right: number; bottom: number; x: number; y: number; width: number; height: number } {
		const rect = element.getBoundingClientRect();
		const view = element.ownerDocument.defaultView;
		if (!view) {
			return rect;
		}
		const style = view.getComputedStyle(element);
		if (!style.transform || style.transform === 'none') {
			return rect;
		}
		const matrix = new DOMMatrixReadOnly(style.transform);
		const scaleX = matrix.a;
		const scaleY = matrix.d;
		if (Math.abs(matrix.b) > 0.001 || Math.abs(matrix.c) > 0.001 || Math.abs(matrix.e) > 0.001 || Math.abs(matrix.f) > 0.001 || !(scaleX > 0) || !(scaleY > 0)) {
			return rect;
		}
		const layoutWidth = rect.width / scaleX;
		const layoutHeight = rect.height / scaleY;
		const origin = style.transformOrigin.split(' ');
		const resolveOrigin = (value: string | undefined, size: number): number => {
			if (!value) {
				return 0;
			}
			return value.endsWith('%') ? parseFloat(value) / 100 * size : parseFloat(value) || 0;
		};
		const originX = resolveOrigin(origin[0], layoutWidth);
		const originY = resolveOrigin(origin[1], layoutHeight);
		const x = rect.x - originX * (1 - scaleX);
		const y = rect.y - originY * (1 - scaleY);
		return { x, y, left: x, top: y, width: layoutWidth, height: layoutHeight, right: x + layoutWidth, bottom: y + layoutHeight };
	}

	private collectRect(element: HTMLElement, regions: { x: number; y: number; width: number; height: number }[], seen: Set<string>, viewportWidth: number, viewportHeight: number): boolean {
		if (!element.isConnected || regions.length >= maxRegions) {
			return false;
		}
		if (!element.checkVisibility({ visibilityProperty: true })) {
			return false;
		}
		const rect = this.layoutRect(element);
		if (!(rect.width > 0) || !(rect.height > 0) || rect.right <= 0 || rect.bottom <= 0 || rect.left >= viewportWidth || rect.top >= viewportHeight) {
			return false;
		}
		const x = Math.round(rect.x * 100) / 100;
		const y = Math.round(rect.y * 100) / 100;
		const width = Math.round(rect.width * 100) / 100;
		const height = Math.round(rect.height * 100) / 100;
		const key = `${x},${y},${width},${height}`;
		if (!seen.has(key)) {
			seen.add(key);
			regions.push({ x, y, width, height });
		}
		return true;
	}

	refresh(force = false): void {
		if (this.refreshSuspended) {
			this.pendingRefresh = true;
			this.pendingRefreshForce ||= force;
			return;
		}
		this.updateShape(true, force);
	}

	private updateShape(immediate: boolean, force = false): void {
		if (this.refreshSuspended) {
			this.pendingRefresh = true;
			this.pendingRefreshForce ||= force;
			return;
		}
		if (this.releasing || !this.root || !this.child || this.child.closed) {
			return;
		}
		for (const [element, entry] of Array.from(this.hoverViews)) {
			if (!entry.view.getViewElement().isConnected) {
				this.hoverViews.delete(element);
			}
		}
		for (const record of this.adoptions.values()) {
			if (!record.disposed) {
				this.applyOffset(record);
			}
		}

		const root = this.root;
		const viewportWidth = this.child.innerWidth;
		const viewportHeight = this.child.innerHeight;
		const regions: { x: number; y: number; width: number; height: number }[] = [];
		const seen = new Set<string>();
		let hasHover = false;

		for (const element of Array.from(root.querySelectorAll<HTMLElement>(menuSelector))) {
			this.collectRect(element, regions, seen, viewportWidth, viewportHeight);
		}
		if (this.collectContextView) {
			const viewElement = this.view?.getViewElement();
			if (viewElement) {
				this.collectRect(viewElement, regions, seen, viewportWidth, viewportHeight);
				for (const child of Array.from(viewElement.children)) {
					if (child instanceof HTMLElement && !child.classList.contains('context-view-block')) {
						this.collectRect(child, regions, seen, viewportWidth, viewportHeight);
					}
				}
			}
		}
		if (this.domViewVisible && this.domView) {
			const viewElement = this.domView.getViewElement();
			if (this.collectRect(viewElement, regions, seen, viewportWidth, viewportHeight)) {
				for (const child of Array.from(viewElement.children)) {
					if (child instanceof HTMLElement && !child.classList.contains('context-view-block')) {
						this.collectRect(child, regions, seen, viewportWidth, viewportHeight);
					}
				}
			}
		}
		for (const element of Array.from(root.querySelectorAll<HTMLElement>(hoverSelector))) {
			if (this.collectRect(element, regions, seen, viewportWidth, viewportHeight)) {
				hasHover = true;
			}
		}
		for (const element of Array.from(root.querySelectorAll<HTMLElement>(editorHoverSelector))) {
			if (element.querySelector('.monaco-hover.hidden')) {
				continue;
			}
			if (this.collectRect(element, regions, seen, viewportWidth, viewportHeight)) {
				hasHover = true;
			}
		}
		for (const element of this.adoptions.keys()) {
			if (element.matches(editorHoverSelector) && element.querySelector('.monaco-hover.hidden')) {
				continue;
			}
			if (this.collectRect(element, regions, seen, viewportWidth, viewportHeight)) {
				hasHover = true;
			}
		}

		const mode: NativeOverlayMode = this.active || this.hasFocusWithin() ? 'focus' : this.contextViewMode === 'interactive' || hasHover ? 'interactive' : 'passive';
		const next = JSON.stringify([regions, viewportWidth, viewportHeight, mode]);
		if (!force && this.lastShape === next) {
			return;
		}
		this.lastShape = next;
		if (this.shapeFrame !== undefined) {
			mainWindow.cancelAnimationFrame(this.shapeFrame);
			this.shapeFrame = undefined;
		}
		const send = () => {
			if (this.releasing || !this.child || this.child.closed) {
				return;
			}
			if (this.lastShape !== next) {
				return;
			}
			ipcRenderer.send(shapeChannel, regions, viewportWidth, viewportHeight, mode);
		};
		if (immediate || !regions.length) {
			send();
		} else {
			this.shapeFrame = mainWindow.requestAnimationFrame(() => {
				this.shapeFrame = undefined;
				send();
			});
		}
	}

	createHoverContextView(mode: NativeOverlayMode): ContextView | undefined {
		if (!this.isReady || !this.root) {
			return undefined;
		}
		const view = new ContextView(this.root, ContextViewDOMPosition.ABSOLUTE);
		this.hoverViews.set(view.getViewElement(), { view, mode });
		return view;
	}

	adopt(element: HTMLElement, options?: INativeOverlayAdoptOptions): INativeOverlayAdoption | undefined {
		if (!this.isReady || !this.root) {
			return undefined;
		}
		const existing = this.adoptions.get(element);
		if (existing) {
			if (options?.mode) {
				existing.mode = options.mode;
			}
			return existing.adoption;
		}
		if (element.ownerDocument !== mainWindow.document) {
			return undefined;
		}
		const doc = this.root.ownerDocument;
		const originalParent = element.parentNode;
		const originalNextSibling = element.nextSibling;
		const wrapper = doc.createElement('div');
		wrapper.className = 'chaos-page-overlay-layer';
		if (options?.monacoEditor) {
			wrapper.classList.add('monaco-editor');
		}
		if (options?.offsetElement) {
			wrapper.classList.add('chaos-page-overlay-offset');
		}
		this.root.appendChild(wrapper);
		const record: IAdoptionRecord = {
			element,
			wrapper,
			originalParent,
			originalNextSibling,
			offsetElement: options?.offsetElement,
			mode: options?.mode ?? 'interactive',
			disposed: false,
			adoption: undefined!,
		};
		this.applyOffset(record);
		wrapper.appendChild(element);
		element.classList.add('chaos-page-overlay-adopted');
		const adoption: INativeOverlayAdoption = {
			element,
			get isDisposed(): boolean { return record.disposed; },
			setMode: mode => {
				if (!record.disposed && record.mode !== mode) {
					record.mode = mode;
					this.refresh();
				}
			},
			refresh: () => {
				if (!record.disposed) {
					this.refresh();
				}
			},
			dispose: () => {
				if (record.disposed) {
					return;
				}
				record.disposed = true;
				this.adoptions.delete(element);
				element.classList.remove('chaos-page-overlay-adopted');
				if (record.originalParent?.isConnected) {
					const next = record.originalNextSibling && record.originalNextSibling.parentNode === record.originalParent ? record.originalNextSibling : null;
					record.originalParent.insertBefore(element, next);
				} else {
					element.remove();
				}
				wrapper.remove();
				if (!this.releasing && !this.disposed) {
					this.refresh();
				}
			},
		};
		record.adoption = adoption;
		this.adoptions.set(element, record);
		this.refresh();
		return adoption;
	}

	showContextView(delegate: IContextViewDelegate, container?: HTMLElement, shadowRoot?: boolean, _useWindowContainerForShadowRoot?: boolean): IOpenContextView {
		if (delegate.hostAsPopover && container && this.isOverlayElement(container)) {
			return this.showDocumentContextView(delegate, container, shadowRoot);
		}
		this.hideDocumentContextView();
		return this.showContextViewInternal(delegate, 'focus', false);
	}

	private showDocumentContextView(delegate: IContextViewDelegate, container: HTMLElement, shadowRoot?: boolean): IOpenContextView {
		// Popover-hosted views keep focus and DOM ownership inside the element that
		// opened them (for example the quick input container), so render them in the
		// overlay document with the same popover semantics as the workbench DOM.
		this.hideContextView();
		const domPosition = shadowRoot ? ContextViewDOMPosition.POPOVER_SHADOW : ContextViewDOMPosition.POPOVER;
		let view = this.domView;
		if (!view) {
			view = this.domView = new ContextView(container, domPosition);
		} else {
			view.setContainer(container, domPosition);
		}
		const token = ++this.domViewToken;
		this.domViewVisible = true;
		view.show({
			...delegate,
			onHide: data => {
				if (this.domViewToken === token) {
					this.domViewVisible = false;
				}
				delegate.onHide?.(data);
			}
		});
		this.refresh();
		const openContextView: IOpenContextView = {
			close: () => {
				if (this.domViewToken === token) {
					this.hideDocumentContextView();
				}
			}
		};
		return openContextView;
	}

	private hideDocumentContextView(data?: unknown): void {
		this.domViewToken++;
		this.domViewVisible = false;
		this.domView?.hide(data, true);
	}

	showOverlayContextView(delegate: IDelegate, mode: 'interactive' | 'focus' = 'focus'): { close(): void; setMode(mode: 'interactive' | 'focus'): void } | undefined {
		if (!this.isReady || !this.view) {
			return undefined;
		}
		this.hideDocumentContextView();
		return this.showContextViewInternal(delegate, mode, true);
	}

	private showContextViewInternal(delegate: IDelegate, mode: 'interactive' | 'focus', collectView: boolean): IOpenContextView & { setMode(mode: 'interactive' | 'focus'): void } {
		const view = this.view!;
		const revision = this.revision;
		const menuToken = ++this.menuToken;
		this.active = mode === 'focus';
		this.contextViewMode = mode;
		this.collectContextView = collectView;
		view.show({ ...delegate, closeAnimation: undefined, onHide: data => {
			if (this.menuToken === menuToken) {
				this.active = false;
				this.contextViewMode = 'passive';
				this.collectContextView = false;
				if (!this.suppressHideRefresh) {
					this.refresh();
				}
			}
			delegate.onHide?.(data);
		} });
		this.refresh();
		return {
			close: () => { if (revision === this.revision) { this.hideContextView(); } },
			setMode: nextMode => {
				if (this.menuToken === menuToken) {
					this.active = nextMode === 'focus';
					this.contextViewMode = nextMode;
					this.refresh();
				}
			},
		};
	}

	getContextViewElement(): HTMLElement { return this.domViewVisible ? this.domView!.getViewElement() : this.view!.getViewElement(); }
	layout(): void {
		if (this.domViewVisible && this.domView) {
			this.domView.layout();
			return;
		}
		this.view?.layout();
	}
	hideContextView(data?: unknown): void {
		this.hideDocumentContextView(data);
		this.view?.hide(data, true);
	}

	private release(): void {
		this.releasing = true;
		this.active = false;
		this.contextViewMode = 'passive';
		this.collectContextView = false;
		if (this.prewarmTimer !== undefined) {
			mainWindow.clearTimeout(this.prewarmTimer);
			this.prewarmTimer = undefined;
		}
		if (this.appearanceFrame !== undefined) {
			mainWindow.cancelAnimationFrame(this.appearanceFrame);
			this.appearanceFrame = undefined;
		}
		if (this.shapeFrame !== undefined) {
			mainWindow.cancelAnimationFrame(this.shapeFrame);
			this.shapeFrame = undefined;
		}
		this.domViewToken++;
		this.domViewVisible = false;
		this.domView?.dispose();
		this.domView = undefined;
		this.view?.hide(undefined, true);
		this.menuToken++;
		const hoverViews = Array.from(this.hoverViews.values());
		this.hoverViews.clear();
		for (const entry of hoverViews) {
			entry.view.dispose();
		}
		for (const record of Array.from(this.adoptions.values())) {
			record.disposed = true;
			record.element.classList.remove('chaos-page-overlay-adopted');
			if (record.originalParent?.isConnected) {
				const next = record.originalNextSibling && record.originalNextSibling.parentNode === record.originalParent ? record.originalNextSibling : null;
				record.originalParent.insertBefore(record.element, next);
			} else {
				record.element.remove();
			}
			record.wrapper.remove();
		}
		this.adoptions.clear();
		this.resources.clear();
		this.globalStylesClones?.dispose();
		this.globalStylesClones = undefined;
		this.globalStyles = [];
		const hadRoot = !!this.root;
		const child = this.child;
		this.child = undefined;
		this.view = undefined;
		this.root = undefined;
		this.injectedStyle = undefined;
		this.styleClones.clear();
		if (this.inputFocusedKey) {
			this.inputFocusedKey.set(mainWindow.document.hasFocus() && !!mainWindow.document.activeElement && isEditableElement(mainWindow.document.activeElement));
		}
		this.lastShape = '';
		this.pendingRefresh = false;
		this.pendingRefreshForce = false;
		this.releasing = false;
		if (hadRoot) {
			this.onDidChangeContainerEmitter.fire(undefined);
		}
		if (child && !child.closed) {
			child.close();
		}
	}

	dispose(): void {
		this.disposed = true;
		clearNativeOverlayHost(this);
		this.release();
		this.resources.dispose();
		this.onDidChangeContainerEmitter.dispose();
	}
}
