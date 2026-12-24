/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { toErrorMessage } from '../../../../../base/common/errorMessage.js';
import { MarkdownString } from '../../../../../base/common/htmlContent.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { revive } from '../../../../../base/common/marshalling.js';
import { Schemas } from '../../../../../base/common/network.js';
import { equals } from '../../../../../base/common/objects.js';
import { basename, isEqual, joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { FileOperationResult, IFileService, IFileStat, toFileOperationResult } from '../../../../../platform/files/common/files.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { IUserDataProfilesService } from '../../../../../platform/userDataProfile/common/userDataProfile.js';
import { IAnyWorkspaceIdentifier, isEmptyWorkspaceIdentifier, IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { Dto } from '../../../../services/extensions/common/proxyIdentifier.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { IAgentsModeService } from '../../../../services/agentsMode/common/agentsMode.js';
import { IWorkspaceEditingService } from '../../../../services/workspaces/common/workspaceEditing.js';
import { getStatsForSession } from '../chat.js';
import { IChatSessionStats, IChatSessionTiming, ResponseModelState } from '../chatService/chatService.js';
import { ChatAgentLocation, ChatConfiguration, ChatPermissionLevel } from '../constants.js';
import { ChatEditingSessionState, ModifiedFileEntryState } from '../editing/chatEditingService.js';
import { ChatModel, ISerializableChatData, ISerializableChatDataIn, ISerializableChatModelInputState, ISerializableChatsData, ISerializedChatDataReference, normalizeSerializableChatData } from './chatModel.js';
import { ChatSessionOperationLog } from './chatSessionOperationLog.js';
import { getChatSessionStorageResource, LocalChatSessionUri } from './chatUri.js';
import { stringifyEntryWithFallback } from './objectMutationLog.js';

const maxPersistedSessions = 400;

const ChatIndexStorageKey = 'chat.ChatSessionStore.index';
const ChatGlobalIndexStorageKey = 'chat.ChatSessionStore.globalIndex';
const ChatTransferIndexStorageKey = 'ChatSessionStore.transferIndex';

const RELOCATED_SESSION_SCAN_TTL_MS = 30 * 1000;
const RELOCATED_SESSION_INITIAL_CHUNK_BYTES = 256 * 1024;
const RELOCATED_SESSION_INITIAL_MAX_BYTES = 64 * 1024 * 1024;
const NO_WORKSPACE_STORAGE_ID = 'no-workspace';
const SESSION_FILE_EXTENSION_PATTERN = /^(.+)\.(jsonl|json)$/;

interface IRelocatedChatSession {
	readonly sessionId: string;
	readonly sourceRoot: URI;
	readonly metadata: IChatSessionEntryMetadata;
}

export class ChatSessionStore extends Disposable {
	private storageRoot: URI;
	/** Root used when history is stored per workspace instead of globally. */
	private legacyWorkspaceStorageRoot: URI;
	private readonly globalStorageRoot: URI;
	private readonly previousEmptyWindowStorageRoot: URI | undefined;
	private readonly transferredSessionStorageRoot: URI;

	private readonly storeQueue = new Sequencer();

	private storeTask: Promise<void> | undefined;
	private shuttingDown = false;

	private relocatedSessionCache: { readonly contextKey: string; readonly scannedAt: number; readonly sessions: Map<string, IRelocatedChatSession> } | undefined;
	private readonly relocatedWorkingDirectoryCache = new Map<string, { readonly contextKey: string; readonly resolvedAt: number; readonly resolved: string | undefined }>();

	constructor(
		@IFileService private readonly fileService: IFileService,
		@IEnvironmentService private readonly environmentService: IEnvironmentService,
		@ILogService private readonly logService: ILogService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@ITelemetryService private readonly telemetryService: ITelemetryService,
		@IStorageService private readonly storageService: IStorageService,
		@ILifecycleService private readonly lifecycleService: ILifecycleService,
		@IUserDataProfilesService private readonly userDataProfilesService: IUserDataProfilesService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkspaceEditingService private readonly workspaceEditingService: IWorkspaceEditingService,
		@IDialogService private readonly dialogService: IDialogService,
		@IOpenerService private readonly openerService: IOpenerService,
		@IAgentsModeService private readonly agentsModeService: IAgentsModeService,
	) {
		super();

		const isEmptyWindow = this.isEmptyWindow();
		const workspaceId = this.workspaceContextService.getWorkspace().id;
		this.legacyWorkspaceStorageRoot = isEmptyWindow ?
			joinPath(this.userDataProfilesService.defaultProfile.globalStorageHome, 'emptyWindowChatSessions') :
			joinPath(this.environmentService.workspaceStorageHome, workspaceId, 'chatSessions');
		this.globalStorageRoot = joinPath(this.userDataProfilesService.defaultProfile.globalStorageHome, 'globalChatSessions');
		this.storageRoot = this.isGlobalHistoryStorage() ? this.globalStorageRoot : this.legacyWorkspaceStorageRoot;

		this.previousEmptyWindowStorageRoot = isEmptyWindow ?
			joinPath(this.environmentService.workspaceStorageHome, 'no-workspace', 'chatSessions') :
			undefined;

		this.transferredSessionStorageRoot = joinPath(this.userDataProfilesService.defaultProfile.globalStorageHome, 'transferredChatSessions');

		// Empty windows and global history share the index in application storage. When another window
		// overwrites it, write this window's index again on the next flush.
		this._register(this.storageService.onDidChangeValue(StorageScope.APPLICATION, ChatIndexStorageKey, this._store)(e => {
			if (e.external) {
				this.indexDirty = true;
			}
		}));
		this._register(this.storageService.onDidChangeValue(StorageScope.APPLICATION, ChatGlobalIndexStorageKey, this._store)(e => {
			if (e.external && this.isGlobalHistoryStorage()) {
				this.indexDirty = true;
				this.externalGlobalIndexChanged = true;
			}
		}));

		// Switching the history scope changes where session files and the index live.
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(ChatConfiguration.SessionsHistoryScope)) {
				void this.storeQueue.queue(() => this.handleHistoryScopeChange());
			}
		}));
		if (this.isGlobalHistoryStorage()) {
			void this.storeQueue.queue(() => this.migrateHistoryToGlobalStorage());
		}

		// Listen to workspace transitions to migrate chat sessions
		this._register(this.workspaceEditingService.onDidEnterWorkspace(event => {
			const transitionPromise = this.storeQueue.queue(() => this.handleWorkspaceTransition(event.oldWorkspace, event.newWorkspace));
			event.join(transitionPromise);
		}));

		this._register(this.lifecycleService.onWillShutdown(e => {
			this.shuttingDown = true;
			if (!this.storeTask) {
				return;
			}

			e.join(this.storeTask, {
				id: 'join.chatSessionStore',
				label: localize('join.chatSessionStore', "Saving chat history")
			});
		}));
	}

	private async handleWorkspaceTransition(oldWorkspace: IAnyWorkspaceIdentifier, newWorkspace: IAnyWorkspaceIdentifier): Promise<void> {
		const wasEmptyWindow = isEmptyWorkspaceIdentifier(oldWorkspace);
		const isNewWorkspaceEmpty = isEmptyWorkspaceIdentifier(newWorkspace);
		const oldWorkspaceId = oldWorkspace.id;
		const newWorkspaceId = newWorkspace.id;

		this.logService.info(`ChatSessionStore: Workspace transition from ${oldWorkspaceId} to ${newWorkspaceId}`);

		// The index is stored per workspace, so write it to the new workspace's storage on the next flush
		this.indexDirty = true;

		// Determine the old storage location based on the old workspace
		const oldStorageRoot = wasEmptyWindow ?
			joinPath(this.userDataProfilesService.defaultProfile.globalStorageHome, 'emptyWindowChatSessions') :
			joinPath(this.environmentService.workspaceStorageHome, oldWorkspaceId, 'chatSessions');

		// Determine the new storage location based on the new workspace
		const newStorageRoot = isNewWorkspaceEmpty ?
			joinPath(this.userDataProfilesService.defaultProfile.globalStorageHome, 'emptyWindowChatSessions') :
			joinPath(this.environmentService.workspaceStorageHome, newWorkspaceId, 'chatSessions');
		this.legacyWorkspaceStorageRoot = newStorageRoot;

		if (this.isGlobalHistoryStorage()) {
			// Global history storage does not depend on the current workspace, but
			// bring any sessions saved in the entered workspace into it.
			this.storageRoot = this.globalStorageRoot;
			this.relocatedSessionCache = undefined;
			await this.migrateHistoryToGlobalStorage([newStorageRoot]);
			return;
		}

		// If the storage roots are identical, there is nothing to migrate
		if (isEqual(oldStorageRoot, newStorageRoot)) {
			this.storageRoot = newStorageRoot;
			return;
		}

		// Update storage root for the new workspace
		this.storageRoot = newStorageRoot;

		// Migrate session files from old to new location
		await this.migrateSessionsToNewWorkspace(oldStorageRoot, wasEmptyWindow, isNewWorkspaceEmpty);
	}

	private isGlobalHistoryStorage(): boolean {
		return this.configurationService.getValue<string>(ChatConfiguration.SessionsHistoryScope) === 'all';
	}

	private getIndexStorageKey(): string {
		return this.isGlobalHistoryStorage() ? ChatGlobalIndexStorageKey : ChatIndexStorageKey;
	}

	private async handleHistoryScopeChange(): Promise<void> {
		const global = this.isGlobalHistoryStorage();
		const targetRoot = global ? this.globalStorageRoot : this.legacyWorkspaceStorageRoot;
		if (isEqual(targetRoot, this.storageRoot)) {
			return;
		}
		this.logService.info(`ChatSessionStore: History scope changed to ${global ? 'all workspaces' : 'current workspace'}`);
		this.storageRoot = targetRoot;
		this.indexCache = undefined;
		this.indexDirty = true;
		this.externalGlobalIndexChanged = false;
		this.deletedGlobalIndexKeys.clear();
		this.relocatedSessionCache = undefined;
		this.relocatedWorkingDirectoryCache.clear();
		if (global) {
			await this.migrateHistoryToGlobalStorage();
		} else {
			this.flushIndexIfChanged('Error writing index after changing chat history scope');
		}
	}

	/** Moves sessions saved per workspace into global history storage and merges the indexes. */
	private async migrateHistoryToGlobalStorage(extraRoots?: readonly URI[]): Promise<void> {
		try {
			const index = this.internalGetIndex();
			// Merge the index of the workspace this window was in before switching scopes.
			this.mergeLegacyIndex(index, this.storageService.get(ChatIndexStorageKey, this.isEmptyWindow() ? StorageScope.APPLICATION : StorageScope.WORKSPACE, undefined));

			const roots = await this.getLegacyHistoryRoots(extraRoots);
			for (const root of roots) {
				await this.migrateLegacyRootToGlobalStorage(root, index);
			}
			this.relocatedSessionCache = undefined;
			this.relocatedWorkingDirectoryCache.clear();
			this.indexDirty = true;
			this.flushIndexIfChanged('Error writing index after migrating chat history to global storage');
		} catch (e) {
			this.reportError('globalHistoryMigration', 'Error migrating chat history to global storage', e);
		}
	}

	private mergeLegacyIndex(index: IChatSessionIndexData, raw: string | undefined, skipKeys?: ReadonlySet<string>): void {
		if (!raw) {
			return;
		}
		try {
			const legacy = JSON.parse(raw) as unknown;
			if (!isChatSessionIndex(legacy)) {
				return;
			}
			for (const [key, entry] of Object.entries(legacy.entries)) {
				if (skipKeys?.has(key)) {
					continue;
				}
				const existing = index.entries[key];
				if (!existing || entry.lastMessageDate > existing.lastMessageDate) {
					this.setIndexEntry(index, key, entry);
				}
			}
		} catch (e) {
			this.logService.warn('ChatSessionStore: Ignoring invalid legacy chat session index during global history migration', toErrorMessage(e));
		}
	}

	private async getLegacyHistoryRoots(extraRoots?: readonly URI[]): Promise<URI[]> {
		const roots = new Map<string, URI>();
		const add = (root: URI) => {
			if (!isEqual(root, this.globalStorageRoot)) {
				roots.set(root.toString(), root);
			}
		};
		add(this.legacyWorkspaceStorageRoot);
		add(joinPath(this.userDataProfilesService.defaultProfile.globalStorageHome, 'emptyWindowChatSessions'));
		if (this.previousEmptyWindowStorageRoot) {
			add(this.previousEmptyWindowStorageRoot);
		}
		for (const root of extraRoots ?? []) {
			add(root);
		}
		if (extraRoots) {
			return [...roots.values()];
		}

		const workspaceStorageHome = this.environmentService.workspaceStorageHome;
		try {
			const storageRoot = await this.fileService.resolve(workspaceStorageHome);
			for (const child of storageRoot.children ?? []) {
				if (child.isDirectory) {
					add(joinPath(child.resource, 'chatSessions'));
				}
			}
		} catch (e) {
			if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
				this.reportError('globalHistoryMigration', `Error reading workspace storage folder ${workspaceStorageHome.toString()}`, e);
			}
		}
		return [...roots.values()];
	}

	private async migrateLegacyRootToGlobalStorage(root: URI, index: IChatSessionIndexData): Promise<void> {
		if (!await this.fileExists(root)) {
			return;
		}
		let directory: IFileStat;
		try {
			directory = await this.fileService.resolve(root);
		} catch (e) {
			if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
				this.reportError('globalHistoryMigration', `Error reading chat sessions folder ${root.toString()}`, e);
			}
			return;
		}
		const metadataSources = new Map<string, { resource: URI; isLog: boolean }>();
		for (const file of directory.children ?? []) {
			if (file.isDirectory) {
				continue;
			}
			const match = SESSION_FILE_EXTENSION_PATTERN.exec(file.name);
			if (!match) {
				continue;
			}
			const [, sessionId, extension] = match;
			const isLog = extension === 'jsonl';
			const existing = metadataSources.get(sessionId);
			if (!existing || isLog) {
				metadataSources.set(sessionId, { resource: file.resource, isLog });
			}
			const target = joinPath(this.globalStorageRoot, file.name);
			try {
				await this.fileService.copy(file.resource, target, false);
			} catch (e) {
				if (toFileOperationResult(e) !== FileOperationResult.FILE_MOVE_CONFLICT) {
					this.reportError('globalHistoryMigration', `Error copying chat session file ${file.name} to global history storage`, e);
				}
			}
		}
		for (const [sessionId, source] of metadataSources) {
			if (index.entries[sessionId]) {
				continue;
			}
			const metadata = await this.readRelocatedSessionMetadata(source.resource, source.isLog);
			if (metadata) {
				this.setIndexEntry(index, sessionId, { ...metadata, sessionId });
			}
		}
		this.logService.info(`ChatSessionStore: Migrated chat sessions from ${root.toString()} to global history storage`);
	}

	private async migrateSessionsToNewWorkspace(oldStorageRoot: URI, wasEmptyWindow: boolean, isNewWorkspaceEmpty: boolean): Promise<void> {
		try {
			// Check if old storage location exists
			const oldStorageExists = await this.fileService.exists(oldStorageRoot);
			if (!oldStorageExists) {
				this.logService.info(`ChatSessionStore: Old storage location does not exist, skipping migration`);
				return;
			}

			// Read all session files from old location
			const oldDirectory = await this.fileService.resolve(oldStorageRoot);
			if (!oldDirectory.children) {
				this.logService.info(`ChatSessionStore: No children in old storage location, skipping migration`);
				return;
			}

			this.logService.info(`ChatSessionStore: Found ${oldDirectory.children.length} files in old storage location`);

			// Copy each file to the new location
			let migratedCount = 0;
			for (const child of oldDirectory.children) {
				if (!child.isDirectory && (child.name.endsWith('.json') || child.name.endsWith('.jsonl'))) {
					const oldFilePath = child.resource;
					const newFilePath = joinPath(this.storageRoot, child.name);

					try {
						await this.fileService.copy(oldFilePath, newFilePath, false);
						migratedCount++;
					} catch (e) {
						if (toFileOperationResult(e) === FileOperationResult.FILE_MOVE_CONFLICT) {
							// File already exists at target - skip as a no-op
							this.logService.trace(`ChatSessionStore: Session file ${child.name} already exists at target, skipping`);
						} else {
							this.reportError('sessionMigration', `Error migrating chat session file ${child.name}`, e);
						}
					}
				}
			}

			this.logService.info(`ChatSessionStore: Copied ${migratedCount} chat session files from ${wasEmptyWindow ? 'empty window' : oldStorageRoot.toString()} to ${isNewWorkspaceEmpty ? 'empty window' : this.storageRoot.toString()} (originals preserved at old location)`);

			// Clear the index cache and flush it to the new storage scope
			this.indexCache = undefined;
			try {
				await this.flushIndex();
			} catch (e) {
				this.reportError('migrateWorkspace', 'Error flushing chat session index after workspace migration', e);
			}

		} catch (e) {
			this.reportError('migrateWorkspace', 'Error migrating chat sessions to new workspace', e);
		}
	}

	async storeSessions(sessions: ChatModel[]): Promise<void> {
		if (this.shuttingDown) {
			// Don't start this task if we missed the chance to block shutdown
			return;
		}

		try {
			this.storeTask = this.storeQueue.queue(async () => {
				try {
					await Promise.all(sessions.map(session => this.writeSession(session)));
					await this.trimEntries();
					await this.flushIndex();
				} catch (e) {
					this.reportError('storeSessions', 'Error storing chat sessions', e);
				}
			});
			await this.storeTask;
		} finally {
			this.storeTask = undefined;
		}
	}

	async storeSessionsMetadataOnly(sessions: ChatModel[]): Promise<void> {
		if (this.shuttingDown) {
			// Don't start this task if we missed the chance to block shutdown
			return;
		}

		try {
			this.storeTask = this.storeQueue.queue(async () => {
				try {
					await Promise.all(sessions.map(session => this.writeSessionMetadataOnly(session)));
					await this.flushIndex();
				} catch (e) {
					this.reportError('storeSessions', 'Error storing chat sessions', e);
				}
			});
			await this.storeTask;
		} finally {
			this.storeTask = undefined;
		}
	}

	async storeTransferSession(transferData: IChatTransfer, session: ChatModel): Promise<void> {
		const index = this.getTransferredSessionIndex();
		const workspaceKey = transferData.toWorkspace.toString();

		// Clean up any preexisting transferred session for this workspace
		const existingTransfer = index[workspaceKey];
		if (existingTransfer) {
			try {
				const existingSessionResource = URI.revive(existingTransfer.sessionResource);
				if (existingSessionResource && LocalChatSessionUri.parseLocalSessionId(existingSessionResource)) {
					const existingStorageLocation = this.getTransferredSessionStorageLocation(existingSessionResource);
					await this.fileService.del(existingStorageLocation);
				}
			} catch (e) {
				if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
					this.reportError('storeTransferSession', 'Error deleting old transferred session file', e);
				}
			}
		}

		try {
			const content = stringifyEntryWithFallback(session);
			const storageLocation = this.getTransferredSessionStorageLocation(session.sessionResource);
			await this.fileService.writeFile(storageLocation, VSBuffer.fromString(content));
		} catch (e) {
			this.reportError('sessionWrite', 'Error writing chat session', e);
			return;
		}

		index[workspaceKey] = transferData;
		try {
			this.storageService.store(ChatTransferIndexStorageKey, index, StorageScope.PROFILE, StorageTarget.MACHINE);
		} catch (e) {
			this.reportError('storeTransferSession', 'Error storing chat transfer session', e);
		}
	}

	private getTransferredSessionIndex(): IChatTransferIndex {
		try {
			const data: IChatTransferIndex = this.storageService.getObject(ChatTransferIndexStorageKey, StorageScope.PROFILE, {});
			return data;
		} catch (e) {
			this.reportError('getTransferredSessionIndex', 'Error reading chat transfer index', e);
			return {};
		}
	}

	private static readonly TRANSFER_EXPIRATION_MS = 60 * 1000 * 5;

	getTransferredSessionData(): URI | undefined {
		try {
			const index = this.getTransferredSessionIndex();
			const workspaceFolders = this.workspaceContextService.getWorkspace().folders;
			if (workspaceFolders.length !== 1) {
				// Can only transfer sessions to single-folder workspaces
				return undefined;
			}

			const workspaceKey = workspaceFolders[0].uri.toString();
			const transferredSessionForWorkspace: IChatTransferDto = index[workspaceKey];
			if (!transferredSessionForWorkspace) {
				return undefined;
			}

			// Check if the transfer has expired
			const revivedTransferData = revive(transferredSessionForWorkspace);
			if (Date.now() - transferredSessionForWorkspace.timestampInMilliseconds > ChatSessionStore.TRANSFER_EXPIRATION_MS) {
				this.logService.info('ChatSessionStore: Transferred session has expired');
				this.cleanupTransferredSession(revivedTransferData.sessionResource);
				return undefined;
			}
			return !!LocalChatSessionUri.parseLocalSessionId(revivedTransferData.sessionResource) && revivedTransferData.sessionResource;
		} catch (e) {
			this.reportError('getTransferredSession', 'Error getting transferred chat session URI', e);
			return undefined;
		}
	}

	async readTransferredSession(sessionResource: URI): Promise<ISerializedChatDataReference | undefined> {
		try {
			const storageLocation = this.getTransferredSessionStorageLocation(sessionResource);
			const sessionId = LocalChatSessionUri.parseLocalSessionId(sessionResource);
			if (!sessionId) {
				return undefined;
			}

			const sessionData = await this.readSessionFromLocation(storageLocation, undefined, sessionId);

			// Clean up the transferred session after reading
			await this.cleanupTransferredSession(sessionResource);

			return sessionData;
		} catch (e) {
			this.reportError('getTransferredSession', 'Error getting transferred chat session', e);
			return undefined;
		}
	}

	private async cleanupTransferredSession(sessionResource: URI): Promise<void> {
		try {
			// Remove from index
			const index = this.getTransferredSessionIndex();
			const workspaceFolders = this.workspaceContextService.getWorkspace().folders;
			if (workspaceFolders.length === 1) {
				const workspaceKey = workspaceFolders[0].uri.toString();
				delete index[workspaceKey];
				this.storageService.store(ChatTransferIndexStorageKey, index, StorageScope.PROFILE, StorageTarget.MACHINE);
			}

			// Delete the transferred session file
			const storageLocation = this.getTransferredSessionStorageLocation(sessionResource);
			await this.fileService.del(storageLocation);
		} catch (e) {
			if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
				this.reportError('cleanupTransferredSession', 'Error cleaning up transferred session', e);
			}
		}
	}

	private _didReportIssue = false;

	private async writeSession(session: ChatModel | ISerializableChatData): Promise<void> {
		try {
			const index = this.internalGetIndex();
			const storageLocation = this.getStorageLocation(session.sessionId);
			if (storageLocation.log) {
				if (session instanceof ChatModel) {
					if (!session.dataSerializer) {
						session.dataSerializer = new ChatSessionOperationLog();
					}

					let op: 'append' | 'replace';
					let data: VSBuffer;
					try {
						({ op, data } = session.dataSerializer.write(session));
					} catch (e) {
						// This is a big of an ugly prompt, but there is _something_ going on with
						// missing sessions. Unfortunately it's hard to root cause because users would
						// not notice an error until they reload the window, at which point any error
						// is gone. Throw a very verbose dialog here so we can get some quality
						// bug reports, if the issue is indeed in the serialized.
						// todo@connor4312: remove after a little bit
						if (!this._didReportIssue) {
							this._didReportIssue = true;
							this.dialogService.prompt({
								custom: true, // so text is copyable
								title: localize('chatSessionStore.serializationError', 'Error saving chat session'),
								message: localize('chatSessionStore.writeError', 'Error serializing chat session for storage. The session will be lost if the window is closed. Please report this issue to the VS Code team:\n\n{0}', e.stack || toErrorMessage(e)),
								buttons: [
									{ label: localize('reportIssue', 'Report Issue'), run: () => this.openerService.open('https://github.com/microsoft/vscode/issues/new?template=bug_report.md') }
								]
							});
						}

						throw e;
					}

					if (data.byteLength > 0) {
						await this.fileService.writeFile(storageLocation.log, data, { append: op === 'append' });
					}
					session.dataSerializer.confirmWrite();
				} else {
					const content = new ChatSessionOperationLog().createInitialFromSerialized(session);
					await this.fileService.writeFile(storageLocation.log, content);
				}
			} else {
				await this.fileService.writeFile(storageLocation.flat, VSBuffer.fromString(stringifyEntryWithFallback(session)));
			}

			// Write succeeded, update index
			this.setIndexEntry(index, session.sessionId, getSessionMetadata(session, index.entries[session.sessionId]?.stats));
		} catch (e) {
			this.reportError('sessionWrite', 'Error writing chat session', e);
		}
	}

	private async writeSessionMetadataOnly(session: ChatModel): Promise<void> {
		// Only to be used for external sessions
		if (LocalChatSessionUri.parseLocalSessionId(session.sessionResource)) {
			return;
		}

		try {
			const index = this.internalGetIndex();

			// TODO get this class on sessionResource
			const externalSessionId = session.sessionResource.toString();
			this.setIndexEntry(index, externalSessionId, getSessionMetadata(session, index.entries[externalSessionId]?.stats));
		} catch (e) {
			this.reportError('sessionMetadataWrite', 'Error writing chat session metadata', e);
		}
	}

	private setIndexEntry(index: IChatSessionIndexData, key: string, metadata: IChatSessionEntryMetadata): void {
		if (!equals(index.entries[key], metadata)) {
			index.entries[key] = metadata;
			this.indexDirty = true;
			this.deletedGlobalIndexKeys.delete(key);
		}
	}

	private deleteIndexEntry(index: IChatSessionIndexData, key: string): void {
		if (index.entries[key]) {
			delete index.entries[key];
			this.indexDirty = true;
			this.deletedGlobalIndexKeys.add(key);
		}
	}

	private async flushIndex(): Promise<void> {
		this.flushIndexIfChanged('Error writing index');
	}

	/**
	 * Writes the index to storage unless it is unchanged since it was last
	 * written. Storing serializes the whole index, which is expensive when
	 * it has many entries.
	 */
	private flushIndexIfChanged(errorMessage: string): void {
		const index = this.internalGetIndex();
		if (!this.indexDirty) {
			return;
		}

		if (this.isGlobalHistoryStorage() && this.externalGlobalIndexChanged) {
			// Another window shares the global index. Merge its entries so writing ours does not drop them.
			this.mergeLegacyIndex(index, this.storageService.get(ChatGlobalIndexStorageKey, StorageScope.APPLICATION, undefined), this.deletedGlobalIndexKeys);
		}
		try {
			this.storageService.store(this.getIndexStorageKey(), index, this.getIndexStorageScope(), StorageTarget.MACHINE);
			this.indexDirty = false;
			this.externalGlobalIndexChanged = false;
		} catch (e) {
			// Only if JSON.stringify fails, AFAIK
			this.reportError('indexWrite', errorMessage, e);
		}
	}

	private getIndexStorageScope(): StorageScope {
		return this.isEmptyWindow() || this.isGlobalHistoryStorage() ? StorageScope.APPLICATION : StorageScope.WORKSPACE;
	}

	/** A window without folders and without a workspace file. */
	private isEmptyWindow(): boolean {
		const workspace = this.workspaceContextService.getWorkspace();
		return workspace.folders.length === 0 && !workspace.configuration;
	}

	private async trimEntries(): Promise<void> {
		const index = this.internalGetIndex();
		const entries = Object.entries(index.entries)
			.filter(([_id, entry]) => !entry.isExternal)
			.sort((a, b) => b[1].lastMessageDate - a[1].lastMessageDate)
			.map(([id]) => id);

		if (entries.length > maxPersistedSessions) {
			const entriesToDelete = entries.slice(maxPersistedSessions);
			for (const entry of entriesToDelete) {
				this.deleteIndexEntry(index, entry);
			}

			this.logService.trace(`ChatSessionStore: Trimmed ${entriesToDelete.length} old chat sessions from index`);
		}
	}

	private async internalDeleteSession(sessionId: string): Promise<void> {
		const index = this.internalGetIndex();
		if (!index.entries[sessionId]) {
			return;
		}

		let storageLocation: ReturnType<ChatSessionStore['getStorageLocation']>;
		try {
			storageLocation = this.getStorageLocation(sessionId);
		} catch (e) {
			this.reportError('invalidSessionId', `Removing invalid chat session from index: ${sessionId}`, e);
			this.deleteIndexEntry(index, sessionId);
			return;
		}
		for (const uri of [storageLocation.flat, storageLocation.log]) {
			try {
				if (uri) {
					await this.fileService.del(uri);
				}
			} catch (e) {
				if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
					this.reportError('sessionDelete', 'Error deleting chat session', e);
				}
			}

			this.deleteIndexEntry(index, sessionId);
		}
	}

	hasSessions(): boolean {
		return Object.keys(this.internalGetIndex().entries).length > 0;
	}

	isSessionEmpty(sessionId: string): boolean {
		const index = this.internalGetIndex();
		return index.entries[sessionId]?.isEmpty ?? true;
	}

	async deleteSession(sessionId: string): Promise<void> {
		await this.storeQueue.queue(async () => {
			await this.internalDeleteSession(sessionId);
			await this.flushIndex();
		});
	}

	async clearAllSessions(): Promise<void> {
		await this.storeQueue.queue(async () => {
			const index = this.internalGetIndex();
			const entries = Object.keys(index.entries);
			this.logService.info(`ChatSessionStore: Clearing ${entries.length} chat sessions`);
			await Promise.all(entries.map(entry => this.internalDeleteSession(entry)));
			await this.flushIndex();
		});
	}

	public async setSessionTitle(sessionId: string, title: string): Promise<void> {
		await this.storeQueue.queue(async () => {
			const index = this.internalGetIndex();
			const entry = index.entries[sessionId];
			if (entry && entry.title !== title) {
				entry.title = title;
				this.indexDirty = true;
			}
		});
	}

	private reportError(reasonForTelemetry: string, message: string, error?: Error): void {
		const fileOperationReason = error && toFileOperationResult(error);

		if (fileOperationReason === FileOperationResult.FILE_NOT_FOUND) {
			// Expected case (e.g. reading a non-existent session); keep noise low
			this.logService.trace(`ChatSessionStore: ` + message, toErrorMessage(error));
		} else {
			// Unexpected or serious error; surface at error level
			this.logService.error(`ChatSessionStore: ` + message, toErrorMessage(error));
		}
		type ChatSessionStoreErrorData = {
			reason: string;
			fileOperationReason: number;
			// error: Error;
		};
		type ChatSessionStoreErrorClassification = {
			owner: 'roblourens';
			comment: 'Detect issues related to managing chat sessions';
			reason: { classification: 'SystemMetaData'; purpose: 'PerformanceAndHealth'; comment: 'Info about the error that occurred' };
			fileOperationReason: { classification: 'SystemMetaData'; purpose: 'PerformanceAndHealth'; comment: 'An error code from the file service' };
			// error: { classification: 'SystemMetaData'; purpose: 'PerformanceAndHealth'; comment: 'Info about the error that occurred' };
		};
		this.telemetryService.publicLog2<ChatSessionStoreErrorData, ChatSessionStoreErrorClassification>('chatSessionStoreError', {
			reason: reasonForTelemetry,
			fileOperationReason: fileOperationReason ?? -1
		});
	}

	private indexCache: IChatSessionIndexData | undefined;

	/**
	 * Whether {@link indexCache} may differ from what was last written to storage.
	 */
	private indexDirty = false;

	/** Whether another window wrote the global index since this window last wrote it. */
	private externalGlobalIndexChanged = false;

	/** Global index entries deleted here, which merging another window's index must not bring back. */
	private readonly deletedGlobalIndexKeys = new Set<string>();

	private internalGetIndex(): IChatSessionIndexData {
		if (this.indexCache) {
			return this.indexCache;
		}

		// Write the freshly loaded index on the next flush, which persists any normalization below
		this.indexDirty = true;

		const data = this.storageService.get(this.getIndexStorageKey(), this.getIndexStorageScope(), undefined);
		if (!data) {
			this.indexCache = { version: 1, entries: {} };
			return this.indexCache;
		}

		try {
			const index = JSON.parse(data) as unknown;
			if (isChatSessionIndex(index)) {
				// Success
				this.indexCache = index;
			} else {
				this.reportError('invalidIndexFormat', `Invalid index format: ${data}`);
				this.indexCache = { version: 1, entries: {} };
			}

		} catch (e) {
			// Only if JSON.parse fails
			this.reportError('invalidIndexJSON', `Index corrupt: ${data}`, e);
			this.indexCache = { version: 1, entries: {} };
		}

		// Convert from pre-1.109 format which lacks timing
		for (const entry of Object.values(this.indexCache.entries)) {
			entry.timing ??= {
				created: entry.lastMessageDate,
				lastRequestStarted: undefined,
				lastRequestEnded: entry.lastMessageDate,
			};

			// TODO@connor4312: the check for Pending/NeedsInput guards old sessions from Insiders pre PR #288161 and it can be safely removed after a transition period, to only backfill the "complete" state when missing.
			entry.lastResponseState ??= entry.lastResponseState === ResponseModelState.Pending || entry.lastResponseState === ResponseModelState.NeedsInput ? ResponseModelState.Complete : entry.lastResponseState || ResponseModelState.Complete;
		}

		return this.indexCache;
	}

	async getIndex(): Promise<IChatSessionIndex> {
		return this.storeQueue.queue(async () => {
			return this.internalGetIndex().entries;
		});
	}

	getMetadataForSessionSync(sessionResource: URI): IChatSessionEntryMetadata | undefined {
		const index = this.internalGetIndex();
		return index.entries[this.getIndexKey(sessionResource)];
	}

	private getIndexKey(sessionResource: URI): string {
		const sessionId = LocalChatSessionUri.parseLocalSessionId(sessionResource);
		return sessionId ?? sessionResource.toString();
	}

	logIndex(): void {
		const data = this.storageService.get(this.getIndexStorageKey(), this.getIndexStorageScope(), undefined);
		this.logService.info('ChatSessionStore index: ', data);
	}

	async migrateDataIfNeeded(getInitialData: () => ISerializableChatsData | undefined): Promise<void> {
		await this.storeQueue.queue(async () => {
			const data = this.storageService.get(this.getIndexStorageKey(), this.getIndexStorageScope(), undefined);
			const needsMigrationFromStorageService = !data;
			if (needsMigrationFromStorageService) {
				const initialData = getInitialData();
				if (initialData) {
					await this.migrate(initialData);
				}
			}
		});
	}

	private async migrate(initialData: ISerializableChatsData): Promise<void> {
		const numSessions = Object.keys(initialData).length;
		this.logService.info(`ChatSessionStore: Migrating ${numSessions} chat sessions from storage service to file system`);

		await Promise.all(Object.values(initialData).map(async session => {
			await this.writeSession(session);
		}));

		await this.flushIndex();
	}

	public async readSession(sessionId: string): Promise<ISerializedChatDataReference | undefined> {
		return await this.storeQueue.queue(async () => {
			let storageLocation: ReturnType<ChatSessionStore['getStorageLocation']>;
			try {
				storageLocation = this.getStorageLocation(sessionId);
			} catch (e) {
				this.reportError('invalidSessionId', `Ignoring invalid chat session from index: ${sessionId}`, e);
				const index = this.internalGetIndex();
				if (index.entries[sessionId]) {
					this.deleteIndexEntry(index, sessionId);
					await this.flushIndex();
				}
				return undefined;
			}
			const current = await this.readSessionFromLocation(storageLocation.flat, storageLocation.log, sessionId);
			if (current) {
				return current;
			}
			return this.readRelocatedSession(sessionId, storageLocation);
		});
	}

	/**
	 * Local chat sessions whose project folder no longer exists at the recorded
	 * location, stored by the workspace that used to own them. They are listed
	 * in the current window so they can be continued in one of its folders.
	 */
	async getRelocatedSessionEntries(excludeSessionIds: ReadonlySet<string>): Promise<IChatSessionEntryMetadata[]> {
		const sessions = await this.getRelocatedSessions();
		return Array.from(sessions.values())
			.filter(session => !excludeSessionIds.has(session.sessionId))
			.map(session => session.metadata);
	}

	private async readRelocatedSession(sessionId: string, targetLocation: ReturnType<ChatSessionStore['getStorageLocation']>): Promise<ISerializedChatDataReference | undefined> {
		const relocated = await this.findRelocatedSession(sessionId);
		if (!relocated) {
			return undefined;
		}
		const sourceLog = joinPath(relocated.sourceRoot, `${sessionId}.jsonl`);
		const sourceFlat = joinPath(relocated.sourceRoot, `${sessionId}.json`);
		const hasSourceLog = await this.fileExists(sourceLog);
		const hasSourceFlat = await this.fileExists(sourceFlat);
		if (!hasSourceLog && !hasSourceFlat) {
			this.relocatedSessionCache?.sessions.delete(sessionId);
			return undefined;
		}

		const result = await this.readSessionFromLocation(sourceFlat, hasSourceLog ? sourceLog : undefined, sessionId);
		if (!result) {
			return undefined;
		}

		const copied = await this.adoptRelocatedSessionFiles({ sourceLog, sourceFlat, hasSourceLog, hasSourceFlat }, targetLocation);
		const serializer = copied ? result.serializer : new ChatSessionOperationLog();

		const normalized = result.value as ISerializableChatData;
		try {
			const metadata = getSessionMetadata(normalized, undefined);
			const index = this.internalGetIndex();
			this.setIndexEntry(index, sessionId, { ...metadata, sessionId, workingDirectory: normalized.workingDirectory });
			this.flushIndexIfChanged('Error writing index after adopting relocated chat session');
		} catch (e) {
			this.reportError('relocatedSessionIndex', `Error indexing adopted chat session ${sessionId}`, e);
		}

		this.relocatedSessionCache?.sessions.delete(sessionId);
		this.logService.info(`ChatSessionStore: Adopted chat session ${sessionId} from ${relocated.sourceRoot.toString()}`);
		return { value: result.value, serializer };
	}

	private async adoptRelocatedSessionFiles(
		source: { readonly sourceLog: URI; readonly sourceFlat: URI; readonly hasSourceLog: boolean; readonly hasSourceFlat: boolean },
		target: ReturnType<ChatSessionStore['getStorageLocation']>,
	): Promise<boolean> {
		let copiedReadSource = false;
		if (source.hasSourceLog && target.log) {
			copiedReadSource = await this.copySessionFile(source.sourceLog, target.log);
		}
		if (source.hasSourceFlat) {
			const copiedFlat = await this.copySessionFile(source.sourceFlat, target.flat);
			if (!source.hasSourceLog) {
				copiedReadSource = copiedFlat;
			}
		}
		return copiedReadSource;
	}

	private async copySessionFile(source: URI, target: URI): Promise<boolean> {
		try {
			await this.fileService.copy(source, target, false);
			return true;
		} catch (e) {
			if (toFileOperationResult(e) === FileOperationResult.FILE_MOVE_CONFLICT) {
				return true;
			}
			this.reportError('relocatedSessionCopy', `Error copying chat session file from ${source.toString()} to ${target.toString()}`, e);
			return false;
		}
	}

	private async findRelocatedSession(sessionId: string): Promise<IRelocatedChatSession | undefined> {
		const cached = this.relocatedSessionCache?.sessions.get(sessionId);
		if (cached) {
			return cached;
		}
		const sessions = await this.getRelocatedSessions();
		return sessions.get(sessionId);
	}

	private async getRelocatedSessions(): Promise<Map<string, IRelocatedChatSession>> {
		const contextKey = this.relocatedContextKey();
		const cached = this.relocatedSessionCache;
		if (cached && cached.contextKey === contextKey && Date.now() - cached.scannedAt < RELOCATED_SESSION_SCAN_TTL_MS) {
			return cached.sessions;
		}
		const sessions = await this.scanRelocatedSessions();
		this.relocatedSessionCache = { contextKey, scannedAt: Date.now(), sessions };
		return sessions;
	}

	/** Changes whenever the folders a relocated session could move to change. */
	private relocatedContextKey(): string {
		return `${this.storageRoot.toString()}|${this.getWindowFolders().map(folder => folder.toString()).join(',')}`;
	}

	private async scanRelocatedSessions(): Promise<Map<string, IRelocatedChatSession>> {
		const sessions = new Map<string, IRelocatedChatSession>();
		if (this.getWindowFolders().length === 0) {
			return sessions;
		}

		const workspaceStorageHome = this.environmentService.workspaceStorageHome;
		let storageRoot: IFileStat;
		try {
			storageRoot = await this.fileService.resolve(workspaceStorageHome);
		} catch (e) {
			if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
				this.reportError('relocatedSessionScan', `Error reading workspace storage folder ${workspaceStorageHome.toString()}`, e);
			}
			return sessions;
		}

		const currentWorkspaceId = this.workspaceContextService.getWorkspace().id;
		for (const workspaceFolder of storageRoot.children ?? []) {
			if (!workspaceFolder.isDirectory || workspaceFolder.name === currentWorkspaceId || workspaceFolder.name === NO_WORKSPACE_STORAGE_ID) {
				continue;
			}
			const sessionsRoot = joinPath(workspaceFolder.resource, 'chatSessions');
			if (isEqual(sessionsRoot, this.storageRoot) || !await this.isOrphanedWorkspaceStorage(workspaceFolder.resource)) {
				continue;
			}
			let sessionsDirectory: IFileStat;
			try {
				sessionsDirectory = await this.fileService.resolve(sessionsRoot);
			} catch (e) {
				if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
					this.reportError('relocatedSessionScan', `Error reading chat sessions folder ${sessionsRoot.toString()}`, e);
				}
				continue;
			}
			for (const file of sessionsDirectory.children ?? []) {
				if (file.isDirectory) {
					continue;
				}
				const match = SESSION_FILE_EXTENSION_PATTERN.exec(file.name);
				if (!match) {
					continue;
				}
				const [, sessionId, extension] = match;
				const isLog = extension === 'jsonl';
				const existing = sessions.get(sessionId);
				if (existing && !isLog) {
					// A log file is newer than a flat snapshot of the same session.
					continue;
				}
				const metadata = await this.readRelocatedSessionMetadata(file.resource, isLog);
				if (metadata) {
					sessions.set(sessionId, { sessionId, sourceRoot: sessionsRoot, metadata });
				}
			}
		}
		return sessions;
	}

	private async isOrphanedWorkspaceStorage(workspaceStorageFolder: URI): Promise<boolean> {
		const metaResource = joinPath(workspaceStorageFolder, 'workspace.json');
		let raw: string;
		try {
			raw = (await this.fileService.readFile(metaResource)).value.toString();
		} catch (e) {
			if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
				this.reportError('relocatedSessionScan', `Error reading workspace metadata ${metaResource.toString()}`, e);
			}
			return false;
		}

		let meta: { folder?: unknown; workspace?: unknown };
		try {
			meta = JSON.parse(raw);
		} catch (e) {
			this.logService.warn(`ChatSessionStore: Ignoring invalid workspace metadata ${metaResource.toString()}`, toErrorMessage(e));
			return false;
		}

		const recorded = typeof meta.folder === 'string' ? meta.folder : typeof meta.workspace === 'string' ? meta.workspace : undefined;
		if (!recorded) {
			return false;
		}
		let recordedUri: URI;
		try {
			recordedUri = URI.parse(recorded);
		} catch (e) {
			this.logService.warn(`ChatSessionStore: Ignoring invalid workspace location ${recorded}`, toErrorMessage(e));
			return false;
		}
		return recordedUri.scheme === Schemas.file && !await this.fileExists(recordedUri);
	}

	private async readRelocatedSessionMetadata(resource: URI, isLog: boolean): Promise<IChatSessionEntryMetadata | undefined> {
		let parsed: unknown;
		if (isLog) {
			const firstLine = await this.readFirstLine(resource);
			if (!firstLine) {
				return undefined;
			}
			try {
				const entry = JSON.parse(firstLine) as { kind?: unknown; v?: unknown };
				if (entry.kind !== 0) {
					return undefined;
				}
				parsed = entry.v;
			} catch (e) {
				this.logService.warn(`ChatSessionStore: Ignoring unreadable chat session log ${resource.toString()}`, toErrorMessage(e));
				return undefined;
			}
		} else {
			try {
				parsed = JSON.parse((await this.fileService.readFile(resource)).value.toString());
			} catch (e) {
				if (toFileOperationResult(e) === FileOperationResult.FILE_NOT_FOUND) {
					return undefined;
				}
				this.logService.warn(`ChatSessionStore: Ignoring unreadable chat session file ${resource.toString()}`, toErrorMessage(e));
				return undefined;
			}
		}

		if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { requests?: unknown }).requests)) {
			return undefined;
		}
		const metadata = getSessionMetadata(parsed as ISerializableChatData, undefined);
		return metadata.isEmpty || metadata.initialLocation !== ChatAgentLocation.Chat ? undefined : metadata;
	}

	private async readFirstLine(resource: URI): Promise<string | undefined> {
		const buffers: VSBuffer[] = [];
		let offset = 0;
		while (offset < RELOCATED_SESSION_INITIAL_MAX_BYTES) {
			const length = Math.min(RELOCATED_SESSION_INITIAL_CHUNK_BYTES, RELOCATED_SESSION_INITIAL_MAX_BYTES - offset);
			let chunk: VSBuffer;
			try {
				chunk = (await this.fileService.readFile(resource, { position: offset, length })).value;
			} catch (e) {
				if (toFileOperationResult(e) !== FileOperationResult.FILE_NOT_FOUND) {
					this.reportError('relocatedSessionRead', `Error reading chat session file ${resource.toString()}`, e);
				}
				return undefined;
			}
			if (chunk.byteLength === 0) {
				break;
			}
			const newline = chunk.buffer.indexOf(0x0a);
			if (newline !== -1) {
				return VSBuffer.concat([...buffers, VSBuffer.wrap(chunk.buffer.subarray(0, newline))]).toString();
			}
			buffers.push(chunk);
			offset += chunk.byteLength;
			if (chunk.byteLength < length) {
				break;
			}
		}
		return buffers.length > 0 ? VSBuffer.concat(buffers).toString() : undefined;
	}

	/** The current window folder to use when the recorded working directory is gone. */
	async relocateWorkingDirectory(workingDirectory: string | undefined): Promise<string | undefined> {
		if (!workingDirectory) {
			return workingDirectory;
		}
		const contextKey = this.relocatedContextKey();
		const cached = this.relocatedWorkingDirectoryCache.get(workingDirectory);
		if (cached && cached.contextKey === contextKey && Date.now() - cached.resolvedAt < RELOCATED_SESSION_SCAN_TTL_MS) {
			return cached.resolved;
		}
		const resolved = await this.computeRelocatedWorkingDirectory(workingDirectory);
		this.relocatedWorkingDirectoryCache.set(workingDirectory, { contextKey, resolvedAt: Date.now(), resolved });
		return resolved;
	}

	private async computeRelocatedWorkingDirectory(workingDirectory: string): Promise<string> {
		let recorded: URI;
		try {
			recorded = URI.parse(workingDirectory);
		} catch (e) {
			this.logService.warn(`ChatSessionStore: Ignoring invalid working directory ${workingDirectory}`, toErrorMessage(e));
			return workingDirectory;
		}
		if (recorded.scheme !== Schemas.file || await this.fileExists(recorded)) {
			return workingDirectory;
		}
		const target = await this.resolveRelocationTarget(recorded);
		if (!target) {
			return workingDirectory;
		}
		this.logService.info(`ChatSessionStore: Relocated chat session working directory from ${workingDirectory} to ${target.toString()}`);
		return target.toString();
	}

	private async resolveRelocationTarget(recorded: URI): Promise<URI | undefined> {
		const existing: { readonly uri: URI; readonly name: string }[] = [];
		for (const folder of this.getWindowFolders()) {
			if (folder.scheme === Schemas.file && await this.fileExists(folder)) {
				existing.push({ uri: folder, name: basename(folder).toLowerCase() });
			}
		}
		if (existing.length === 0) {
			return undefined;
		}
		const recordedName = basename(recorded).toLowerCase();
		return existing.find(folder => folder.name === recordedName)?.uri ?? existing[0].uri;
	}

	/**
	 * Folders of the window itself. In Agents mode the workspace context shows
	 * the session's workspace instead, so the window's own folders are the
	 * project location to fall back to when a recorded folder is gone.
	 */
	private getWindowFolders(): readonly URI[] {
		if (this.agentsModeService.isActive && this.agentsModeService.windowFolders.length > 0) {
			return this.agentsModeService.windowFolders;
		}
		return this.workspaceContextService.getWorkspace().folders.map(folder => folder.uri);
	}

	private async fileExists(resource: URI): Promise<boolean> {
		try {
			return await this.fileService.exists(resource);
		} catch (e) {
			this.reportError('relocatedSessionExists', `Error checking whether ${resource.toString()} exists`, e);
			return false;
		}
	}

	private async readSessionFromLocation(flatStorageLocation: URI, logStorageLocation: URI | undefined, sessionId: string): Promise<ISerializedChatDataReference | undefined> {
		let fromLocation = flatStorageLocation;
		let rawData: VSBuffer | undefined;

		if (logStorageLocation) {
			try {
				rawData = (await this.fileService.readFile(logStorageLocation)).value;
				fromLocation = logStorageLocation;
			} catch (e) {
				this.reportError('sessionReadFile', `Error reading log chat session file ${sessionId}`, e);
			}
		}

		if (!rawData) {
			try {
				rawData = (await this.fileService.readFile(flatStorageLocation)).value;
				fromLocation = flatStorageLocation;
			} catch (e) {
				this.reportError('sessionReadFile', `Error reading flat chat session file ${sessionId}`, e);

				if (toFileOperationResult(e) === FileOperationResult.FILE_NOT_FOUND && this.previousEmptyWindowStorageRoot) {
					rawData = await this.readSessionFromPreviousLocation(sessionId);
				}
			}
		}

		if (!rawData) {
			return undefined;
		}

		try {
			let session: ISerializableChatDataIn;
			const log = new ChatSessionOperationLog();
			if (fromLocation === logStorageLocation) {
				session = revive(log.read(rawData));
			} else {
				session = revive(JSON.parse(rawData.toString()));
			}

			// TODO Copied from ChatService.ts, cleanup
			// Revive serialized markdown strings in response data
			for (const request of session.requests) {
				if (Array.isArray(request.response)) {
					request.response = request.response.map((response) => {
						if (typeof response === 'string') {
							return new MarkdownString(response);
						}
						return response;
					});
				} else if (typeof request.response === 'string') {
					request.response = [new MarkdownString(request.response)];
				}
			}

			const normalized = normalizeSerializableChatData(session);
			const workingDirectory = await this.relocateWorkingDirectory(normalized.workingDirectory);
			return {
				value: workingDirectory === normalized.workingDirectory ? normalized : { ...normalized, workingDirectory },
				serializer: log,
			};
		} catch (err) {
			this.reportError('malformedSession', `Malformed session data in ${fromLocation.fsPath}: [${rawData.slice(0, 20).toString()}${rawData.byteLength > 20 ? '...' : ''}]`, err);
			return undefined;
		}
	}

	private async readSessionFromPreviousLocation(sessionId: string): Promise<VSBuffer | undefined> {
		let rawData: VSBuffer | undefined;

		if (this.previousEmptyWindowStorageRoot) {
			const storageLocation2 = getChatSessionStorageResource(this.previousEmptyWindowStorageRoot, sessionId, '.json');
			try {
				rawData = (await this.fileService.readFile(storageLocation2)).value;
				this.logService.info(`ChatSessionStore: Read chat session ${sessionId} from previous location`);
			} catch (e) {
				this.reportError('sessionReadFile', `Error reading chat session file ${sessionId} from previous location`, e);
				return undefined;
			}
		}

		return rawData;
	}

	private getStorageLocation(chatSessionId: string): {
		/** <1.109 flat JSON file */
		flat: URI;
		/** >=1.109 append log */
		log?: URI;
	} {
		return {
			flat: getChatSessionStorageResource(this.storageRoot, chatSessionId, '.json'),
			// todo@connor4312: remove after stabilizing
			log: this.configurationService.getValue('chat.useLogSessionStorage') !== false ? getChatSessionStorageResource(this.storageRoot, chatSessionId, '.jsonl') : undefined,
		};
	}

	private getTransferredSessionStorageLocation(sessionResource: URI): URI {
		const sessionId = LocalChatSessionUri.parseLocalSessionId(sessionResource);
		if (!sessionId) {
			throw new Error(`Invalid local chat session resource: ${sessionResource.toString()}`);
		}
		return getChatSessionStorageResource(this.transferredSessionStorageRoot, sessionId, '.json');
	}

	/**
	 * Synchronously update the in-memory index entries for the given sessions
	 * and flush the index to storage if it changed. This ensures the index is
	 * persisted even when called from a synchronous `onWillSaveState` handler
	 * where async file-write work would complete after the storage service has
	 * already flushed.
	 */
	updateAndFlushIndexSync(localSessions: ChatModel[], externalSessions: ChatModel[]): void {
		const index = this.internalGetIndex();
		for (const session of localSessions) {
			this.setIndexEntry(index, session.sessionId, getSessionMetadataSync(session, index.entries[session.sessionId]?.stats));
		}
		for (const session of externalSessions) {
			const externalSessionId = session.sessionResource.toString();
			this.setIndexEntry(index, externalSessionId, getSessionMetadataSync(session, index.entries[externalSessionId]?.stats));
		}
		this.flushIndexIfChanged('Error writing index synchronously');
	}

	public getChatStorageFolder(): URI {
		return this.storageRoot;
	}
}

