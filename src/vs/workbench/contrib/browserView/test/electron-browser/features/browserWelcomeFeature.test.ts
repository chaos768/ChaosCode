/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../../base/browser/window.js';
import { Emitter, Event } from '../../../../../../base/common/event.js';
import { toDisposable } from '../../../../../../base/common/lifecycle.js';
import { upcastPartial } from '../../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../base/test/common/utils.js';
import { IConfigurationService } from '../../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../../platform/storage/common/storage.js';
import { workbenchInstantiationService } from '../../../../../test/browser/workbenchTestServices.js';
import { BrowserFavoritesFeature } from '../../../electron-browser/features/browserFavoritesFeature.js';
import { BrowserWelcomeFeature } from '../../../electron-browser/features/browserWelcomeFeature.js';
import { BrowserEditor } from '../../../electron-browser/browserEditor.js';
import { IBrowserViewModel } from '../../../common/browserView.js';
import { IBrowserViewLoadingEvent, IBrowserViewNavigationEvent } from '../../../../../../platform/browserView/common/browserView.js';
import { BrowserEditorInput } from '../../../common/browserEditorInput.js';

interface INavigation {
	readonly url: string;
	readonly source: string | undefined;
}

suite('Browser Start Page', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createEditor(navigations: INavigation[], favorites?: BrowserFavoritesFeature): BrowserEditor {
		const input = upcastPartial<BrowserEditorInput>({
			navigate: (url, options) => navigations.push({ url, source: options?.source })
		});
		const editor = upcastPartial<BrowserEditor>({
			onDidChangeModel: Event.None,
			input
		});
		Object.defineProperty(editor, 'getContribution', { value: () => favorites });
		return editor;
	}

	function appendStartPage(feature: BrowserWelcomeFeature): HTMLElement {
		const element = feature.widgets[0].element;
		mainWindow.document.body.appendChild(element);
		store.add(toDisposable(() => element.remove()));
		return element;
	}

	function submit(element: HTMLElement, value: string): void {
		const input = element.querySelector<HTMLInputElement>('.browser-start-page-search-input')!;
		const form = element.querySelector<HTMLElement>('.browser-start-page-search')!;
		input.value = value;
		form.dispatchEvent(new mainWindow.Event('submit', { bubbles: true, cancelable: true }));
	}

	test('shows a spinner before navigation commits and handles cancellation and failure', () => {
		const services = workbenchInstantiationService(undefined, store);
		const changed = store.add(new Emitter<{ model: IBrowserViewModel | undefined; isNew: boolean }>());
		const will = store.add(new Emitter<string>());
		const loading = store.add(new Emitter<IBrowserViewLoadingEvent>());
		const navigated = store.add(new Emitter<IBrowserViewNavigationEvent>());
		const editor = upcastPartial<BrowserEditor>({ onDidChangeModel: changed.event });
		const feature = store.add(services.createInstance(BrowserWelcomeFeature, editor));
		const [start, spinner] = feature.widgets.map(widget => widget.element);
		const state = () => [start.style.display !== 'none', !spinner.hidden];
		const target = 'https://example.com/';
		feature.prerenderInput(upcastPartial<BrowserEditorInput>({ url: target }));
		assert.deepStrictEqual(state(), [false, true]);
		let url = '';
		let error: IBrowserViewLoadingEvent['error'];
		const model = upcastPartial<IBrowserViewModel>({
			get url() { return url; },
			get error() { return error; },
			loading: false, onWillNavigate: will.event, onDidNavigate: navigated.event,
			onDidChangeLoadingState: loading.event,
			history: upcastPartial<IBrowserViewModel['history']>({ onDidChange: Event.None }),
		});
		changed.fire({ model, isNew: true });
		assert.deepStrictEqual(state(), [true, false]);
		will.fire(target);
		assert.deepStrictEqual(state(), [false, true]);
		assert.strictEqual(feature.tryFocus(), false);
		loading.fire({ loading: true });
		assert.deepStrictEqual(state(), [false, true]);
		loading.fire({ loading: false });
		assert.deepStrictEqual(state(), [true, false]);
		will.fire(target);
		error = { url: target, errorCode: -1, errorDescription: 'Failed' };
		loading.fire({ loading: false, error });
		assert.deepStrictEqual(state(), [false, false]);
		error = undefined;
		will.fire(target);
		url = target;
		navigated.fire(upcastPartial<IBrowserViewNavigationEvent>({ url }));
		assert.deepStrictEqual(state(), [false, false]);
	});

	test('submits URLs and searches with the configured engine', () => {
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(IConfigurationService, new TestConfigurationService({
			workbench: { browser: { searchEngine: 'duckduckgo' } }
		}));
		const navigations: INavigation[] = [];
		const feature = store.add(instantiationService.createInstance(BrowserWelcomeFeature, createEditor(navigations)));
		const element = appendStartPage(feature);
		const focused = feature.tryFocus();
		submit(element, 'example.com/path');
		const cleared = element.querySelector<HTMLInputElement>('.browser-start-page-search-input')!.value;
		submit(element, 'hello world');
		assert.deepStrictEqual({
			focused: focused && mainWindow.document.activeElement === element.querySelector<HTMLInputElement>('.browser-start-page-search-input')!,
			cleared,
			navigations
		}, {
			focused: true,
			cleared: '',
			navigations: [
				{ url: 'example.com/path', source: 'urlInput' },
				{ url: 'https://duckduckgo.com/?q=hello+world', source: 'searchInput' }
			]
		});
	});

	test('respects disabled web search and ignores empty input', () => {
		const services = workbenchInstantiationService(undefined, store);
		services.stub(IConfigurationService, new TestConfigurationService({ workbench: { browser: { searchEngine: 'none' } } }));
		const navigations: INavigation[] = [];
		const feature = store.add(services.createInstance(BrowserWelcomeFeature, createEditor(navigations)));
		const element = appendStartPage(feature);
		submit(element, '   ');
		submit(element, 'intranet');
		assert.deepStrictEqual(navigations, [{ url: 'intranet', source: 'urlInput' }]);
	});

	test('keeps the start page accessible in a narrow sessions editor', () => {
		const services = workbenchInstantiationService(undefined, store);
		const feature = store.add(services.createInstance(BrowserWelcomeFeature, createEditor([])));
		const root = mainWindow.document.createElement('div');
		root.className = 'agent-sessions-workbench';
		mainWindow.document.body.appendChild(root);
		store.add(toDisposable(() => root.remove()));
		const editor = root.appendChild(mainWindow.document.createElement('div'));
		editor.className = 'browser-root sessions-browser-empty';
		const actions = editor.appendChild(mainWindow.document.createElement('div'));
		actions.className = 'sessions-browser-empty-state';
		const wrapper = editor.appendChild(mainWindow.document.createElement('div'));
		wrapper.className = 'browser-container-wrapper';
		wrapper.style.cssText = 'position:relative;width:240px;height:160px;';
		const page = wrapper.appendChild(feature.widgets[0].element);
		assert.strictEqual(mainWindow.getComputedStyle(page).visibility, 'visible');
		assert.strictEqual(page.clientHeight, 160);
		assert.strictEqual(page.scrollWidth, page.clientWidth);
		assert.ok(feature.tryFocus());
		assert.strictEqual(mainWindow.document.activeElement, page.querySelector('input'));
		feature.prerenderInput(upcastPartial<BrowserEditorInput>({ url: 'https://example.com' }));
		assert.strictEqual(page.style.display, 'none');
		assert.strictEqual(feature.tryFocus(), false);
	});

	test('renders favorites, opens them, and removes them', () => {
		const instantiationService = workbenchInstantiationService(undefined, store);
		const navigations: INavigation[] = [];
		const changes = store.add(new Emitter<void>());
		let favorites = ['https://github.com/microsoft/vscode'];
		const fakeFavorites = upcastPartial<BrowserFavoritesFeature>({
			get favorites() {
				return favorites;
			},
			getFavoriteName: () => undefined,
			onDidChangeFavorites: changes.event,
			removeFavorite: (url) => {
				favorites = favorites.filter((favorite) => favorite !== url);
				changes.fire();
			}
		});
		const feature = store.add(instantiationService.createInstance(BrowserWelcomeFeature, createEditor(navigations, fakeFavorites)));
		feature.onContainerCreated();
		const element = appendStartPage(feature);
		const tile = element.querySelector<HTMLElement>('.browser-start-page-favorite')!;
		const displayed = {
			url: tile.dataset.url,
			label: tile.querySelector<HTMLElement>('.browser-start-page-favorite-label')!?.textContent,
			detail: tile.querySelector<HTMLElement>('.browser-start-page-favorite-detail')!?.textContent
		};
		tile.querySelector<HTMLElement>('.browser-start-page-favorite-open')!.click();
		const afterOpen = [...navigations];
		tile.querySelector<HTMLElement>('.browser-start-page-favorite-remove')!.click();
		assert.deepStrictEqual({
			displayed,
			afterOpen,
			remaining: favorites,
			empty: element.querySelector<HTMLElement>('.browser-start-page-favorites-empty')!?.textContent
		}, {
			displayed: { url: 'https://github.com/microsoft/vscode', label: 'github.com', detail: '/microsoft/vscode' },
			afterOpen: [{ url: 'https://github.com/microsoft/vscode', source: 'urlInput' }],
			remaining: [],
			empty: 'No favorites yet. Add a favorite from the address bar or by clicking Add Favorite.'
		});
	});

	test('shows the custom name and cached site icon, falling back when the image fails', () => {
		const services = workbenchInstantiationService(undefined, store);
		const url = 'https://example.com/docs';
		const favorites = upcastPartial<BrowserFavoritesFeature>({ favorites: [url], getFavoriteName: () => 'Docs', onDidChangeFavorites: Event.None });
		const editor = createEditor([], favorites);
		const icon = 'data:image/png;base64,AAAA';
		Object.defineProperty(editor, 'model', { value: { history: {
			entries: { items: [{ url: 'https://example.com/', icon: 'cached' }] },
			favicons: { get: () => icon }
		} } });
		const feature = store.add(services.createInstance(BrowserWelcomeFeature, editor));
		feature.onContainerCreated();
		const element = appendStartPage(feature);
		assert.strictEqual(element.querySelector('.browser-start-page-favorite-label')?.textContent, 'Docs');
		assert.strictEqual(element.querySelector('.browser-start-page-favorite-detail')?.textContent, 'example.com');
		const image = element.querySelector('img');
		assert.strictEqual(image?.src, icon);
		image?.dispatchEvent(new mainWindow.Event('error'));
		assert.strictEqual(element.querySelector('img'), null);
		assert.strictEqual(element.querySelector('.browser-start-page-favorite-avatar')?.textContent, 'D');
	});

	test('merges workspace favorites once, preserving global names and subsequent deletions', () => {
		const services = workbenchInstantiationService(undefined, store);
		const storage = services.get(IStorageService);
		const editor = upcastPartial<BrowserEditor>({ onDidChangeModel: Event.None });
		const first = store.add(services.createInstance(BrowserFavoritesFeature, editor));
		const shared = 'https://example.com/';
		const imported = 'https://example.org/';
		first.addFavorite(shared);
		first.renameFavorite(shared, 'Global');
		storage.store('workbench.browser.favorites', JSON.stringify([shared, imported]), StorageScope.WORKSPACE, StorageTarget.USER);
		storage.store('workbench.browser.favoriteNames', { [shared]: 'Local', [imported]: 'Docs' }, StorageScope.WORKSPACE, StorageTarget.USER);

		const second = store.add(services.createInstance(BrowserFavoritesFeature, editor));
		assert.deepStrictEqual(first.favorites, [shared, imported]);
		assert.strictEqual(second.getFavoriteName(shared), 'Global');
		assert.strictEqual(first.getFavoriteName(imported), 'Docs');
		assert.deepStrictEqual(storage.getObject('workbench.browser.favoriteNames', StorageScope.APPLICATION), { [shared]: 'Global', [imported]: 'Docs' });
		assert.strictEqual(storage.get('workbench.browser.favorites', StorageScope.WORKSPACE), undefined);
		assert.strictEqual(storage.get('workbench.browser.favoriteNames', StorageScope.WORKSPACE), undefined);
		second.removeFavorite(imported);
		const reopened = store.add(services.createInstance(BrowserFavoritesFeature, editor));
		assert.deepStrictEqual(reopened.favorites, [shared]);
		assert.strictEqual(reopened.getFavoriteName(imported), undefined);
	});

	test('custom names sync across editors, reset and disappear on removal', () => {
		const services = workbenchInstantiationService(undefined, store);
		const editor = upcastPartial<BrowserEditor>({ onDidChangeModel: Event.None });
		const first = store.add(services.createInstance(BrowserFavoritesFeature, editor));
		const second = store.add(services.createInstance(BrowserFavoritesFeature, editor));
		const url = 'https://example.com/';
		first.addFavorite(url);
		first.renameFavorite(url, '  Example site  ');
		assert.strictEqual(second.getFavoriteName(url), 'Example site');
		second.renameFavorite(url, '  ');
		assert.strictEqual(first.getFavoriteName(url), undefined);
		first.renameFavorite(url, 'New name');
		second.removeFavorite(url);
		first.addFavorite(url);
		assert.strictEqual(first.getFavoriteName(url), undefined);
	});

	test('favorites feature exposes add, remove, and change notifications', () => {
		const instantiationService = workbenchInstantiationService(undefined, store);
		const editor = upcastPartial<BrowserEditor>({ onDidChangeModel: Event.None });
		const feature = store.add(instantiationService.createInstance(BrowserFavoritesFeature, editor));
		const second = store.add(instantiationService.createInstance(BrowserFavoritesFeature, editor));
		const changes: string[][] = [];
		store.add(second.onDidChangeFavorites(() => changes.push([...second.favorites])));
		feature.addFavorite('https://example.com');
		feature.addFavorite('https://example.com');
		feature.addFavorite('https://github.com');
		feature.removeFavorite('https://example.com');
		feature.removeFavorite('https://example.com');
		assert.deepStrictEqual({
			changes,
			favorites: feature.favorites,
			stored: instantiationService.get(IStorageService).get('workbench.browser.favorites', StorageScope.APPLICATION)
		}, {
			changes: [['https://example.com'], ['https://example.com', 'https://github.com'], ['https://github.com']],
			favorites: ['https://github.com'],
			stored: JSON.stringify(['https://github.com'])
		});
	});
});
