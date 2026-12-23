/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Schemas } from '../../../../../base/common/network.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IFileStat } from '../../../../../platform/files/common/files.js';
import { ColorScheme } from '../../../../../platform/theme/common/theme.js';
import { BACKGROUND_IMAGE_SETTING_IMAGE, clampBackgroundImageBlur, clampBackgroundImageOpacity, DEFAULT_BACKGROUND_IMAGE_BLUR, DEFAULT_BACKGROUND_IMAGE_OPACITY, MAX_BACKGROUND_IMAGE_BLUR, isBackgroundImageBlendMode, isBackgroundImageSize, isSupportedBackgroundImageUri, parseBackgroundImageUri, pickBackgroundImageFromFolder, readBackgroundImageSettings, resolveBackgroundImageBlendMode, resolveBackgroundImageLayout } from '../../browser/backgroundImage.js';

suite('Workbench Background Image', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('parses absolute paths and file URIs', () => {
		const path = process.platform === 'win32' ? 'C:/images/background.png' : '/images/background.png';
		const fromPath = parseBackgroundImageUri(path);
		assert.strictEqual(fromPath?.scheme, Schemas.file);
		assert.strictEqual(fromPath?.fsPath, URI.file(path).fsPath);

		const fromUri = parseBackgroundImageUri('file:///images/background.png');
		assert.strictEqual(fromUri?.scheme, Schemas.file);
		assert.strictEqual(fromUri?.path, '/images/background.png');
	});

	test('ignores empty values, relative paths, and other schemes', () => {
		assert.strictEqual(parseBackgroundImageUri(undefined), undefined);
		assert.strictEqual(parseBackgroundImageUri(''), undefined);
		assert.strictEqual(parseBackgroundImageUri('   '), undefined);
		assert.strictEqual(parseBackgroundImageUri('relative/background.png'), undefined);
		assert.strictEqual(parseBackgroundImageUri('https://example.com/background.png'), undefined);
		assert.strictEqual(parseBackgroundImageUri('untitled:background'), undefined);
	});

	test('checks supported image extensions case-insensitively', () => {
		assert.strictEqual(isSupportedBackgroundImageUri(URI.file('/images/background.PNG')), true);
		assert.strictEqual(isSupportedBackgroundImageUri(URI.file('/images/background.webp')), true);
		assert.strictEqual(isSupportedBackgroundImageUri(URI.file('/images/background.svg')), true);
		assert.strictEqual(isSupportedBackgroundImageUri(URI.file('/images/background.txt')), false);
		assert.strictEqual(isSupportedBackgroundImageUri(URI.file('/images/background')), false);
	});

	test('clamps opacity and blur to their supported ranges', () => {
		assert.strictEqual(clampBackgroundImageOpacity(0.5), 0.5);
		assert.strictEqual(clampBackgroundImageOpacity(-1), 0);
		assert.strictEqual(clampBackgroundImageOpacity(2), 0.8);
		assert.strictEqual(clampBackgroundImageOpacity('0.5'), DEFAULT_BACKGROUND_IMAGE_OPACITY);
		assert.strictEqual(clampBackgroundImageOpacity(Number.NaN), DEFAULT_BACKGROUND_IMAGE_OPACITY);

		assert.strictEqual(clampBackgroundImageBlur(10), 10);
		assert.strictEqual(clampBackgroundImageBlur(-5), 0);
		assert.strictEqual(clampBackgroundImageBlur(1000), MAX_BACKGROUND_IMAGE_BLUR);
		assert.strictEqual(clampBackgroundImageBlur(undefined), DEFAULT_BACKGROUND_IMAGE_BLUR);
	});

	test('resolves layout styles', () => {
		assert.deepStrictEqual(resolveBackgroundImageLayout('cover'), { backgroundSize: 'cover', backgroundRepeat: 'no-repeat', backgroundPosition: 'center center' });
		assert.deepStrictEqual(resolveBackgroundImageLayout('contain'), { backgroundSize: 'contain', backgroundRepeat: 'no-repeat', backgroundPosition: 'center center' });
		assert.deepStrictEqual(resolveBackgroundImageLayout('stretch'), { backgroundSize: '100% 100%', backgroundRepeat: 'no-repeat', backgroundPosition: 'center center' });
		assert.deepStrictEqual(resolveBackgroundImageLayout('tile'), { backgroundSize: 'auto', backgroundRepeat: 'repeat', backgroundPosition: 'left top' });
	});

	test('resolves blend modes for the color scheme', () => {
		assert.strictEqual(resolveBackgroundImageBlendMode('auto', ColorScheme.LIGHT), 'multiply');
		assert.strictEqual(resolveBackgroundImageBlendMode('auto', ColorScheme.HIGH_CONTRAST_LIGHT), 'multiply');
		assert.strictEqual(resolveBackgroundImageBlendMode('auto', ColorScheme.DARK), 'lighten');
		assert.strictEqual(resolveBackgroundImageBlendMode('auto', ColorScheme.HIGH_CONTRAST_DARK), 'lighten');
		assert.strictEqual(resolveBackgroundImageBlendMode('normal', ColorScheme.DARK), 'normal');
		assert.strictEqual(resolveBackgroundImageBlendMode('multiply', ColorScheme.DARK), 'multiply');
		assert.strictEqual(resolveBackgroundImageBlendMode('lighten', ColorScheme.LIGHT), 'lighten');
	});

	test('validates size and blend mode values', () => {
		assert.strictEqual(isBackgroundImageSize('cover'), true);
		assert.strictEqual(isBackgroundImageSize('tile'), true);
		assert.strictEqual(isBackgroundImageSize('unknown'), false);
		assert.strictEqual(isBackgroundImageSize(undefined), false);
		assert.strictEqual(isBackgroundImageBlendMode('auto'), true);
		assert.strictEqual(isBackgroundImageBlendMode('overlay'), false);
	});

	test('picks a supported image from a folder', () => {
		const child = (name: string, isFile = true) => upcastPartial<IFileStat>({
			isFile,
			isDirectory: !isFile,
			resource: URI.file(`/images/${name}`),
		});
		const children = [child('notes.txt'), child('nested', false), child('first.png'), child('second.JPG')];
		assert.strictEqual(pickBackgroundImageFromFolder(children, () => 0)?.path, '/images/first.png');
		assert.strictEqual(pickBackgroundImageFromFolder(children, () => 0.99)?.path, '/images/second.JPG');
		assert.strictEqual(pickBackgroundImageFromFolder([child('notes.txt')]), undefined);
		assert.strictEqual(pickBackgroundImageFromFolder([]), undefined);
	});

	test('reads settings with defaults', () => {
		const values: Record<string, unknown> = { [BACKGROUND_IMAGE_SETTING_IMAGE]: '  /images/background.png  ' };
		const configurationService = upcastPartial<IConfigurationService>({
			getValue: (<T>(key: string): T => values[key] as T) as IConfigurationService['getValue'],
		});
		assert.deepStrictEqual(readBackgroundImageSettings(configurationService), {
			image: '/images/background.png',
			opacity: DEFAULT_BACKGROUND_IMAGE_OPACITY,
			blur: DEFAULT_BACKGROUND_IMAGE_BLUR,
			size: 'cover',
			blendMode: 'auto',
		});
	});
});