export interface IChatSessionEntryMetadata {
	sessionId: string;
	title: string;
	lastMessageDate: number;
	timing: IChatSessionTiming;
	initialLocation?: ChatAgentLocation;
	hasPendingEdits?: boolean;
	stats?: IChatSessionStats;
	lastResponseState: ResponseModelState;

	/**
	 * The working directory URI string associated with this session.
	 * Persisted so it survives window reload in the agents/sessions window.
	 */
	workingDirectory?: string;

	/**
	 * This only exists because the migrated data from the storage service had empty sessions persisted, and it's impossible to know which ones are
	 * currently in use. Now, `clearSession` deletes empty sessions, so old ones shouldn't take up space in the store anymore, but we still need to
	 * filter the old ones out of history.
	 */
	isEmpty?: boolean;

	/**
	 * Whether this session was loaded from an external provider (eg background/cloud sessions).
	 */
	isExternal?: boolean;

	/**
	 * The permission level for tool auto-approval, if not default.
	 */
	permissionLevel?: ChatPermissionLevel;

	/**
	 * Serialized draft input state (text, attachments, mode, selected model, ...) for
	 * external sessions, so that unsent input is preserved when switching away and
	 * back. Local sessions instead persist their full state via storeSessions.
	 */
	inputState?: ISerializableChatModelInputState;
}

