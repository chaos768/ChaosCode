/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../../../base/common/network.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { BACKGROUND_IMAGE_SETTING_IMAGE, backgroundImageExtensions, parseBackgroundImageUri } from './backgroundImage.js';

const BACKGROUND_IMAGE_CATEGORY = localize2('backgroundImage.category', "Background Image");

const SET_BACKGROUND_IMAGE_COMMAND_ID = 'workbench.action.setBackgroundImage';
const SET_BACKGROUND_IMAGE_FOLDER_COMMAND_ID = 'workbench.action.setBackgroundImageFolder';
const CLEAR_BACKGROUND_IMAGE_COMMAND_ID = 'workbench.action.clearBackgroundImage';

class SetBackgroundImageAction extends Action2 {

	constructor() {
		super({
			id: SET_BACKGROUND_IMAGE_COMMAND_ID,
			title: localize2('backgroundImage.setImage', "Set Image..."),
			category: BACKGROUND_IMAGE_CATEGORY,
			menu: [{ id: MenuId.CommandPalette }],
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const configurationService = accessor.get(IConfigurationService);
		const fileDialogService = accessor.get(IFileDialogService);
		const current = parseBackgroundImageUri(configurationService.getValue<string>(BACKGROUND_IMAGE_SETTING_IMAGE));
		const selected = await fileDialogService.showOpenDialog({
			title: localize('backgroundImage.setImage.title', "Set Background Image"),
			openLabel: localize('backgroundImage.setImage.openLabel', "Set Background Image"),
			canSelectFiles: true,
			canSelectFolders: false,
			canSelectMany: false,
			filters: [{
				name: localize('backgroundImage.images', "Images"),
				extensions: [...backgroundImageExtensions],
			}],
			availableFileSystems: [Schemas.file],
			defaultUri: current,
		});
		const image = selected?.[0];
		if (image) {
			await configurationService.updateValue(BACKGROUND_IMAGE_SETTING_IMAGE, image.fsPath, ConfigurationTarget.USER);
		}
	}
}

class SetBackgroundImageFolderAction extends Action2 {

	constructor() {
		super({
			id: SET_BACKGROUND_IMAGE_FOLDER_COMMAND_ID,
			title: localize2('backgroundImage.setFolder', "Set Image Folder..."),
			category: BACKGROUND_IMAGE_CATEGORY,
			menu: [{ id: MenuId.CommandPalette }],
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const configurationService = accessor.get(IConfigurationService);
		const fileDialogService = accessor.get(IFileDialogService);
		const current = parseBackgroundImageUri(configurationService.getValue<string>(BACKGROUND_IMAGE_SETTING_IMAGE));
		const selected = await fileDialogService.showOpenDialog({
			title: localize('backgroundImage.setFolder.title', "Set Background Image Folder"),
			openLabel: localize('backgroundImage.setFolder.openLabel', "Set Folder"),
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			availableFileSystems: [Schemas.file],
			defaultUri: current,
		});
		const folder = selected?.[0];
		if (folder) {
			await configurationService.updateValue(BACKGROUND_IMAGE_SETTING_IMAGE, folder.fsPath, ConfigurationTarget.USER);
		}
	}
}

class ClearBackgroundImageAction extends Action2 {

	constructor() {
		super({
			id: CLEAR_BACKGROUND_IMAGE_COMMAND_ID,
			title: localize2('backgroundImage.clear', "Remove"),
			category: BACKGROUND_IMAGE_CATEGORY,
			menu: [{ id: MenuId.CommandPalette }],
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IConfigurationService).updateValue(BACKGROUND_IMAGE_SETTING_IMAGE, '', ConfigurationTarget.USER);
	}
}

export function registerBackgroundImageActions(): void {
	registerAction2(SetBackgroundImageAction);
	registerAction2(SetBackgroundImageFolderAction);
	registerAction2(ClearBackgroundImageAction);
}
