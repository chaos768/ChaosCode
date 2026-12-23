/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute } from '../../../../base/common/path.js';
import { extname } from '../../../../base/common/resources.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IFileStat } from '../../../../platform/files/common/files.js';
import { ColorScheme, isDark } from '../../../../platform/theme/common/theme.js';

export const BACKGROUND_IMAGE_SETTING_PREFIX = 'workbench.backgroundImage';
export const BACKGROUND_IMAGE_SETTING_IMAGE = `${BACKGROUND_IMAGE_SETTING_PREFIX}.image`;
export const BACKGROUND_IMAGE_SETTING_OPACITY = `${BACKGROUND_IMAGE_SETTING_PREFIX}.opacity`;
export const BACKGROUND_IMAGE_SETTING_BLUR = `${BACKGROUND_IMAGE_SETTING_PREFIX}.blur`;
export const BACKGROUND_IMAGE_SETTING_SIZE = `${BACKGROUND_IMAGE_SETTING_PREFIX}.size`;
export const BACKGROUND_IMAGE_SETTING_BLEND_MODE = `${BACKGROUND_IMAGE_SETTING_PREFIX}.blendMode`;

export const backgroundImageSizes = ['cover', 'contain', 'stretch', 'tile'] as const;
export type BackgroundImageSize = typeof backgroundImageSizes[number];

export const backgroundImageBlendModes = ['auto', 'normal', 'multiply', 'lighten'] as const;
export type BackgroundImageBlendMode = typeof backgroundImageBlendModes[number];

/** File extensions of the image formats the workbench background can display. */
export const backgroundImageExtensions: readonly string[] = ['avif', 'bmp', 'gif', 'ico', 'jfif', 'jpeg', 'jpg', 'png', 'svg', 'webp'];

export const DEFAULT_BACKGROUND_IMAGE_OPACITY = 0.2;
export const MIN_BACKGROUND_IMAGE_OPACITY = 0;
export const MAX_BACKGROUND_IMAGE_OPACITY = 0.8;
export const DEFAULT_BACKGROUND_IMAGE_BLUR = 0;
export const MIN_BACKGROUND_IMAGE_BLUR = 0;
export const MAX_BACKGROUND_IMAGE_BLUR = 100;
export const DEFAULT_BACKGROUND_IMAGE_SIZE: BackgroundImageSize = 'cover';
export const DEFAULT_BACKGROUND_IMAGE_BLEND_MODE: BackgroundImageBlendMode = 'auto';
export const BACKGROUND_IMAGE_CONFIGURATION_SCOPE = ConfigurationScope.MACHINE;

export interface IBackgroundImageSettings {
	readonly image: string;
	readonly opacity: number;
	readonly blur: number;
	readonly size: BackgroundImageSize;
	readonly blendMode: BackgroundImageBlendMode;
}

export interface IBackgroundImageLayoutStyle {
	readonly backgroundSize: string;
	readonly backgroundRepeat: string;
	readonly backgroundPosition: string;
}

/**
 * Reads an absolute path or `file` URI from the setting value. Other schemes are ignored.
 */
export function parseBackgroundImageUri(value: string | undefined): URI | undefined {
	const candidate = value?.trim();
	if (!candidate) {
		return undefined;
	}

	if (isAbsolute(candidate)) {
		return URI.file(candidate);
	}

	if (/^file:/i.test(candidate)) {
		const uri = URI.parse(candidate);
		return uri.scheme === Schemas.file ? uri : undefined;
	}

	return undefined;
}

export function isSupportedBackgroundImageUri(uri: URI): boolean {
	return backgroundImageExtensions.includes(extname(uri).slice(1).toLowerCase());
}

export function isBackgroundImageSize(value: unknown): value is BackgroundImageSize {
	return typeof value === 'string' && (backgroundImageSizes as readonly string[]).includes(value);
}

export function isBackgroundImageBlendMode(value: unknown): value is BackgroundImageBlendMode {
	return typeof value === 'string' && (backgroundImageBlendModes as readonly string[]).includes(value);
}

export function clampBackgroundImageOpacity(value: unknown): number {
	const numeric = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_BACKGROUND_IMAGE_OPACITY;
	return Math.min(MAX_BACKGROUND_IMAGE_OPACITY, Math.max(MIN_BACKGROUND_IMAGE_OPACITY, numeric));
}

export function clampBackgroundImageBlur(value: unknown): number {
	const numeric = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_BACKGROUND_IMAGE_BLUR;
	return Math.min(MAX_BACKGROUND_IMAGE_BLUR, Math.max(MIN_BACKGROUND_IMAGE_BLUR, numeric));
}

export function resolveBackgroundImageLayout(size: BackgroundImageSize): IBackgroundImageLayoutStyle {
	switch (size) {
		case 'contain':
			return { backgroundSize: 'contain', backgroundRepeat: 'no-repeat', backgroundPosition: 'center center' };
		case 'stretch':
			return { backgroundSize: '100% 100%', backgroundRepeat: 'no-repeat', backgroundPosition: 'center center' };
		case 'tile':
			return { backgroundSize: 'auto', backgroundRepeat: 'repeat', backgroundPosition: 'left top' };
		case 'cover':
			return { backgroundSize: 'cover', backgroundRepeat: 'no-repeat', backgroundPosition: 'center center' };
	}
}

export function resolveBackgroundImageBlendMode(blendMode: BackgroundImageBlendMode, colorScheme: ColorScheme): 'normal' | 'multiply' | 'lighten' {
	switch (blendMode) {
		case 'normal':
			return 'normal';
		case 'multiply':
			return 'multiply';
		case 'lighten':
			return 'lighten';
		case 'auto':
			return isDark(colorScheme) ? 'lighten' : 'multiply';
	}
}

export function pickBackgroundImageFromFolder(children: readonly IFileStat[], random: () => number = Math.random): URI | undefined {
	const images = children
		.filter(child => child.isFile && isSupportedBackgroundImageUri(child.resource))
		.map(child => child.resource);
	if (!images.length) {
		return undefined;
	}

	const index = Math.min(images.length - 1, Math.floor(random() * images.length));
	return images[index];
}

export function readBackgroundImageSettings(configurationService: IConfigurationService): IBackgroundImageSettings {
	const image = configurationService.getValue<string>(BACKGROUND_IMAGE_SETTING_IMAGE);
	const size = configurationService.getValue<unknown>(BACKGROUND_IMAGE_SETTING_SIZE);
	const blendMode = configurationService.getValue<unknown>(BACKGROUND_IMAGE_SETTING_BLEND_MODE);
	return {
		image: typeof image === 'string' ? image.trim() : '',
		opacity: clampBackgroundImageOpacity(configurationService.getValue<unknown>(BACKGROUND_IMAGE_SETTING_OPACITY)),
		blur: clampBackgroundImageBlur(configurationService.getValue<unknown>(BACKGROUND_IMAGE_SETTING_BLUR)),
		size: isBackgroundImageSize(size) ? size : DEFAULT_BACKGROUND_IMAGE_SIZE,
		blendMode: isBackgroundImageBlendMode(blendMode) ? blendMode : DEFAULT_BACKGROUND_IMAGE_BLEND_MODE,
	};
}
