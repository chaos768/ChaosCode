/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ContextView, ContextViewDOMPosition, IContextViewProvider, IDelegate } from '../../../base/browser/ui/contextview/contextview.js';
import { Disposable, DisposableStore, IDisposable } from '../../../base/common/lifecycle.js';
import { ILayoutService } from '../../layout/browser/layoutService.js';
import { IContextViewDelegate, IContextViewService, IOpenContextView } from './contextView.js';
import { addDisposableListener, EventType, getWindow, isHTMLElement } from '../../../base/browser/dom.js';
import { StandardMouseEvent } from '../../../base/browser/mouseEvent.js';
import { mainWindow } from '../../../base/browser/window.js';
import { getNativeOverlayHost, INativeOverlayHost } from './nativeOverlayHost.js';

interface IOverlayContextViewState {
	readonly host: INativeOverlayHost;
	readonly token: number;
	/** Main-window element that opened the view; clicks on it are left to the owner to handle toggling. */
	readonly anchorElement?: HTMLElement;
	clickDisposable?: IDisposable;
	pointerDownDisposable?: IDisposable;
	focusDisposable?: IDisposable;
}

export class ContextViewHandler extends Disposable implements IContextViewProvider {

	private openContextView: IOpenContextView | undefined;
	protected overlayContextView: IOverlayContextViewState | undefined;
	private overlayToken = 0;
	protected readonly contextView: ContextView;

	constructor(
		@ILayoutService private readonly layoutService: ILayoutService
	) {
		super();

		this.contextView = this._register(new ContextView(this.layoutService.mainContainer, ContextViewDOMPosition.ABSOLUTE, {
			getFallbackContainer: owner => this.layoutService.getContainer(getWindow(owner))
		}));

		this.layout();
		this._register(layoutService.onDidLayoutContainer(() => this.layout()));
	}

	// ContextView

	showContextView(delegate: IContextViewDelegate, container?: HTMLElement, shadowRoot?: boolean, useWindowContainerForShadowRoot?: boolean): IOpenContextView {
		const overlayHost = this.getOverlayHost(delegate, container, shadowRoot);
		if (overlayHost) {
			return this.showOverlayContextView(overlayHost, delegate);
		}

		// The previous view may have been hosted in the native overlay window.
		if (this.overlayContextView) {
			this.overlayContextView.host.hideContextView();
		}

		let domPosition: ContextViewDOMPosition;
		if (container && delegate.hostAsPopover && !useWindowContainerForShadowRoot) {
			domPosition = shadowRoot ? ContextViewDOMPosition.POPOVER_SHADOW : ContextViewDOMPosition.POPOVER;
		} else if (container) {
			if (container === this.layoutService.getContainer(getWindow(container))) {
				domPosition = ContextViewDOMPosition.ABSOLUTE;
			} else if (shadowRoot) {
				domPosition = ContextViewDOMPosition.FIXED_SHADOW;
			} else {
				domPosition = ContextViewDOMPosition.FIXED;
			}
		} else {
			domPosition = ContextViewDOMPosition.ABSOLUTE;
		}

		const contextViewContainer = useWindowContainerForShadowRoot && container ? this.layoutService.getContainer(getWindow(container)) : container ?? this.layoutService.activeContainer;
		this.contextView.setContainer(contextViewContainer, domPosition);

		this.contextView.show(delegate);

		const openContextView: IOpenContextView = {
			close: () => {
				if (this.openContextView === openContextView) {
					this.hideContextView();
				}
			}
		};

		this.openContextView = openContextView;
		return openContextView;
	}