function isChatSessionEntryMetadata(obj: unknown): obj is IChatSessionEntryMetadata {
	return (
		!!obj &&
		typeof obj === 'object' &&
		typeof (obj as IChatSessionEntryMetadata).sessionId === 'string' &&
		typeof (obj as IChatSessionEntryMetadata).title === 'string' &&
		typeof (obj as IChatSessionEntryMetadata).lastMessageDate === 'number'
	);
}

export type IChatSessionIndex = Record<string, IChatSessionEntryMetadata>;

interface IChatSessionIndexData {
	version: 1;
	entries: IChatSessionIndex;
}

// TODO if we update the index version:
// Don't throw away index when moving backwards in VS Code version. Try to recover it. But this scenario is hard.
function isChatSessionIndex(data: unknown): data is IChatSessionIndexData {
	if (typeof data !== 'object' || data === null) {
		return false;
	}

	const index = data as IChatSessionIndexData;
	if (index.version !== 1) {
		return false;
	}

	if (typeof index.entries !== 'object' || index.entries === null) {
		return false;
	}

	for (const key in index.entries) {
		if (!isChatSessionEntryMetadata(index.entries[key])) {
			return false;
		}
	}

	return true;
}

/**
 * Builds session metadata synchronously from a live ChatModel.
 * Retains the last persisted stats while the editing session is still initializing.
 */
