/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Menu } from '../../../../base/browser/ui/menu/menu.js';
import { defaultMenuStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { ContextView, ContextViewDOMPosition } from '../../../../base/browser/ui/contextview/contextview.js';
import { cloneGlobalStylesheets, isGlobalStylesheet } from '../../../../base/browser/domStylesheets.js';
import { mainWindow, ensureCodeWindow } from '../../../../base/browser/window.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { ipcRenderer } from '../../../../base/parts/sandbox/electron-browser/globals.js';
import type { IContextViewDelegate, IContextViewService, IOpenContextView } from '../../../../platform/contextview/browser/contextView.js';

const ticketChannel = 'vscode:pageMenuTicket';
const shapeChannel = 'vscode:pageMenuShape';
const styleTimeout = 2500;
const menuSelector = '.monaco-menu-container, .monaco-submenu';
const workbenchSelector = '.monaco-workbench';

/** One shaped window per workbench. All menu actions still execute in the owner. */
export class PageMenuOverlay implements IContextViewService {
	declare readonly _serviceBrand: undefined;
	private child?: Window;
	private root?: HTMLElement;
	private wallpaper?: HTMLElement;
	private view?: ContextView;
	private opening?: Promise<boolean>;
	private readonly resources = new DisposableStore();
	private revision = 0;
	private active = false;
	private lastShape = '';
	private disposed = false;

	cancel(): void {
		this.revision++;
		this.hideContextView(true);
	}

	async open(show: () => void, fallback: () => void): Promise<void> {
		this.cancel();
		const request = this.revision;
		let ready = false;
		try {
			this.opening ??= this.create().finally(() => { this.opening = undefined; });
			ready = await this.opening;
		} catch (error) {
			console.warn('Page menu unavailable', error);
			this.release();
		}
		if (this.disposed || request !== this.revision) {
			return;
		}
		if (!ready || !this.child || this.child.closed || !this.view) {
			fallback();
			return;
		}
		this.syncAppearance();
		show();
	}

	private async create(): Promise<boolean> {
		if (this.child && !this.child.closed && this.view && Math.abs(this.child.innerWidth - mainWindow.innerWidth) <= 1 && Math.abs(this.child.innerHeight - mainWindow.innerHeight) <= 1) {
			return true;
		}
		this.release();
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
		Menu.ensureGlobalStyleSheet(defaultMenuStyles);
		const doc = child.document;
		const links: Promise<void>[] = [];
		for (const node of mainWindow.document.head.querySelectorAll('link[rel="stylesheet"],style')) {
			if (isGlobalStylesheet(node)) {
				continue;
			}
			const clone = node.cloneNode(true) as HTMLElement;
			if (node.tagName === 'LINK') {
				links.push(new Promise<void>((resolve, reject) => {
					clone.onload = () => resolve();
					clone.onerror = () => reject(new Error('Menu style failed to load'));
				}));
			}
			doc.head.appendChild(clone);
		}
		const style = doc.createElement('style');
		style.textContent = 'html{background:linear-gradient(transparent,transparent)!important}body{clip-path:inset(50%)}html,body{margin:0!important;width:100%!important;height:100%!important;overflow:hidden!important}body::before{display:none!important}.monaco-menu-container,.monaco-menu-container::before,.monaco-menu-container>.monaco-scrollable-element{animation:none!important;transition:none!important}@media(prefers-reduced-motion:no-preference){body[data-menu-open]:not(:has(.monaco-reduce-motion)){animation:page-menu-enter 83ms ease-out backwards}}@keyframes page-menu-enter{from{opacity:0}to{opacity:1}}';
		doc.head.appendChild(style);
		const root = this.root = doc.body.appendChild(doc.createElement('div'));
		root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden';
		const wallpaper = this.wallpaper = doc.body.appendChild(doc.createElement('div'));
		wallpaper.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:2147483646';
		this.syncAppearance();
		this.resources.add(cloneGlobalStylesheets(child));
		let timer: number | undefined;
		try {
			await Promise.race([Promise.all(links), new Promise<never>((_, reject) => {
				timer = mainWindow.setTimeout(() => reject(new Error('Menu stylesheet timeout')), styleTimeout);
			})]);
		} finally {
			mainWindow.clearTimeout(timer);
		}
		if (this.disposed || child.closed) {
			return false;
		}
		this.view = this.resources.add(new ContextView(root, ContextViewDOMPosition.ABSOLUTE));
		const shape = new MutationObserver(() => this.updateShape());
		shape.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
		const appearance = new MutationObserver(() => {
			if (this.active) {
				this.syncAppearance();
			}
		});
		appearance.observe(mainWindow.document.head, { childList: true, characterData: true, subtree: true });
		const workbench = mainWindow.document.querySelector(workbenchSelector);
		if (workbench) {
			appearance.observe(workbench, { attributes: true, attributeFilter: ['class', 'style'] });
		}
		const pages = new MutationObserver(() => {
			if (!mainWindow.document.querySelector('[data-native-browser-page]')) {
				this.release();
			}
		});
		pages.observe(mainWindow.document.body, { attributes: true, subtree: true, attributeFilter: ['data-native-browser-page'] });
		const refreshShape = () => this.updateShape();
		const cancel = () => this.cancel();
		mainWindow.addEventListener('pointerdown', cancel, true);
		mainWindow.addEventListener('resize', cancel);
		child.addEventListener('resize', refreshShape);
		child.addEventListener('pagehide', cancel);
		this.resources.add({ dispose: () => {
			shape.disconnect();
			appearance.disconnect();
			pages.disconnect();
			mainWindow.removeEventListener('pointerdown', cancel, true);
			mainWindow.removeEventListener('resize', cancel);
			child.removeEventListener('resize', refreshShape);
			child.removeEventListener('pagehide', cancel);
		} });
		return true;
	}

	private syncAppearance(): void {
		if (!this.root || !this.wallpaper || this.child?.closed) {
			return;
		}
		const source = mainWindow.document;
		const doc = this.root.ownerDocument;
		const workbench = source.querySelector<HTMLElement>(workbenchSelector) ?? source.body;
		doc.documentElement.className = source.documentElement.className;
		doc.body.className = source.body.className;
		this.root.className = workbench.className;
		const theme = mainWindow.getComputedStyle(workbench);
		for (const name of Array.from(theme)) {
			if (name.startsWith('--vscode-')) {
				this.root.style.setProperty(name, theme.getPropertyValue(name));
			}
		}
		doc.body.style.backgroundColor = theme.getPropertyValue('--vscode-menu-background') || theme.backgroundColor;
		const cover = mainWindow.getComputedStyle(source.body, '::before');
		for (const property of ['background-image', 'background-size', 'background-position', 'background-repeat', 'opacity', 'filter', 'mix-blend-mode']) {
			this.wallpaper.style.setProperty(property, cover.getPropertyValue(property));
		}
	}

	private updateShape(): void {
		if (!this.active || !this.root || this.child?.closed) {
			return;
		}
		const regions = Array.from(this.root.querySelectorAll(menuSelector), element => {
			const { x, y, width, height } = element.getBoundingClientRect();
			return { x, y, width, height };
		}).filter(rect => rect.width > 0 && rect.height > 0);
		const next = JSON.stringify([regions, this.child?.innerWidth, this.child?.innerHeight]);
		if (regions.length && this.lastShape !== next) {
			// Clip the entire painted surface, including the wallpaper, independently of native hit testing.
			const path = regions.map(({ x, y, width, height }) => `M${x} ${y}h${width}v${height}h${-width}Z`).join(' ');
			this.root.ownerDocument.body.style.clipPath = `path("${path}")`;
			const opening = !this.lastShape;
			this.lastShape = next;
			if (opening) {
				this.root.ownerDocument.body.dataset.menuOpen = '';
			}
			// Publish only the final layout for this frame; ignore stale opens after dismissal.
			const revision = this.revision;
			mainWindow.requestAnimationFrame(() => {
				if (this.active && revision === this.revision && this.lastShape === next && this.child && !this.child.closed) {
					ipcRenderer.send(shapeChannel, regions, this.child.innerWidth, this.child.innerHeight);
				}
			});
		}
	}

	showContextView(delegate: IContextViewDelegate): IOpenContextView {
		const view = this.view!;
		const revision = this.revision;
		this.active = true;
		view.show({ ...delegate, closeAnimation: undefined, onHide: data => {
			this.active = false;
			this.lastShape = '';
			if (this.root && !this.child?.closed) {
				const body = this.root.ownerDocument.body;
				delete body.dataset.menuOpen;
				body.style.removeProperty('clip-path');
			}
			ipcRenderer.send(shapeChannel, []);
			delegate.onHide?.(data);
		} });
		this.updateShape();
		return { close: () => { if (revision === this.revision) { this.hideContextView(); } } };
	}

	getContextViewElement(): HTMLElement { return this.view!.getViewElement(); }
	layout(): void { this.view?.layout(); }
	hideContextView(data?: unknown): void { this.view?.hide(data, true); }

	private release(): void {
		this.hideContextView(true);
		this.resources.clear();
		if (this.child && !this.child.closed) {
			this.child.close();
		}
		this.view = undefined;
		this.child = undefined;
		this.root = undefined;
		this.wallpaper = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.release();
		this.resources.dispose();
	}
}
