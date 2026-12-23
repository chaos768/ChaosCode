/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { BrowserWindow, type HandlerDetails, type WebContents, type WindowOpenHandlerResponse } from 'electron';
import { generateUuid } from '../../../base/common/uuid.js';
import { validatedIpcMain } from '../../../base/parts/ipc/electron-main/ipcMain.js';

const ticketChannel = 'vscode:pageMenuTicket';
const shapeChannel = 'vscode:pageMenuShape';
const menuPrefix = 'chaos-page-menu-';
const maxRegions = 64;

type OverlayMode = 'passive' | 'interactive' | 'focus';

function parseMode(value: unknown, regionCount: number): OverlayMode {
	if (value === 'focus' || value === 'interactive' || value === 'passive') {
		return value;
	}
	return regionCount ? 'interactive' : 'passive';
}

function hideChild(child: BrowserWindow, parent: BrowserWindow): void {
	if (child.isDestroyed()) {
		return;
	}
	const restoreFocus = !parent.isDestroyed() && child.isFocused() && parent.isVisible() && !parent.isMinimized();
	child.hide();
	if (restoreFocus) {
		parent.focus();
	}
}

/** Only a registered workbench can request a single-use child of its own window. */
export class PageMenuWindows {
	private readonly tickets = new WeakMap<WebContents, string>();
	private readonly children = new WeakMap<WebContents, BrowserWindow>();
	private readonly modes = new WeakMap<BrowserWindow, OverlayMode>();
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
				this.modes.delete(child);
				hideChild(child, parent);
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
				this.modes.delete(child);
				hideChild(child, parent);
				return;
			}
			child.setShape(shape);
			if (mode === 'passive') {
				child.setIgnoreMouseEvents(true, { forward: true });
			} else {
				child.setIgnoreMouseEvents(false);
			}
			const previousMode = this.modes.get(child) ?? 'passive';
			this.modes.set(child, mode);
			if (!child.isVisible()) {
				if (mode === 'focus') {
					child.show();
				} else {
					child.showInactive();
				}
			} else if (mode === 'focus' && previousMode !== 'focus' && !child.isFocused()) {
				child.focus();
			} else if (previousMode === 'focus' && mode !== 'focus' && child.isFocused()) {
				parent.focus();
			}
		});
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
		const frame = owner.mainFrame.frameTreeNodeId;
		this.opening.add(frame);
		const onChild = (child: BrowserWindow, created: Electron.DidCreateWindowDetails) => {
			if (created.frameName !== details.frameName) {
				return;
			}
			this.opening.delete(frame);
			this.children.set(owner, child);
			child.setMenu(null);
			child.webContents.setZoomFactor(owner.getZoomFactor());
			child.setBounds(parent.getContentBounds());
			child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
			const syncBounds = () => {
				if (!child.isDestroyed() && !parent.isDestroyed()) {
					child.setBounds(parent.getContentBounds());
				}
			};
			const syncZoom = () => {
				if (!child.isDestroyed() && !owner.isDestroyed()) {
					child.webContents.setZoomFactor(owner.getZoomFactor());
				}
			};
			const onMinimize = () => {
				if (!child.isDestroyed()) {
					this.modes.delete(child);
					child.hide();
				}
			};
			const destroy = () => {
				if (!child.isDestroyed()) {
					child.destroy();
				}
			};
			owner.once('did-start-loading', destroy);
			parent.once('closed', destroy);
			parent.on('resize', syncBounds);
			parent.on('move', syncBounds);
			parent.on('minimize', onMinimize);
			owner.on('zoom-changed', syncZoom);
			child.once('closed', () => {
				this.children.delete(owner);
				this.modes.delete(child);
				owner.removeListener('did-start-loading', destroy);
				parent.removeListener('closed', destroy);
				parent.removeListener('resize', syncBounds);
				parent.removeListener('move', syncBounds);
				parent.removeListener('minimize', onMinimize);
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
			webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, zoomFactor: owner.getZoomFactor() }
		} };
	}
}
