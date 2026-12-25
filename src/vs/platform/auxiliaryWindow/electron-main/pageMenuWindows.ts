/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { BrowserWindow, type HandlerDetails, type WebContents, type WindowOpenHandlerResponse } from 'electron';
import { generateUuid } from '../../../base/common/uuid.js';
import { validatedIpcMain } from '../../../base/parts/ipc/electron-main/ipcMain.js';

const ticketChannel = 'vscode:pageMenuTicket';
const shapeChannel = 'vscode:pageMenuShape';
const zoomChannel = 'vscode:pageMenuZoom';
const pasteChannel = 'vscode:pageMenuPaste';
const menuPrefix = 'chaos-page-menu-';
const maxRegions = 64;

type OverlayMode = 'passive' | 'interactive' | 'focus';

function parseMode(value: unknown, regionCount: number): OverlayMode {
	if (value === 'focus' || value === 'interactive' || value === 'passive') {
		return value;
	}
	return regionCount ? 'interactive' : 'passive';
}

// The helper window stays visible for its whole lifetime with a 1x1 transparent shape.
// Hiding and showing it again would make Windows replay its native window-open animation.
const hiddenShape: Electron.Rectangle[] = [{ x: 0, y: 0, width: 1, height: 1 }];

/** Only a registered workbench can request a single-use child of its own window. */
export class PageMenuWindows {
	private readonly tickets = new WeakMap<WebContents, string>();
	private readonly children = new WeakMap<WebContents, BrowserWindow>();
	private readonly modes = new WeakMap<BrowserWindow, OverlayMode>();
	private readonly zoomFactors = new WeakMap<WebContents, number>();
	private readonly opening = new Set<number>();

