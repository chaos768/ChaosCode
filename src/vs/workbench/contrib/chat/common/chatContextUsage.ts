/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Percentage at which context usage switches to the warning state. */
export const CHAT_CONTEXT_USAGE_WARNING_PERCENTAGE = 75;

/** Percentage at which context usage switches to the error state. */
export const CHAT_CONTEXT_USAGE_ERROR_PERCENTAGE = 90;

/** Percentage at which the input recommends continuing the conversation in a new window. */
export const CHAT_CONTEXT_USAGE_CONTINUATION_NOTIFICATION_PERCENTAGE = CHAT_CONTEXT_USAGE_WARNING_PERCENTAGE;

/** Prefix of the input notification id recommending continuation in a new window. */
export const CHAT_CONTEXT_USAGE_NOTIFICATION_ID_PREFIX = 'chat.contextUsage.continuation.';

/** Action that continues the current conversation in a new chat window. */
export const CONTINUE_IN_NEW_WINDOW_ACTION_ID = 'workbench.action.chat.continueInNewWindow';