function getSessionMetadataSync(session: ChatModel, previousStats: IChatSessionStats | undefined): IChatSessionEntryMetadata {
	const title = session.customTitle || session.title;

	let lastResponseState = session.lastRequest?.response?.state ?? ResponseModelState.Complete;
	if (lastResponseState === ResponseModelState.Pending || lastResponseState === ResponseModelState.NeedsInput) {
		lastResponseState = ResponseModelState.Cancelled;
	}

	const isExternal = !LocalChatSessionUri.parseLocalSessionId(session.sessionResource);
	const rawInputState = isExternal ? session.inputModel.toJSON() : undefined;
	const inputState = rawInputState ? { ...rawInputState, attachments: [] } : undefined;

	return {
		sessionId: session.sessionId,
		title: title || localize('newChat', "New Chat"),
		lastMessageDate: session.lastMessageDate,
		timing: session.timing,
		initialLocation: session.initialLocation,
		hasPendingEdits: session.editingSession?.entries.get().some(e => e.state.get() === ModifiedFileEntryState.Modified) ?? false,
		isEmpty: session.getRequests().length === 0,
		isExternal,
		lastResponseState,
		permissionLevel: session.inputModel.state.get()?.permissionLevel,
		inputState,
		workingDirectory: session.workingDirectory?.toString(),
		stats: session.editingSession?.state.get() === ChatEditingSessionState.Initial ? previousStats : getStatsForSession(session),
	};
}

