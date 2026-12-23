/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $ } from '../../../../../base/browser/dom.js';
import { localize } from '../../../../../nls.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { BrowserStartPage } from '../../browser/browserStartPage.js';
import {
	BROWSER_SEARCH_ENGINES,
	BROWSER_SEARCH_NONE,
	BrowserSearchEngineId,
	BrowserSearchEngineSettingId,
	buildSearchUrl,
	getBrowserSearchEngineLabel,
	resolveAddressBarInputType,
} from '../../common/browserSearch.js';
import { BrowserNavigationSource, IBrowserViewModel, normalizeBrowserViewUrl } from '../../common/browserView.js';
import { BrowserEditorInput } from '../../common/browserEditorInput.js';
import {
	BrowserEditor,
	BrowserEditorContribution,
	BrowserWidgetLocation,
	IBrowserEditorWidget,
} from '../browserEditor.js';
import { BrowserFavoritesFeature } from './browserFavoritesFeature.js';

interface ISearchEnginePickItem extends IQuickPickItem {
	readonly id: BrowserSearchEngineId;
}

/**
 * Start page shown in the content area when no URL is loaded. It provides a
 * search bar using the configured search engine and a grid of favorite sites
 * shared with the address bar. It hides as soon as a URL appears and
 * reappears when it's cleared.
 */
export class BrowserWelcomeFeature extends BrowserEditorContribution {

	private readonly _startPage: BrowserStartPage;
	private readonly _widget: IBrowserEditorWidget;
	private readonly _loading = $('.browser-page-loading', {
		role: 'progressbar',
		'aria-label': localize('browser.loadingPage', "Loading..."),
		hidden: true,
	});
	private _favoritesFeature: BrowserFavoritesFeature | undefined;
	private _visible = true;

