/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';
import { Extensions as ConfigurationExtensions, IConfigurationNode, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { BACKGROUND_IMAGE_CONFIGURATION_SCOPE, BACKGROUND_IMAGE_SETTING_BLEND_MODE, BACKGROUND_IMAGE_SETTING_BLUR, BACKGROUND_IMAGE_SETTING_IMAGE, BACKGROUND_IMAGE_SETTING_OPACITY, BACKGROUND_IMAGE_SETTING_SIZE, DEFAULT_BACKGROUND_IMAGE_BLEND_MODE, DEFAULT_BACKGROUND_IMAGE_BLUR, DEFAULT_BACKGROUND_IMAGE_OPACITY, DEFAULT_BACKGROUND_IMAGE_SIZE, MAX_BACKGROUND_IMAGE_BLUR, MAX_BACKGROUND_IMAGE_OPACITY, MIN_BACKGROUND_IMAGE_BLUR, MIN_BACKGROUND_IMAGE_OPACITY } from './backgroundImage.js';

const backgroundImageConfiguration: IConfigurationNode = {
	properties: {
		[BACKGROUND_IMAGE_SETTING_IMAGE]: {
			type: 'string',
			default: '',
			scope: BACKGROUND_IMAGE_CONFIGURATION_SCOPE,
			markdownDescription: localize('workbench.backgroundImage.image', "Absolute path or `file` URI of an image to display over the workbench, or a folder of images from which one is chosen. Leave empty to disable the background image."),
			ignoreSync: true,
		},
		[BACKGROUND_IMAGE_SETTING_OPACITY]: {
			type: 'number',
			default: DEFAULT_BACKGROUND_IMAGE_OPACITY,
			minimum: MIN_BACKGROUND_IMAGE_OPACITY,
			maximum: MAX_BACKGROUND_IMAGE_OPACITY,
			scope: BACKGROUND_IMAGE_CONFIGURATION_SCOPE,
			description: localize('workbench.backgroundImage.opacity', "Controls the opacity of the background image."),
		},
		[BACKGROUND_IMAGE_SETTING_BLUR]: {
			type: 'number',
			default: DEFAULT_BACKGROUND_IMAGE_BLUR,
			minimum: MIN_BACKGROUND_IMAGE_BLUR,
			maximum: MAX_BACKGROUND_IMAGE_BLUR,
			scope: BACKGROUND_IMAGE_CONFIGURATION_SCOPE,
			description: localize('workbench.backgroundImage.blur', "Controls the blur radius of the background image, in pixels."),
		},
		[BACKGROUND_IMAGE_SETTING_SIZE]: {
			type: 'string',
			enum: ['cover', 'contain', 'stretch', 'tile'],
			enumDescriptions: [
				localize('workbench.backgroundImage.size.cover', "Scale the image to cover the entire window, preserving its aspect ratio."),
				localize('workbench.backgroundImage.size.contain', "Scale the image to fit within the window, preserving its aspect ratio."),
				localize('workbench.backgroundImage.size.stretch', "Stretch the image to fill the entire window."),
				localize('workbench.backgroundImage.size.tile', "Repeat the image at its original size."),
			],
			default: DEFAULT_BACKGROUND_IMAGE_SIZE,
			scope: BACKGROUND_IMAGE_CONFIGURATION_SCOPE,
			description: localize('workbench.backgroundImage.size', "Controls how the background image is sized."),
		},
		[BACKGROUND_IMAGE_SETTING_BLEND_MODE]: {
			type: 'string',
			enum: ['auto', 'normal', 'multiply', 'lighten'],
			enumDescriptions: [
				localize('workbench.backgroundImage.blendMode.auto', "Blend the image with the workbench using multiply in light themes and lighten in dark themes."),
				localize('workbench.backgroundImage.blendMode.normal', "Draw the image normally over the workbench."),
				localize('workbench.backgroundImage.blendMode.multiply', "Blend the image with the workbench using multiply."),
				localize('workbench.backgroundImage.blendMode.lighten', "Blend the image with the workbench using lighten."),
			],
			default: DEFAULT_BACKGROUND_IMAGE_BLEND_MODE,
			scope: BACKGROUND_IMAGE_CONFIGURATION_SCOPE,
			description: localize('workbench.backgroundImage.blendMode', "Controls how the background image blends with the workbench."),
		},
	},
};

export function registerBackgroundImageConfiguration(): void {
	Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration(backgroundImageConfiguration);
}