function getSessionMetadata(session: ChatModel | ISerializableChatData, previousStats?: IChatSessionStats): IChatSessionEntryMetadata {
	if (session instanceof ChatModel) {
		return getSessionMetadataSync(session, previousStats);
	}

	// ISerializableChatData — only used in the old pre-fs storage data migration scenario
	const lastMessageDate = session.requests.at(-1)?.timestamp ?? session.creationDate;

	return {
		sessionId: session.sessionId,
		title: session.customTitle || localize('newChat', "New Chat"),
		lastMessageDate,
		timing: {
			created: session.creationDate,
			lastRequestStarted: session.requests.at(-1)?.timestamp,
			lastRequestEnded: lastMessageDate,
		},
		initialLocation: session.initialLocation,
		hasPendingEdits: false,
		isEmpty: session.requests.length === 0,
		isExternal: false,
		lastResponseState: ResponseModelState.Complete,
		workingDirectory: session.workingDirectory,
	};
}

export interface IChatTransfer {
	toWorkspace: URI;
	sessionResource: URI;
	timestampInMilliseconds: number;
}

type IChatTransferDto = Dto<IChatTransfer>;

/**
 * Map of destination workspace URI to chat transfer data
 */
type IChatTransferIndex = Record<string, IChatTransferDto>;
