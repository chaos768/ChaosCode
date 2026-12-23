/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs/promises';
import { homedir } from 'os';
import { join, normalize } from '../../../../base/common/path.js';
import { ILogService } from '../../../log/common/log.js';

/**
 * The directory name the Claude Agent SDK uses for a session recorded under
 * `cwd`. Mirrors the SDK's own sanitization (and its length-capped hash suffix)
 * so transcripts are located and written to the exact folder the SDK reads.
 */
const CLAUDE_PROJECT_DIR_MAX_LENGTH = 200;
const CLAUDE_PROJECT_DIR_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CLAUDE_PROJECT_DIR_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const INVALID_PROJECT_DIR_CHARS = /[^a-zA-Z0-9]/g;
const RELOCATED_TRANSCRIPT_ENTRY_TYPE = 'relocated';
const TRANSCRIPT_TAIL_SCAN_BYTES = 256 * 1024;

export interface IMigrateClaudeSessionProjectOptions {
	readonly sessionId: string;
	readonly fromCwd: string;
	readonly toCwd: string;
	readonly logService: ILogService;
	readonly env?: NodeJS.ProcessEnv;
}

/** Root directory holding one sub folder per working directory. */
export function claudeProjectsRoot(env: NodeJS.ProcessEnv = process.env): string {
	const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
	return join(normalize(configDir.normalize('NFC')), 'projects');
}

/** Folder name the Claude Agent SDK derives from a working directory. */
export function claudeProjectDirectoryName(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
	if (env.CLAUDE_CONFIG_DIR) {
		const override = env.CLAUDE_CODE_PROJECT_DIR_NAME;
		if (override && CLAUDE_PROJECT_DIR_NAME_PATTERN.test(override) && !CLAUDE_PROJECT_DIR_RESERVED_NAMES.test(override)) {
			return override;
		}
	}
	const sanitized = cwd.replace(INVALID_PROJECT_DIR_CHARS, '-');
	if (sanitized.length <= CLAUDE_PROJECT_DIR_MAX_LENGTH) {
		return sanitized;
	}
	return `${sanitized.slice(0, CLAUDE_PROJECT_DIR_MAX_LENGTH)}-${Math.abs(stringHash(cwd)).toString(36)}`;
}

/** Java-style 32-bit string hash used by the SDK for path-derived folder names. */
function stringHash(value: string): number {
	let hash = 0;
	for (let index = 0; index < value.length; index++) {
		hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
	}
	return hash;
}

/**
 * Relocates a Claude Agent SDK session transcript from the project folder of
 * its recorded working directory to the project folder of its new working
 * directory and stamps the transcript with a `relocated` entry, matching what
 * the Claude CLI itself writes when a session changes directories.
 *
 * The Claude SDK resolves a transcript's working directory from the last
 * `relocated` entry before the transcript's head `cwd`, and discovers a
 * resumed session by scanning all project folders, so both the file move and
 * the stamp are needed for the session to keep working in the new location.
 */
export async function migrateClaudeSessionProject(options: IMigrateClaudeSessionProjectOptions): Promise<void> {
	const { sessionId, fromCwd, toCwd, logService } = options;
	if (samePath(fromCwd, toCwd)) {
		return;
	}

	const projectsRoot = claudeProjectsRoot(options.env);
	const sourceDir = join(projectsRoot, claudeProjectDirectoryName(fromCwd, options.env));
	const targetDir = join(projectsRoot, claudeProjectDirectoryName(toCwd, options.env));
	const transcriptName = `${sessionId}.jsonl`;
	const sourceTranscript = join(sourceDir, transcriptName);
	const targetTranscript = join(targetDir, transcriptName);

	if (sourceDir === targetDir) {
		if (await fileExists(sourceTranscript)) {
			await stampRelocated(sourceTranscript, sessionId, toCwd);
		}
		return;
	}

	const sourceExists = await fileExists(sourceTranscript);
	const targetExists = await fileExists(targetTranscript);
	if (!sourceExists && !targetExists) {
		return;
	}

	if (sourceExists && targetExists) {
		logService.warn(`[Claude] Not migrating session ${sessionId}: both ${sourceTranscript} and ${targetTranscript} exist`);
		return;
	}

	await fs.mkdir(targetDir, { recursive: true });
	if (sourceExists) {
		await moveFile(sourceTranscript, targetTranscript);
		await moveSessionDirectory(join(sourceDir, sessionId), join(targetDir, sessionId), sessionId, logService);
	}
	await stampRelocated(targetTranscript, sessionId, toCwd);
	logService.info(`[Claude] Migrated session ${sessionId} transcript from ${fromCwd} to ${toCwd}`);
}

