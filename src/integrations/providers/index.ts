import type { IntegrationProvider } from '../types.js';
import { jiraProvider } from './jira.js';
import { slackProvider } from './slack.js';
import { teamsProvider } from './teams.js';
import { webhookProvider } from './webhook.js';

export const BUILTIN_PROVIDERS: IntegrationProvider[] = [slackProvider, teamsProvider, jiraProvider, webhookProvider];
export { jiraProvider, slackProvider, teamsProvider, webhookProvider };
