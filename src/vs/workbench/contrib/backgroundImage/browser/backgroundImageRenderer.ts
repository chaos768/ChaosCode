/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/backgroundImage.css';
import * as css from '../../../../base/browser/cssValue.js';
import { $ } from '../../../../base/browser/dom.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { BackgroundImageBlendMode, BackgroundImageSize, resolveBackgroundImageBlendMode, resolveBackgroundImageLayout } from './backgroundImage.js';

export const WORKBENCH_BACKGROUND_IMAGE_LAYER_CLASS = 'workbench-background-image-layer';
export const WORKBENCH_BACKGROUND_IMAGE_ACTIVE_CLASS = 'workbench-background-image-active';

export interface IWorkbenchBackgroundImageRenderState {
	readonly image: URI;
	readonly opacity: number;
	readonly blur: number;
	readonly size: BackgroundImageSize;
	readonly blendMode: BackgroundImageBlendMode;
	readonly colorScheme: ColorScheme;
}

/**
 * Paints the workbench background image as a pointer-transparent layer above the workbench,
 * which blends the image with the theme colors instead of replacing them.
 */
export class WorkbenchBackgroundImageRenderer extends Disposable {

	private readonly layer: HTMLElement;

	constructor(private readonly container: HTMLElement) {
		super();

		this.layer = $('.' + WORKBENCH_BACKGROUND_IMAGE_LAYER_CLASS);
		this.layer.setAttribute('aria-hidden', 'true');
		// Keep the essential geometry inline so the layer is placed correctly even before the stylesheet is applied.
		this.layer.style.position = 'fixed';
		this.layer.style.inset = '0';
		this.layer.style.zIndex = '2';
		this.layer.style.pointerEvents = 'none';
		this.layer.style.display = 'none';
		container.appendChild(this.layer);
		this._register(toDisposable(() => {
			this.layer.remove();
			this.container.classList.remove(WORKBENCH_BACKGROUND_IMAGE_ACTIVE_CLASS);
		}));
	}

	setBackground(state: IWorkbenchBackgroundImageRenderState | undefined): void {
		if (!state) {
			this.layer.style.display = 'none';
			this.layer.style.backgroundImage = '';
			this.container.classList.remove(WORKBENCH_BACKGROUND_IMAGE_ACTIVE_CLASS);
			return;
		}

		const layout = resolveBackgroundImageLayout(state.size);
		this.layer.style.display = '';
		this.layer.style.backgroundImage = css.asCSSUrl(state.image);
		this.layer.style.backgroundSize = layout.backgroundSize;
		this.layer.style.backgroundRepeat = layout.backgroundRepeat;
		this.layer.style.backgroundPosition = layout.backgroundPosition;
		this.layer.style.opacity = `${state.opacity}`;
		this.layer.style.filter = state.blur > 0 ? `blur(${state.blur}px)` : '';
		this.layer.style.mixBlendMode = resolveBackgroundImageBlendMode(state.blendMode, state.colorScheme);
		this.container.classList.add(WORKBENCH_BACKGROUND_IMAGE_ACTIVE_CLASS);
	}
}