async function stampRelocated(transcriptPath: string, sessionId: string, relocatedCwd: string): Promise<void> {
	if (await lastRelocatedCwd(transcriptPath) === normalizePathForComparison(relocatedCwd)) {
		return;
	}
	const handle = await fs.open(transcriptPath, 'r+');
	try {
		const { size } = await handle.stat();
		let prefix = '';
		if (size > 0) {
			const lastByte = Buffer.alloc(1);
			await handle.read(lastByte, 0, 1, size - 1);
			if (lastByte[0] !== 0x0a) {
				prefix = '\n';
			}
		}
		const entry = JSON.stringify({ type: RELOCATED_TRANSCRIPT_ENTRY_TYPE, sessionId, relocatedCwd });
		await handle.write(`${prefix}${entry}\n`, size, 'utf8');
	} finally {
		await handle.close();
	}
}

async function lastRelocatedCwd(transcriptPath: string): Promise<string | undefined> {
	const handle = await fs.open(transcriptPath, 'r');
	try {
		const { size } = await handle.stat();
		const start = Math.max(0, size - TRANSCRIPT_TAIL_SCAN_BYTES);
		const buffer = Buffer.alloc(size - start);
		await handle.read(buffer, 0, buffer.length, start);
		const lines = buffer.toString('utf8').split('\n');
		for (let index = lines.length - 1; index >= 0; index--) {
			const line = lines[index].trim();
			if (!line.startsWith('{')) {
				continue;
			}
			try {
				const parsed = JSON.parse(line) as { type?: unknown; sessionId?: unknown; relocatedCwd?: unknown };
				if (parsed.type === RELOCATED_TRANSCRIPT_ENTRY_TYPE && parsed.sessionId && typeof parsed.relocatedCwd === 'string' && parsed.relocatedCwd !== '') {
					return normalizePathForComparison(parsed.relocatedCwd);
				}
			} catch {
				// Partial first line (from tail slicing) or malformed line: keep scanning.
			}
		}
		return undefined;
	} finally {
		await handle.close();
	}
}

async function moveSessionDirectory(sourceDir: string, targetDir: string, sessionId: string, logService: ILogService): Promise<void> {
	if (!await directoryExists(sourceDir)) {
		return;
	}
	if (await pathExists(targetDir)) {
		logService.warn(`[Claude] Not moving session ${sessionId} data directory: ${targetDir} already exists`);
		return;
	}
	try {
		await fs.rename(sourceDir, targetDir);
	} catch (error) {
		if (isCrossDeviceError(error)) {
			await fs.cp(sourceDir, targetDir, { recursive: true });
			await fs.rm(sourceDir, { recursive: true, force: true });
			return;
		}
		throw error;
	}
}

async function moveFile(source: string, target: string): Promise<void> {
	try {
		await fs.rename(source, target);
	} catch (error) {
		if (isCrossDeviceError(error)) {
			await fs.copyFile(source, target);
			await fs.unlink(source);
			return;
		}
		throw error;
	}
}

function isCrossDeviceError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'EXDEV';
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		return (await fs.stat(filePath)).isFile();
	} catch {
		return false;
	}
}

async function directoryExists(dirPath: string): Promise<boolean> {
	try {
		return (await fs.stat(dirPath)).isDirectory();
	} catch {
		return false;
	}
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await fs.stat(path);
		return true;
	} catch {
		return false;
	}
}

function samePath(first: string, second: string): boolean {
	return normalizePathForComparison(first) === normalizePathForComparison(second);
}

function normalizePathForComparison(path: string): string {
	const normalized = path.replaceAll('\\', '/');
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