	private getOverlayHost(delegate: IContextViewDelegate, container?: HTMLElement, shadowRoot?: boolean): INativeOverlayHost | undefined {
		if (shadowRoot || delegate.hostAsPopover) {
			return undefined;
		}
		const host = getNativeOverlayHost();
		if (!host?.isReady) {
			return undefined;
		}
		const isHostedNode = (node: HTMLElement): boolean => getWindow(node) === mainWindow || host.isOverlayElement(node);
		if (container && !isHostedNode(container)) {
			return undefined;
		}
		const anchor = delegate.getAnchor();
		if (isHTMLElement(anchor)) {
			if (!isHostedNode(anchor)) {
				return undefined;
			}
		} else {
			const target = (anchor as { target?: HTMLElement } | undefined)?.target;
			if (target && !isHostedNode(target)) {
				return undefined;
			}
		}
		return host;
	}

	private showOverlayContextView(host: INativeOverlayHost, delegate: IContextViewDelegate): IOpenContextView {
		// Showing a new view replaces the previous one, whichever host it was rendered in.
		this.contextView.hide(undefined, true);

		const anchor = delegate.getAnchor();
		const anchorTarget = isHTMLElement(anchor) ? anchor : (anchor as { target?: HTMLElement } | undefined)?.target;
		const anchorElement = isHTMLElement(anchorTarget) ? anchorTarget : undefined;

		const token = ++this.overlayToken;
		const state: IOverlayContextViewState = { host, token, anchorElement };
		this.overlayContextView = state;
		const originalOnHide = delegate.onHide;
		const wrappedDelegate: IDelegate = {
			...delegate,
			onHide: data => {
				if (this.overlayContextView === state) {
					this.overlayContextView = undefined;
					state.clickDisposable?.dispose();
					state.clickDisposable = undefined;
					state.pointerDownDisposable?.dispose();
					state.pointerDownDisposable = undefined;
					state.focusDisposable?.dispose();
					state.focusDisposable = undefined;
				}
				originalOnHide?.(data);
			}
		};

		const open = host.showOverlayContextView(wrappedDelegate, delegate.focus ? 'focus' : 'interactive');
		if (!open) {
			if (this.overlayContextView === state) {
				this.overlayContextView = undefined;
			}
			let domPosition: ContextViewDOMPosition;
			if (delegate.hostAsPopover) {
				domPosition = ContextViewDOMPosition.FIXED;
			} else {
				domPosition = ContextViewDOMPosition.ABSOLUTE;
			}
			this.contextView.setContainer(this.layoutService.activeContainer, domPosition);
			this.contextView.show(wrappedDelegate);
			const fallbackView: IOpenContextView = {
				close: () => {
					if (this.openContextView === fallbackView) {
						this.hideContextView();
					}
				}
			};
			this.openContextView = fallbackView;
			return fallbackView;
		}

		// Popups that own focus dismiss on workbench clicks through their focus/blur handling;
		// non-focusable views (e.g. validation bubbles) keep their original persistence.
		let viewHasFocus = !!delegate.focus;
		let lastFocusedElement: Element | null = null;

		// Some popups focus their content while rendering instead of providing a `focus` callback.
		const viewElement = host.getContextViewElement();
		let viewDocument: Document | undefined;
		if (viewElement) {
			viewDocument = viewElement.ownerDocument;
			const activeElement = viewDocument.activeElement;
			if (activeElement && activeElement !== viewDocument.body && viewElement.contains(activeElement)) {
				open.setMode?.('focus');
				viewHasFocus = true;
				lastFocusedElement = activeElement;
			}
			const onViewFocusIn = (event: FocusEvent) => {
				viewHasFocus = true;
				const target = event.target as Node | null;
				if (target && viewElement.contains(target)) {
					lastFocusedElement = target as Element;
				}
			};
			viewDocument.addEventListener('focusin', onViewFocusIn, true);
			state.focusDisposable = {
				dispose: () => viewDocument!.removeEventListener('focusin', onViewFocusIn, true)
			};
		}

		if (this.overlayContextView === state) {
			// Pressing in the workbench window or the overlay outside the trigger and the view dismisses
			// a focused view right away, like the DOM context view's focus handling; onDOMEvent delegates
			// decide on the click instead.
			const overlayDocument = host.getOverlayContainer()?.ownerDocument;
			const onPointerDown = (event: PointerEvent) => {
				if (this.overlayContextView !== state || delegate.onDOMEvent || !viewHasFocus) {
					return;
				}
				const target = event.target as Node | null;
				if (viewElement && target && viewElement.contains(target)) {
					return;
				}
				if (anchorElement && target && anchorElement.contains(target)) {
					return;
				}
				// The focus loss handlers in the overlay are suppressed while the popup is open so
				// clicking its trigger does not dismiss it before the trigger's click handler runs.
				// Deliver the blur now so components can reset their own visibility state on outside clicks.
				const activeElement = viewDocument?.activeElement;
				const blurTarget = lastFocusedElement && lastFocusedElement.isConnected && viewElement?.contains(lastFocusedElement)
					? lastFocusedElement
					: activeElement && activeElement !== viewDocument?.body
						? activeElement
						: viewElement;
				if (blurTarget) {
					const EventCtor = blurTarget.ownerDocument.defaultView?.FocusEvent ?? mainWindow.FocusEvent;
					blurTarget.dispatchEvent(new EventCtor('focusout', { bubbles: true, relatedTarget: null }));
					blurTarget.dispatchEvent(new EventCtor('blur', { relatedTarget: null }));
				}
				if (this.overlayContextView === state) {
					host.hideContextView(undefined);
				}
			};
			const pointerDownListeners = new DisposableStore();
			pointerDownListeners.add(addDisposableListener(mainWindow, EventType.POINTER_DOWN, onPointerDown, true));
			if (overlayDocument) {
				pointerDownListeners.add(addDisposableListener(overlayDocument, EventType.POINTER_DOWN, onPointerDown, true));
			}
			state.pointerDownDisposable = pointerDownListeners;

			// Clicks in the workbench window or the overlay are outside the overlay view; match the DOM
			// context view's capture-phase dismissal.
			const onClick = (event: MouseEvent) => {
				if (this.overlayContextView !== state) {
					return;
				}
				// The click that follows a mousedown-opened popup lands on its trigger; let the owner toggle it.
				const target = event.target as Node | null;
				if (viewElement && target && viewElement.contains(target)) {
					return;
				}
				if (anchorElement && target && anchorElement.contains(target)) {
					return;
				}
				if (delegate.onDOMEvent) {
					const eventWindow = getWindow(event);
					const activeElement = eventWindow.document.activeElement;
					delegate.onDOMEvent(new StandardMouseEvent(eventWindow, event), isHTMLElement(activeElement) ? activeElement : undefined!);
				} else if (viewHasFocus) {
					host.hideContextView(undefined);
				}
			};
			const clickListeners = new DisposableStore();
			clickListeners.add(addDisposableListener(mainWindow, EventType.CLICK, onClick, true));
			if (overlayDocument) {
				clickListeners.add(addDisposableListener(overlayDocument, EventType.CLICK, onClick, true));
			}
			state.clickDisposable = clickListeners;
		}

		const openContextView: IOpenContextView = {
			close: () => {
				if (this.openContextView === openContextView) {
					this.hideContextView();
				}
			}
		};
		this.openContextView = openContextView;
		return openContextView;
	}

	layout(): void {
		if (this.overlayContextView) {
			this.overlayContextView.host.layout();
			return;
		}
		this.contextView.layout();
	}

	hideContextView(data?: unknown): void {
		if (this.overlayContextView) {
			this.overlayContextView.host.hideContextView(data);
		}
		this.contextView.hide(data);
		this.openContextView = undefined;
	}
}

export class ContextViewService extends ContextViewHandler implements IContextViewService {

	declare readonly _serviceBrand: undefined;

	getContextViewElement(): HTMLElement {
		if (this.overlayContextView) {
			const element = this.overlayContextView.host.getContextViewElement();
			if (element) {
				return element;
			}
		}
		return this.contextView.getViewElement();
	}
}
