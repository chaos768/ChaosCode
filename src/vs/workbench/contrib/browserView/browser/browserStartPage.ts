/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/browserStartPage.css';
import { $, addDisposableListener, EventType, reset } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';

export interface IBrowserStartPageFavoriteDisplay {
	readonly label: string;
	readonly detail: string;
}

export interface IBrowserStartPageFavorite {
	readonly url: string;
	readonly name?: string;
	readonly icon?: string;
}

export interface IBrowserStartPageOptions {
	readonly title: string;
	readonly subtitle: string;
	readonly getSearchEngineLabel: () => string;
	readonly getSearchPlaceholder: () => string;
	readonly getFavorites: () => readonly IBrowserStartPageFavorite[];
	readonly onRenameFavorite: (url: string) => void;
	readonly onSearch: (input: string) => void;
	readonly onSelectSearchEngine: (anchor: HTMLElement) => void;
	readonly onNavigate: (url: string) => void;
	readonly onAddFavorite: (prefill: string) => void;
	readonly onRemoveFavorite: (url: string) => void;
}

/**
 * Default label and secondary detail for a favorite without a custom name.
 */
export function getBrowserStartPageFavoriteDisplay(url: string): IBrowserStartPageFavoriteDisplay {
	const parsed = URL.parse(url);
	if (parsed?.host) {
		const label = parsed.host.replace(/^www\./i, '');
		const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
		return { label: label || url, detail: path + (parsed.search ?? '') };
	}
	const withoutScheme = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/$/, '');
	return { label: withoutScheme || url, detail: '' };
}

/**
 * The integrated browser's start page shown in place of a blank page when no
 * URL is loaded. Provides a search bar with an engine selector and a
 * favorites grid.
 */
export class BrowserStartPage extends Disposable {

	readonly element: HTMLElement;
	private _engineButton!: HTMLButtonElement;
	private _engineLabel!: HTMLElement;
	private _searchInput!: HTMLInputElement;
	private _favoritesContent!: HTMLElement;

	constructor(private readonly _options: IBrowserStartPageOptions) {
		super();
		this.element = $('.browser-welcome-container.browser-start-page-container');

		const page = $('.browser-start-page');

		page.appendChild(this._createHeader());
		this._createSearch(page);
		this._createFavorites(page);
		this.element.appendChild(page);
		this.refreshSearchEngine();
		this.refreshFavorites();
	}

	private _createHeader(): HTMLElement {
		const header = $('.browser-start-page-header');
		const logo = $('.browser-start-page-logo');
		logo.appendChild(renderIcon(Codicon.globe));
		header.appendChild(logo);

		const title = $('h2.browser-start-page-title');
		title.textContent = this._options.title;
		header.appendChild(title);

		const subtitle = $('.browser-start-page-subtitle');
		subtitle.textContent = this._options.subtitle;
		header.appendChild(subtitle);
		return header;
	}

	private _createSearch(page: HTMLElement): void {

		const searchForm = $('form.browser-start-page-search', { role: 'search' });
		this._engineButton = $('button.browser-start-page-engine', { type: 'button' });
		this._engineButton.appendChild(renderIcon(Codicon.search));
		this._engineLabel = $('.browser-start-page-engine-label');
		this._engineButton.appendChild(this._engineLabel);
		const engineChevron = $('span.browser-start-page-engine-chevron');
		engineChevron.appendChild(renderIcon(Codicon.chevronDown));
		this._engineButton.appendChild(engineChevron);
		searchForm.appendChild(this._engineButton);

		this._searchInput = $('input.browser-start-page-search-input', {
			type: 'text',
			'aria-label': localize('browser.startPage.searchInputAriaLabel', "Search or enter URL"),
			autocomplete: 'off',
			spellcheck: 'false',
		});
		searchForm.appendChild(this._searchInput);

		const submitButton = $('button.browser-start-page-search-submit', {
			type: 'submit',
			'aria-label': localize('browser.startPage.search', "Search"),
			title: localize('browser.startPage.search', "Search"),
		});
		submitButton.appendChild(renderIcon(Codicon.arrowRight));
		searchForm.appendChild(submitButton);
		page.appendChild(searchForm);

		this._bindSearch(searchForm);
	}

	private _createFavorites(page: HTMLElement): void {
		const favorites = $('.browser-start-page-favorites');
		const favoritesHeader = $('.browser-start-page-favorites-header');
		const favoritesTitle = $('h3.browser-start-page-favorites-title');
		favoritesTitle.textContent = localize('browser.startPage.favorites', "Favorites");
		favoritesHeader.appendChild(favoritesTitle);

		const addFavoriteButton = $('button.browser-start-page-add-favorite', {
			type: 'button',
			title: localize('browser.startPage.addFavorite', "Add Favorite"),
		});
		addFavoriteButton.appendChild(renderIcon(Codicon.add));
		const addFavoriteLabel = $('span');
		addFavoriteLabel.textContent = localize('browser.startPage.addFavorite', "Add Favorite");
		addFavoriteButton.appendChild(addFavoriteLabel);
		favoritesHeader.appendChild(addFavoriteButton);
		favorites.appendChild(favoritesHeader);

		this._favoritesContent = $('.browser-start-page-favorites-content');
		favorites.appendChild(this._favoritesContent);
		page.appendChild(favorites);

		this._bindFavorites(addFavoriteButton);
	}