	constructor(
		editor: BrowserEditor,
		@IConfigurationService private readonly _configurationService: IConfigurationService,
		@IQuickInputService private readonly _quickInputService: IQuickInputService,
	) {
		super(editor);

		this._startPage = this._register(new BrowserStartPage({
			title: localize('browser.startPage.title', "New Tab"),
			subtitle: localize('browser.startPage.subtitle', "Search the web or open a favorite"),
			getSearchEngineLabel: () => {
				const engine = this._getSearchEngine();
				return engine ? getBrowserSearchEngineLabel(engine) : localize('browser.startPage.address', "Address");
			},
			getSearchPlaceholder: () => {
				const engine = this._getSearchEngine();
				return engine ? localize('browser.startPage.searchPlaceholder', "Search with {0} or enter a URL", getBrowserSearchEngineLabel(engine)) : localize('browser.startPage.enterUrl', "Enter a URL");
			},
			getFavorites: () => this._getFavorites(),
			onRenameFavorite: url => void this._renameFavorite(url),
			onSearch: input => this._submitSearch(input),
			onSelectSearchEngine: anchor => void this._selectSearchEngine(anchor),
			onNavigate: url => this._navigate(url, 'urlInput'),
			onAddFavorite: prefill => void this._addFavorite(prefill),
			onRemoveFavorite: url => this._favoritesFeature?.removeFavorite(url),
		}));

		this._widget = { location: BrowserWidgetLocation.ContentArea, element: this._startPage.element, order: 50 };

		this._register(this._configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(BrowserSearchEngineSettingId)) {
				this._startPage.refreshSearchEngine();
			}
		}));
	}

	override get widgets(): readonly IBrowserEditorWidget[] {
		return [this._widget, { location: BrowserWidgetLocation.ContentArea, element: this._loading, order: this._widget.order + 1 }];
	}

	override onContainerCreated(): void {
		const favorites = this.editor.getContribution(BrowserFavoritesFeature);
		if (favorites) {
			this._favoritesFeature = favorites;
			this._register(favorites.onDidChangeFavorites(() => this._startPage.refreshFavorites()));
		}
		this._startPage.refreshFavorites();
	}

	override prerenderInput(input: BrowserEditorInput): void {
		this._show(input.url ? 'loading' : 'start');
	}

	protected override onModelAttached(model: IBrowserViewModel, store: DisposableStore): void {
		// A navigation can wait for the network proxy before Chromium reports loading.
		const update = (loading: boolean) => this._show(model.error || model.url ? 'page' : loading ? 'loading' : 'start');
		update(model.loading || !!this.editor.input?.url);
		store.add(model.onWillNavigate(url => {
			if (url && !model.url) {
				this._show('loading');
			}
		}));
		store.add(model.onDidChangeLoadingState(event => update(event.loading)));
		store.add(model.history.onDidChange(() => {
			if (this._visible) {
				this._startPage.refreshFavorites();
			}
		}));
		store.add(model.onDidNavigate(() => update(model.loading)));
	}

	override onModelDetached(): void {
		this._startPage.clearSearch();
		this._show('page');
	}

	override tryFocus(): boolean {
		return this._visible && this._startPage.focusSearch();
	}

	private _show(state: 'start' | 'loading' | 'page'): void {
		this._loading.hidden = state !== 'loading';
		const visible = state === 'start';
		this._visible = visible;
		if (visible) {
			this._startPage.refreshFavorites();
		}
		this._startPage.element.style.display = visible ? '' : 'none';
	}

	private _getSearchEngine(): BrowserSearchEngineId | undefined {
		const value = this._configurationService.getValue<string>(BrowserSearchEngineSettingId);
		return value === BROWSER_SEARCH_NONE ? undefined : BROWSER_SEARCH_ENGINES.find(engine => engine.id === value)?.id ?? BrowserSearchEngineId.Bing;
	}

	private _submitSearch(rawInput: string): void {
		const input = rawInput.trim();
		if (!input) {
			return;
		}
		const inputType = resolveAddressBarInputType(input);
		const engine = this._getSearchEngine();
		if (!engine || inputType === 'url') {
			this._navigate(input, 'urlInput');
		} else if (inputType === 'query' || inputType === 'unknown') {
			this._navigate(buildSearchUrl(input, engine), 'searchInput');
		}
	}

	private _navigate(url: string, source: BrowserNavigationSource): void {
		const input = this.editor.input;
		if (!input) {
			return;
		}
		input.navigate(url, { source });
		this._startPage.clearSearch();
	}

	private async _selectSearchEngine(anchor: HTMLElement): Promise<void> {
		const current = this._getSearchEngine();
		const items: ISearchEnginePickItem[] = BROWSER_SEARCH_ENGINES.map(engine => ({
			id: engine.id,
			label: engine.label,
			description: engine.id === current ? localize('browser.startPage.currentSearchEngine', "Current") : undefined,
		}));
		const picked = await this._quickInputService.pick(items, {
			title: localize('browser.startPage.selectSearchEngineTitle', "Select Search Engine"),
			placeHolder: localize('browser.startPage.selectSearchEnginePlaceholder', "Choose a search engine"),
			activeItem: items.find(item => item.id === current),
			anchor,
			anchorPosition: 'below',
		});
		if (picked && picked.id !== current) {
			await this._configurationService.updateValue(BrowserSearchEngineSettingId, picked.id, ConfigurationTarget.USER);
			this._startPage.refreshSearchEngine();
		}
	}

	private _getFavorites() {
		const favorites = this._favoritesFeature;
		if (!favorites) {
			return [];
		}
		const icons = new Map<string, string>();
		const history = this.editor.model?.history;
		// History is oldest first. Use the latest cached image per host without contacting any site.
		if (history && this._visible) {
			for (const entry of history.entries.items) {
				const icon = entry.icon && history.favicons.get(entry.icon);
				const host = icon && URL.parse(entry.url)?.host;
				if (host && icon && icon.startsWith('data:image/')) {
					icons.set(host, icon);
				}
			}
		}
		return favorites.favorites.map(url => ({ url, name: favorites.getFavoriteName(url), icon: icons.get(URL.parse(url)?.host ?? '') }));
	}

	private async _renameFavorite(url: string): Promise<void> {
		const favorites = this._favoritesFeature;
		if (!favorites) {
			return;
		}
		const name = await this._quickInputService.input({
			title: localize('browser.renameFavorite', "Rename Favorite"),
			prompt: localize('browser.renameFavoritePrompt', "Enter a name or leave it blank to use the domain name."),
			placeHolder: URL.parse(url)?.host ?? url,
			value: favorites.getFavoriteName(url) ?? '',
		});
		if (name !== undefined) {
			favorites.renameFavorite(url, name);
		}
	}

	private async _addFavorite(prefill: string): Promise<void> {
		const favorites = this._favoritesFeature;
		if (!favorites) {
			return;
		}
		const initial = prefill && resolveAddressBarInputType(prefill) === 'url' ? prefill : '';
		const value = await this._quickInputService.input({
			title: localize('browser.startPage.addFavoriteTitle', "Add Favorite"),
			prompt: localize('browser.startPage.addFavoritePrompt', "Enter the URL of the website to add to Favorites"),
			placeHolder: localize('browser.startPage.addFavoritePlaceholder', "https://example.com"),
			value: initial,
			validateInput: async input => {
				const trimmed = input.trim();
				if (!trimmed) {
					return localize('browser.startPage.urlRequired', "A URL is required");
				}
				const url = this._favoriteUrl(trimmed);
				if (!url) {
					return localize('browser.startPage.invalidUrl', "Enter a valid URL");
				}
				if (favorites.isFavorite(url)) {
					return localize('browser.startPage.favoriteAlreadyExists', "This URL is already in Favorites");
				}
				return undefined;
			}
		});
		if (value === undefined) {
			return;
		}
		const url = this._favoriteUrl(value.trim());
		if (url) {
			favorites.addFavorite(url);
		}
	}

	private _favoriteUrl(value: string): string | undefined {
		if (resolveAddressBarInputType(value) !== 'url') {
			return undefined;
		}
		const url = URL.parse(normalizeBrowserViewUrl(value));
		return url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : undefined;
	}
}

BrowserEditor.registerContribution(BrowserWelcomeFeature);
