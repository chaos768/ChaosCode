/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'node:test';
import { prepareAgentSdks, validatePublishedSdks } from '../chaos.ts';
import { getSdks, getSdkVersion, sha256OfFile } from '../common.ts';
import type { IBuildArgs, IBuildResult } from '../package.ts';

const target = { platform: 'win32', arch: 'x64' };
const sdkTarget = 'win32-x64';
const baseUrl = 'https://downloads.example.org/agent-sdk';

async function buildFixture({ sdk, outDir }: IBuildArgs): Promise<IBuildResult> {
	const tgzPath = path.join(outDir, `${sdk}.tgz`);
	await fs.writeFile(tgzPath, sdk);
	return { tgzPath, sdkVersion: getSdkVersion(sdk), sha256: await sha256OfFile(tgzPath), sizeBytes: sdk.length };
}

suite('ChaosCode SDK distribution', () => {
	test('bundled and HTTPS builds share immutable archives with versioned, target-specific manifests', async t => {
		const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-build-'));
		t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
		const local = await prepareAgentSdks({ ...target, outputDir }, buildFixture);
		const remote = await prepareAgentSdks({ ...target, outputDir, baseUrl: baseUrl + '/' }, buildFixture);
		assert.deepEqual(local.files, remote.files);
		assert.deepEqual(JSON.parse(await fs.readFile(path.join(outputDir, `${sdkTarget}-bundled.json`), 'utf8')), local.results);
		assert.deepEqual(JSON.parse(await fs.readFile(path.join(outputDir, `${sdkTarget}-https.json`), 'utf8')), remote.results);
		for (const sdk of getSdks()) {
			const version = getSdkVersion(sdk);
			const archive = `agent-sdk/${sdk}/${version}/${sdkTarget}.tgz`;
			assert.ok(local.files.includes(archive));
			const hash = await sha256OfFile(path.join(local.publishDir, archive));
			assert.deepEqual(local.results[sdk], {
				version, urlTemplate: `bundled:agent-sdk/${sdk}/${version}/{sdkTarget}.tgz`, integrityByTarget: { [sdkTarget]: hash },
			});
			assert.deepEqual(remote.results[sdk], { ...local.results[sdk], urlTemplate: `${baseUrl}/${sdk}/${version}/{sdkTarget}.tgz` });
		}
		validatePublishedSdks(remote.results, target.platform, target.arch);
		assert.throws(() => validatePublishedSdks(remote.results, target.platform, 'arm64'), /AGENT_SDK_RESULTS_FILE/);
		assert.throws(() => validatePublishedSdks(local.results, target.platform, target.arch), /HTTPS/);
		const archive = path.join(local.publishDir, local.files[0]);
		await fs.writeFile(archive, 'different');
		await assert.rejects(prepareAgentSdks({ ...target, outputDir }, buildFixture), /Refusing to overwrite/);
		assert.equal(await fs.readFile(archive, 'utf8'), 'different');
	});

	test('rejects missing manifests and insecure download origins', async () => {
		assert.throws(() => validatePublishedSdks({}, target.platform, target.arch), /AGENT_SDK_RESULTS_FILE/);
		await assert.rejects(prepareAgentSdks({ ...target, baseUrl: 'http://example.org' }, buildFixture), /HTTPS/);
		await assert.rejects(prepareAgentSdks({ ...target, baseUrl: 'https://user:pass@example.org' }, buildFixture), /HTTPS/);
	});
});