	private _bindSearch(searchForm: HTMLElement): void {
		this._register(addDisposableListener(searchForm, EventType.SUBMIT, event => {
			event.preventDefault();
			this._options.onSearch(this._searchInput.value);
		}));
		this._register(addDisposableListener(this._engineButton, EventType.CLICK, () => {
			this._options.onSelectSearchEngine(this._engineButton);
		}));
		this._register(addDisposableListener(this._searchInput, EventType.KEY_DOWN, event => {
			if (event.key === 'Escape' && this._searchInput.value.length > 0) {
				event.preventDefault();
				event.stopPropagation();
				this._searchInput.value = '';
			}
		}));
	}

	private _bindFavorites(addFavoriteButton: HTMLElement): void {
		this._register(addDisposableListener(addFavoriteButton, EventType.CLICK, () => {
			this._options.onAddFavorite(this._searchInput.value.trim());
		}));
		this._register(addDisposableListener(this._favoritesContent, 'error', event => {
			const image = event.target as HTMLElement;
			if (image.matches('.browser-start-page-favorite-avatar img')) {
				image.remove();
			}
		}, true));
		this._register(addDisposableListener(this._favoritesContent, EventType.CLICK, event => {
			const target = event.target as HTMLElement | null;
			if (!target) {
				return;
			}
			const tile = target.closest<HTMLElement>('.browser-start-page-favorite');
			const url = tile?.dataset.url;
			if (!url) {
				return;
			}
			if (target.closest('.browser-start-page-favorite-edit')) {
				this._options.onRenameFavorite(url);
			} else if (target.closest('.browser-start-page-favorite-remove')) {
				this._options.onRemoveFavorite(url);
			} else if (target.closest('.browser-start-page-favorite-open')) {
				this._options.onNavigate(url);
			}
		}));
	}

	clearSearch(): void {
		this._searchInput.value = '';
	}

	focusSearch(): boolean {
		if (!this._searchInput.isConnected) {
			return false;
		}
		this._searchInput.focus();
		return true;
	}

	refreshSearchEngine(): void {
		const label = this._options.getSearchEngineLabel();
		const changeLabel = localize('browser.startPage.changeSearchEngine', "Change Search Engine");
		this._engineLabel.textContent = label;
		this._engineButton.title = changeLabel;
		this._engineButton.setAttribute('aria-label', localize('browser.startPage.searchEngineAriaLabel', "Search engine: {0}", label));
		this._searchInput.placeholder = this._options.getSearchPlaceholder();
	}

	refreshFavorites(): void {
		reset(this._favoritesContent);
		const favorites = this._options.getFavorites();
		if (favorites.length === 0) {
			const empty = $('.browser-start-page-favorites-empty');
			empty.textContent = localize('browser.startPage.noFavorites', "No favorites yet. Add a favorite from the address bar or by clicking Add Favorite.");
			this._favoritesContent.appendChild(empty);
			return;
		}

		const grid = $('.browser-start-page-favorites-grid', { role: 'list' });
		for (const favorite of favorites) {
			grid.appendChild(this._createFavoriteTile(favorite));
		}
		this._favoritesContent.appendChild(grid);
	}

	private _createFavoriteTile({ url, name, icon }: IBrowserStartPageFavorite): HTMLElement {
		const display = getBrowserStartPageFavoriteDisplay(url);
		const label = name || display.label;
		const detail = name ? display.label : display.detail;
		const initial = Array.from(label.replace(/^www\./i, ''))[0]?.toUpperCase() ?? '?';

		const tile = $('.browser-start-page-favorite', { role: 'listitem' });
		tile.dataset.url = url;

		const openButton = $('button.browser-start-page-favorite-open', {
			type: 'button',
			title: url,
			'aria-label': localize('browser.startPage.openFavorite', "Open {0}", label),
		});

		const avatar = $('.browser-start-page-favorite-avatar', { 'aria-hidden': 'true' });
		avatar.textContent = initial;
		if (icon) {
			const image = $('img', { src: icon, alt: '' });
			avatar.appendChild(image);
		}
		openButton.appendChild(avatar);

		const labelElement = $('.browser-start-page-favorite-label');
		labelElement.textContent = label;
		openButton.appendChild(labelElement);

		if (detail) {
			const detailElement = $('.browser-start-page-favorite-detail');
			detailElement.textContent = detail;
			openButton.appendChild(detailElement);
		}
		tile.appendChild(openButton);

		const editLabel = localize('browser.startPage.renameFavorite', "Rename Favorite");
		const editButton = $('button.browser-start-page-favorite-edit', { type: 'button', title: editLabel, 'aria-label': editLabel });
		editButton.appendChild(renderIcon(Codicon.edit));
		tile.appendChild(editButton);

		const removeButton = $('button.browser-start-page-favorite-remove', {
			type: 'button',
			title: localize('browser.startPage.removeFavorite', "Remove from Favorites"),
			'aria-label': localize('browser.startPage.removeFavorite', "Remove from Favorites"),
		});
		removeButton.appendChild(renderIcon(Codicon.close));
		tile.appendChild(removeButton);

		return tile;
	}
}
