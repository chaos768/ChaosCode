/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { getSdks, getSdkTargetForBuild, getSdkVersion, type IAgentSdkResults, sha256OfFile } from './common.ts';
import { buildOne } from './package.ts';

const OUTPUT_DIR = path.resolve(import.meta.dirname, '../../.build/chaos-agent-sdk');
const SDK_DIRECTORY = 'agent-sdk';
const BUNDLED_BASE = `bundled:${SDK_DIRECTORY}`;

interface IDistributionOptions {
	readonly platform: string;
	readonly arch: string;
	readonly baseUrl?: string;
	readonly outputDir?: string;
}

export interface IAgentSdkDistribution {
	readonly results: IAgentSdkResults;
	readonly publishDir: string;
	/** Only the archives required by this build, relative to publishDir. */
	readonly files: string[];
}

/** A supplied release manifest must still match this checkout and the build target. */
export function validatePublishedSdks(results: IAgentSdkResults, platform: string, arch: string): IAgentSdkResults {
	for (const sdk of getSdks()) {
		const target = getSdkTargetForBuild(platform, arch, sdk);
		const entry = results[sdk];
		if (!target || entry?.version !== getSdkVersion(sdk) || !entry.urlTemplate || !/^[a-f0-9]{64}$/.test(entry.integrityByTarget?.[target] ?? '')) {
			throw new Error(`Invalid or missing AGENT_SDK_RESULTS_FILE entry for ${sdk} on ${platform}-${arch}; rebuild the SDK manifest.`);
		}
		validateHttpsUrl(entry.urlTemplate);
	}
	return results;
}

function validateHttpsUrl(baseUrl: string): string {
	const url = new URL(baseUrl);
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
		throw new Error('Expected an HTTPS SDK base URL without credentials, query or fragment.');
	}
	return url.href.replace(/\/+$/, '');
}

/** Link the finished file atomically; never replace an existing release with different bytes. */
async function stageArchive(source: string, destination: string, sha256: string): Promise<void> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	try {
		await fs.link(source, destination);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw error;
		}
		if (await sha256OfFile(destination) !== sha256) {
			throw new Error(`Refusing to overwrite a different SDK archive at ${destination}`);
		}
	}
}

/** Build locked npm payloads and a per-target product manifest. Does not upload anything. */
export async function prepareAgentSdks(options: IDistributionOptions, build = buildOne): Promise<IAgentSdkDistribution> {
	const { platform, arch, outputDir = OUTPUT_DIR } = options;
	const baseUrl = options.baseUrl === undefined ? BUNDLED_BASE : validateHttpsUrl(options.baseUrl);
	const publishDir = path.join(outputDir, 'publish');
	const results: IAgentSdkResults = {};
	const files: string[] = [];
	await fs.mkdir(outputDir, { recursive: true });
	const outDir = await fs.mkdtemp(path.join(outputDir, 'staging-'));
	try {
		for (const sdk of getSdks()) {
			const sdkTarget = getSdkTargetForBuild(platform, arch, sdk);
			if (!sdkTarget) {
				throw new Error(`Unsupported SDK target: ${platform}-${arch}`);
			}
			const { sdkVersion, tgzPath, sha256 } = await build({ sdk, sdkTarget, outDir });
			const file = `${SDK_DIRECTORY}/${sdk}/${sdkVersion}/${sdkTarget}.tgz`;
			await stageArchive(tgzPath, path.join(publishDir, file), sha256);
			files.push(file);
			results[sdk] = {
				version: sdkVersion,
				urlTemplate: `${baseUrl}/${sdk}/${sdkVersion}/{sdkTarget}.tgz`,
				integrityByTarget: { [sdkTarget]: sha256 },
			};
		}
		const suffix = options.baseUrl ? 'https' : 'bundled';
		const manifest = `${platform}-${arch}-${suffix}.json`;
		await fs.writeFile(path.join(outDir, manifest), JSON.stringify(results, null, '\t') + '\n');
		await fs.rename(path.join(outDir, manifest), path.join(outputDir, manifest));
		console.log(`SDK manifest: ${path.join(outputDir, manifest)}`);
		return { results, publishDir, files };
	} finally {
		await fs.rm(outDir, { recursive: true, force: true });
	}
}

if (import.meta.filename === process.argv[1]) {
	const { values } = parseArgs({ options: {
		platform: { type: 'string', default: process.platform },
		arch: { type: 'string', default: process.arch },
		'base-url': { type: 'string' },
	} });
	prepareAgentSdks({ platform: values.platform, arch: values.arch, baseUrl: values['base-url'] }).catch(error => {
		console.error(error);
		process.exitCode = 1;
	});
}
