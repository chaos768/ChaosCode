/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { constObservable, derived, IObservable } from '../../../../base/common/observable.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { observableConfigValue } from '../../../../platform/observable/common/platformObservableUtils.js';
import { IAgentsModeService } from '../../../services/agentsMode/common/agentsMode.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { observeOnInAgentsMode } from './agentsModeSettings.js';
import { ChatConfiguration } from './constants.js';

/** Only an explicit user opt-in broadens history. The session's working directory stays unchanged. */
export function observeAllWorkspaceHistory(configurationService: IConfigurationService): IObservable<boolean> {
	const showAll = observableConfigValue<boolean>(ChatConfiguration.ShowAllWorkspaceSessions, false, configurationService);
	const viewScope = observableConfigValue<string>(ChatConfiguration.AgentHistoryScope, 'workspace', configurationService);
	const storageScope = observableConfigValue<string>(ChatConfiguration.SessionsHistoryScope, 'workspace', configurationService);
	return derived(reader => showAll.read(reader) || viewScope.read(reader) === 'all' || storageScope.read(reader) === 'all');
}

/** Whether session history is stored globally across workspaces, as {@link ChatConfiguration.SessionsHistoryScope} opts into. */
export function observeGlobalHistoryStorage(configurationService: IConfigurationService): IObservable<boolean> {
	const scope = observableConfigValue<string>(ChatConfiguration.SessionsHistoryScope, 'workspace', configurationService);
	return derived(reader => scope.read(reader) === 'all');
}

/** Synchronous form of {@link observeGlobalHistoryStorage}. */
export function isGlobalHistoryStorageEnabled(configurationService: IConfigurationService): boolean {
	return configurationService.getValue<string>(ChatConfiguration.SessionsHistoryScope) === 'all';
}

export const IChatViewSessionsListService = createDecorator<IChatViewSessionsListService>('chatViewSessionsListService');

/**
 * Whether the Chat view of a window shows the sessions of the Agents window ({@link ChatConfiguration.ChatViewSessionsListEnabled},
 * and always in Agents mode),
 * and so which local agent host agents the window surfaces.
 */
export interface IChatViewSessionsListService {
	readonly _serviceBrand: undefined;

	/** Whether the Chat view shows the sessions of the Agents window, as its setting and the window's mode change. */
	readonly enabled: IObservable<boolean>;

	/**
	 * Whether the window surfaces every local agent host agent, as the Agents window does: the Agents window, and a local editor
	 * window while its Chat view shows the sessions of the Agents window, so that its list and chats are those of the Agents
	 * window. A remote window never does.
	 */
	readonly surfacesAllLocalAgentHostAgents: IObservable<boolean>;

	/** List every session for global history or when the local Sessions view applies its own filter. */
	readonly listsAllSessions: IObservable<boolean>;
}

export class ChatViewSessionsListService implements IChatViewSessionsListService {

	declare readonly _serviceBrand: undefined;

	readonly enabled: IObservable<boolean>;
	readonly surfacesAllLocalAgentHostAgents: IObservable<boolean>;
	readonly listsAllSessions: IObservable<boolean>;

	constructor(
		@IConfigurationService configurationService: IConfigurationService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IAgentsModeService agentsModeService: IAgentsModeService,
	) {
		this.enabled = observeOnInAgentsMode(ChatConfiguration.ChatViewSessionsListEnabled, configurationService, agentsModeService);
		this.surfacesAllLocalAgentHostAgents = environmentService.isSessionsWindow
			? constObservable(true)
			: environmentService.remoteAuthority ? constObservable(false) : this.enabled;
		const allHistory = observeAllWorkspaceHistory(configurationService);
		this.listsAllSessions = derived(reader => allHistory.read(reader) || (!environmentService.remoteAuthority && this.enabled.read(reader)));
	}
}

registerSingleton(IChatViewSessionsListService, ChatViewSessionsListService, InstantiationType.Delayed);
