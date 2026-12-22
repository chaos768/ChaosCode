import { Menu } from '../../src/vs/base/browser/ui/menu/menu.js';
import { Action } from '../../src/vs/base/common/actions.js';
import { ensureCodeWindow } from '../../src/vs/base/browser/window.js';
import { registerWindow } from '../../src/vs/base/browser/dom.js';
import { cloneGlobalStylesheets } from '../../src/vs/base/browser/domStylesheets.js';

window.actionCount = 0;
window.mountOverlay = async (name, origin) => {
	const child = window.open('about:blank', name, 'popup=yes');
	if (!child) {
		throw new Error('Overlay denied');
	}
	ensureCodeWindow(child, 2);
	const registration = registerWindow(child);
	const doc = child.document;
	const styles = Array.from(document.querySelectorAll('link[rel=stylesheet],style'), node => {
		const clone = node.cloneNode(true);
		const loaded = node.tagName === 'LINK' ? new Promise((resolve, reject) => {
			clone.onload = resolve;
			clone.onerror = () => reject(new Error('Stylesheet did not load'));
		}) : undefined;
		doc.head.appendChild(clone);
		return loaded;
	});
	await Promise.all(styles);
	doc.body.className = document.body.className;
	const container = doc.createElement('div');
	container.className = 'context-view';
	container.style.cssText = `position:absolute;left:${origin.x}px;top:${origin.y}px`;
	doc.body.appendChild(container);
	const action = new Action('probe.run', 'Test menu action', undefined, true, () => { window.actionCount++; });
	const menu = new Menu(container, [action], {}, {
		foregroundColor: '#ffffff', backgroundColor: 'rgba(28, 35, 48, .78)',
		selectionBackgroundColor: '#305780', selectionForegroundColor: '#ffffff'
	});
	const globalStyles = cloneGlobalStylesheets(child);
	window.checkWallpaper = () => {
		const source = window.getComputedStyle(document.body, '::before');
		const overlay = child.getComputedStyle(doc.body, '::before');
		return source.backgroundImage !== 'none' && source.backgroundImage === overlay.backgroundImage &&
			source.width === overlay.width && source.height === overlay.height && source.opacity === overlay.opacity;
	};
	window.disposeOverlay = () => {
		menu.dispose();
		action.dispose();
		globalStyles.dispose();
		registration.dispose();
	};
	const rect = container.getBoundingClientRect();
	return { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
};