	constructor(private readonly isWorkbench: (owner: WebContents) => boolean) {
		validatedIpcMain.handle(ticketChannel, async event => {
			const owner = event.sender;
			if (event.senderFrame !== owner.mainFrame || !this.isWorkbench(owner)) {
				return undefined;
			}
			const ticket = menuPrefix + generateUuid();
			this.tickets.set(owner, ticket);
			return ticket;
		});
		validatedIpcMain.on(shapeChannel, (event, regions: Electron.Rectangle[], viewportWidth?: number, viewportHeight?: number, requestedMode?: unknown) => {
			const owner = event.sender;
			const child = this.children.get(owner);
			const parent = BrowserWindow.fromWebContents(owner);
			if (!child || child.isDestroyed() || !parent || event.senderFrame !== owner.mainFrame || !Array.isArray(regions)) {
				return;
			}
			const mode = parseMode(requestedMode, regions.length);
			if (!regions.length || regions.length > maxRegions || !parent.isVisible() || parent.isMinimized()) {
				this.hideChild(child, parent);
				return;
			}
			const bounds = parent.getContentBounds();
			// Match the viewport that produced the DOM rectangles, not the opener zoom.
			const scaleX = viewportWidth && viewportWidth > 0 && Number.isFinite(viewportWidth) ? bounds.width / viewportWidth : child.webContents.getZoomFactor();
			const scaleY = viewportHeight && viewportHeight > 0 && Number.isFinite(viewportHeight) ? bounds.height / viewportHeight : child.webContents.getZoomFactor();
			const shape: Electron.Rectangle[] = [];
			for (const rect of regions) {
				if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
					return;
				}
				const x = Math.max(0, Math.floor(rect.x * scaleX));
				const y = Math.max(0, Math.floor(rect.y * scaleY));
				const width = Math.min(bounds.width, Math.ceil((rect.x + rect.width) * scaleX)) - x;
				const height = Math.min(bounds.height, Math.ceil((rect.y + rect.height) * scaleY)) - y;
				if (width > 0 && height > 0) {
					shape.push({ x, y, width, height });
				}
			}
			if (!shape.length || (!parent.isFocused() && !child.isFocused())) {
				this.hideChild(child, parent);
				return;
			}
			child.setShape(shape);
			if (mode === 'passive') {
				child.setIgnoreMouseEvents(true);
			} else {
				child.setIgnoreMouseEvents(false);
			}
			const previousMode = this.modes.get(child) ?? 'passive';
			this.modes.set(child, mode);
			if (!child.isVisible()) {
				child.showInactive();
			}
			if (mode === 'focus') {
				// Only take focus when entering focus mode; never steal it back when the user activates the parent window.
				if (previousMode !== 'focus') {
					child.focus();
				}
			} else if (previousMode === 'focus' && child.isFocused()) {
				parent.focus();
			}
		});
		validatedIpcMain.handle(pasteChannel, async event => {
			const owner = event.sender;
			const child = this.children.get(owner);
			if (event.senderFrame !== owner.mainFrame || !this.isWorkbench(owner) || !child || child.isDestroyed() || child.webContents.isDestroyed() || !child.isFocused()) {
				return false;
			}
			child.webContents.paste();
			return true;
		});
		validatedIpcMain.on(zoomChannel, (event, zoomFactor: number) => {
			const owner = event.sender;
			if (event.senderFrame !== owner.mainFrame || typeof zoomFactor !== 'number' || !Number.isFinite(zoomFactor) || zoomFactor <= 0 || zoomFactor > 10) {
				return;
			}
			this.zoomFactors.set(owner, zoomFactor);
			const child = this.children.get(owner);
			if (child && !child.isDestroyed()) {
				child.webContents.setZoomFactor(zoomFactor);
			}
		});
	}

	private hideChild(child: BrowserWindow, parent: BrowserWindow): void {
		if (child.isDestroyed()) {
			return;
		}
		const restoreFocus = !parent.isDestroyed() && child.isFocused() && parent.isVisible() && !parent.isMinimized();
		const hadContent = this.modes.delete(child);
		if (hadContent) {
			child.setIgnoreMouseEvents(true);
			if (!child.isDestroyed()) {
				child.setShape(hiddenShape);
			}
		}
		if (restoreFocus) {
			parent.focus();
		}
	}

	isOpeningChild(contents: WebContents): boolean {
		return !!contents.opener && this.opening.delete(contents.opener.frameTreeNodeId);
	}

	tryOpen(owner: WebContents, details: HandlerDetails): WindowOpenHandlerResponse | undefined {
		if (!details.frameName.startsWith(menuPrefix)) {
			return undefined;
		}
		const parent = BrowserWindow.fromWebContents(owner);
		if (!parent || !this.isWorkbench(owner) || details.url !== 'about:blank' || this.tickets.get(owner) !== details.frameName) {
			return { action: 'deny' };
		}
		this.tickets.delete(owner);
		this.children.get(owner)?.destroy();
		const zoomFactor = this.zoomFactors.get(owner) ?? owner.getZoomFactor();
		const frame = owner.mainFrame.frameTreeNodeId;
		this.opening.add(frame);
		const onChild = (child: BrowserWindow, created: Electron.DidCreateWindowDetails) => {
			if (created.frameName !== details.frameName) {
				return;
			}
			this.opening.delete(frame);
			this.children.set(owner, child);
			child.setMenu(null);
			child.webContents.setZoomFactor(zoomFactor);
			child.setBounds(parent.getContentBounds());
			child.setShape(hiddenShape);
			child.setIgnoreMouseEvents(true);
			child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
			child.showInactive();
			const syncBounds = () => {
				if (child.isDestroyed() || parent.isDestroyed() || parent.isMinimized() || !parent.isVisible()) {
					return;
				}
				const bounds = parent.getContentBounds();
				if (bounds.width <= 0 || bounds.height <= 0) {
					return;
				}
				child.setBounds(bounds);
			};
			const syncZoom = () => {
				if (!child.isDestroyed() && !owner.isDestroyed()) {
					child.webContents.setZoomFactor(owner.getZoomFactor());
				}
			};
			const onMinimize = () => {
				if (!child.isDestroyed() && !parent.isDestroyed()) {
					this.hideChild(child, parent);
				}
			};
			const showEmpty = () => {
				if (child.isDestroyed() || parent.isDestroyed() || parent.isMinimized()) {
					return;
				}
				syncBounds();
				if (!child.isVisible()) {
					child.showInactive();
				}
			};
			const destroy = () => {
				if (!child.isDestroyed()) {
					child.destroy();
				}
			};
			// Only a main frame navigation invalidates the helper window; subframe
			// loads (webviews, extension pages, iframes) also emit did-start-loading
			// on the workbench webContents and must not tear the overlay down.
			const onMainFrameNavigate = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
				if (event.isMainFrame && !event.isSameDocument) {
					destroy();
				}
			};
			owner.on('did-start-navigation', onMainFrameNavigate);
			parent.once('closed', destroy);
			parent.on('resize', syncBounds);
			parent.on('move', syncBounds);
			parent.on('minimize', onMinimize);
			parent.on('restore', showEmpty);
			parent.on('show', showEmpty);
			owner.on('zoom-changed', syncZoom);
			child.once('closed', () => {
				this.children.delete(owner);
				this.modes.delete(child);
				owner.removeListener('did-start-navigation', onMainFrameNavigate);
				parent.removeListener('closed', destroy);
				parent.removeListener('resize', syncBounds);
				parent.removeListener('move', syncBounds);
				parent.removeListener('minimize', onMinimize);
				parent.removeListener('restore', showEmpty);
				parent.removeListener('show', showEmpty);
				owner.removeListener('zoom-changed', syncZoom);
			});
		};
		owner.once('did-create-window', onChild);
		setImmediate(() => {
			this.opening.delete(frame);
			owner.removeListener('did-create-window', onChild);
		});
		return { action: 'allow', overrideBrowserWindowOptions: {
			parent, ...parent.getContentBounds(), frame: false, show: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
			skipTaskbar: true, resizable: false, fullscreenable: false, minimizable: false, maximizable: false,
			webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, zoomFactor }
		} };
	}
}
