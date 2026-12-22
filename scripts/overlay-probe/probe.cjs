const { app, BrowserWindow, WebContentsView } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const output = fs.mkdtempSync(path.join(root, '.build/overlay-probe-'));
const report = path.join(output, 'result.json');
const frameName = 'chaos-overlay-probe';
const size = { width: 560, height: 340 };
const menuOrigin = { x: 120, y: 96 };
const sampleMs = 750;
const timeoutMs = 15000;
app.setPath('userData', path.join(output, 'profile'));

function finish(result, code) {
	fs.writeFileSync(report, JSON.stringify(result, null, 2));
	app.exit(code);
}

function bundle() {
	const { buildSync } = require(path.join(root, 'build/node_modules/esbuild'));
	buildSync({
		entryPoints: [path.join(__dirname, 'owner.js')], bundle: true, platform: 'browser',
		outfile: path.join(output, 'owner.js'), loader: { '.ttf': 'dataurl', '.svg': 'dataurl' },
		tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }
	});
	fs.copyFileSync(path.join(__dirname, 'owner.html'), path.join(output, 'owner.html'));
}

async function run() {
	bundle();
	const owner = new BrowserWindow({ ...size, useContentSize: true, show: false, skipTaskbar: true,
		webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
	owner.setMenu(null);
	let overlay;
	owner.webContents.setWindowOpenHandler(details => {
		if (overlay || details.url !== 'about:blank' || details.frameName !== frameName) {
			return { action: 'deny' };
		}
		return { action: 'allow', overrideBrowserWindowOptions: {
			parent: owner, ...owner.getContentBounds(), transparent: true, frame: false,
			hasShadow: false, resizable: false, show: false, skipTaskbar: true,
			webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true }
		} };
	});
	owner.webContents.on('did-create-window', child => {
		overlay = child;
		child.setMenu(null);
		child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
		child.webContents.on('will-navigate', event => event.preventDefault());
	});
	const page = new WebContentsView({ webPreferences: { sandbox: true } });
	owner.contentView.addChildView(page);
	page.setBounds({ x: 0, y: 48, width: size.width, height: size.height - 48 });
	await owner.loadFile(path.join(output, 'owner.html'));
	await page.webContents.loadURL('data:text/html,<video muted autoplay style="width:100%"></video>');
	owner.showInactive();
	await page.webContents.executeJavaScript(`(async () => {
		const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
		const video = document.querySelector('video');
		window.framesPresented = 0;
		let hue = 0;
		setInterval(() => {
			ctx.fillStyle = 'hsl(' + hue++ * 5 + ' 55% 38%)';
			ctx.fillRect(0, 0, canvas.width, canvas.height);
		}, 32);
		video.srcObject = canvas.captureStream(30);
		const count = () => { window.framesPresented++; video.requestVideoFrameCallback(count); };
		count();
		await video.play();
		return true;
	})()`);
	const sample = () => page.webContents.executeJavaScript('window.framesPresented');
	const rect = await owner.webContents.executeJavaScript(`window.mountOverlay('${frameName}', ${JSON.stringify(menuOrigin)})`);
	assert.ok(overlay && overlay.getParentWindow() === owner);
	assert.ok(rect.width > 0 && rect.height > 0 && rect.y >= page.getBounds().y);
	overlay.setBounds(owner.getContentBounds());
	overlay.setShape([rect]);
	overlay.show();
	const before = await sample();
	await wait(sampleMs);
	const after = await sample();
	assert.ok(page.getVisible() && overlay.isVisible() && after > before);
	const shot = await overlay.webContents.capturePage();
	const bitmap = shot.toBitmap();
	// Sample inside the menu, not the translucent wallpaper outside the shaped region.
	const pixels = shot.getSize();
	const sampleX = Math.floor((rect.x + rect.width * .85) * pixels.width / size.width);
	const sampleY = Math.floor((rect.y + rect.height / 2) * pixels.height / size.height);
	const bytesPerPixel = 4;
	const offset = (sampleY * pixels.width + sampleX) * bytesPerPixel;
	const alpha = bitmap[offset + bytesPerPixel - 1];
	assert.ok(alpha > 0 && alpha < 255, 'menu interior must be translucent: ' + alpha);
	const aligned = await owner.webContents.executeJavaScript('window.checkWallpaper()');
	assert.ok(aligned, 'different wallpaper coordinates');
	const point = { x: rect.x + Math.floor(rect.width / 2), y: rect.y + Math.floor(rect.height / 2) };
	overlay.webContents.sendInputEvent({ type: 'mouseMove', ...point });
	for (const type of ['mouseDown', 'mouseUp']) {
		overlay.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
	}
	await wait(200);
	const clicks = await owner.webContents.executeJavaScript('window.actionCount');
	assert.equal(clicks, 1);
	await owner.webContents.executeJavaScript('window.disposeOverlay()');
	overlay.destroy();
	assert.ok(overlay.isDestroyed() && page.getVisible());
	finish({ before, after, sampleMs, clicks, rect, alpha, aligned, destroyed: true }, 0);
}

setTimeout(() => finish({ error: 'Probe timeout' }, 2), timeoutMs);
app.whenReady().then(run).catch(error => finish({ error: error.stack }, 1));
