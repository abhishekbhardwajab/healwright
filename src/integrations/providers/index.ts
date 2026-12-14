import type { IntegrationProvider } from '../types.js';
import { discordProvider, googleChatProvider } from './chat.js';
import { emailProvider } from './email.js';
import { jiraProvider } from './jira.js';
import { slackProvider } from './slack.js';
import { teamsProvider } from './teams.js';
import { webhookProvider } from './webhook.js';

export const BUILTIN_PROVIDERS: IntegrationProvider[] = [slackProvider, teamsProvider, emailProvider, googleChatProvider, discordProvider, jiraProvider, webhookProvider];
export { discordProvider, emailProvider, googleChatProvider, jiraProvider, slackProvider, teamsProvider, webhookProvider };
