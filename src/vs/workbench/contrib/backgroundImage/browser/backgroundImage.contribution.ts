/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkbenchContribution, WorkbenchPhase, registerWorkbenchContribution2 } from '../../../common/contributions.js';
import { BACKGROUND_IMAGE_SETTING_PREFIX, isSupportedBackgroundImageUri, parseBackgroundImageUri, pickBackgroundImageFromFolder, readBackgroundImageSettings } from './backgroundImage.js';
import { registerBackgroundImageActions } from './backgroundImageActions.js';
import { registerBackgroundImageConfiguration } from './backgroundImageConfiguration.js';
import { WorkbenchBackgroundImageLayeringTracker } from './backgroundImageLayering.js';
import { WorkbenchBackgroundImageRenderer } from './backgroundImageRenderer.js';

export class WorkbenchBackgroundImageContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.backgroundImage';

	private readonly renderer: WorkbenchBackgroundImageRenderer;
	private configuredImage: string | undefined;
	private image: URI | undefined;
	private updateGeneration = 0;

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IThemeService private readonly themeService: IThemeService,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
	) {
		super();

		this.renderer = this._register(new WorkbenchBackgroundImageRenderer(document.body));
		this._register(new WorkbenchBackgroundImageLayeringTracker(document.body));
		this._register(this.configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(BACKGROUND_IMAGE_SETTING_PREFIX)) {
				void this.update();
			}
		}));
		this._register(this.themeService.onDidColorThemeChange(() => this.render()));
		this.update();
	}

	private update(): void {
		const generation = ++this.updateGeneration;
		const settings = readBackgroundImageSettings(this.configurationService);
		if (settings.image !== this.configuredImage) {
			const uri = parseBackgroundImageUri(settings.image);
			if (uri && isSupportedBackgroundImageUri(uri)) {
				// Paint a direct image file immediately and verify it asynchronously, so the
				// background starts loading together with the workbench instead of waiting
				// for a file service round trip.
				this.configuredImage = settings.image;
				this.image = uri;
				void this.verifyImage(uri, generation);
			} else {
				void this.resolveImageAndRender(settings.image, generation);
				return;
			}
		}
		this.render(settings);
	}

	private async resolveImageAndRender(value: string, generation: number): Promise<void> {
		const image = await this.resolveImage(value);
		if (generation !== this.updateGeneration) {
			return;
		}
		this.configuredImage = value;
		this.image = image;
		this.render();
	}

	private async verifyImage(uri: URI, generation: number): Promise<void> {
		try {
			const stat = await this.fileService.resolve(uri);
			if (generation !== this.updateGeneration) {
				return;
			}
			if (stat.isDirectory) {
				const image = pickBackgroundImageFromFolder(stat.children ?? []);
				if (!image) {
					this.logService.warn(`[workbench.backgroundImage] No supported image files found in folder: ${uri.fsPath}`);
				}
				this.image = image;
				this.render();
			}
		} catch (error) {
			if (generation !== this.updateGeneration) {
				return;
			}
			this.logService.warn(`[workbench.backgroundImage] Unable to read background image: ${uri.fsPath}`, error);
			this.image = undefined;
			this.render();
		}
	}

	private render(settings = readBackgroundImageSettings(this.configurationService)): void {
		if (!this.image) {
			this.renderer.setBackground(undefined);
			return;
		}

		this.renderer.setBackground({
			image: this.image,
			opacity: settings.opacity,
			blur: settings.blur,
			size: settings.size,
			blendMode: settings.blendMode,
			colorScheme: this.themeService.getColorTheme().type,
		});
	}

	private async resolveImage(value: string): Promise<URI | undefined> {
		const uri = parseBackgroundImageUri(value);
		if (!uri) {
			return undefined;
		}

		try {
			const stat = await this.fileService.resolve(uri);
			if (stat.isDirectory) {
				const image = pickBackgroundImageFromFolder(stat.children ?? []);
				if (!image) {
					this.logService.warn(`[workbench.backgroundImage] No supported image files found in folder: ${uri.fsPath}`);
				}
				return image;
			}
			if (!isSupportedBackgroundImageUri(uri)) {
				this.logService.warn(`[workbench.backgroundImage] Unsupported image file: ${uri.fsPath}`);
				return undefined;
			}
			return uri;
		} catch (error) {
			this.logService.warn(`[workbench.backgroundImage] Unable to read background image: ${uri.fsPath}`, error);
			return undefined;
		}
	}
}

registerBackgroundImageConfiguration();
registerBackgroundImageActions();
// Created before the workbench renders so the image layer is part of the first paint.
registerWorkbenchContribution2(WorkbenchBackgroundImageContribution.ID, WorkbenchBackgroundImageContribution, WorkbenchPhase.BlockRestore);
