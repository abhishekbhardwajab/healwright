import type { ProjectFramework, ProjectLanguage, ProjectLayout } from './types.js';

/** What the export screen and the command line offer. */
export const PROJECT_CHOICES = {
  languages: [{ id: 'java', label: 'Java', runner: 'Cucumber, JUnit and Maven' }, { id: 'typescript', label: 'TypeScript', runner: 'Cucumber and npm' }, { id: 'python', label: 'Python', runner: 'behave and pip' }],
  frameworks: [{ id: 'selenium', label: 'Selenium' }, { id: 'playwright', label: 'Playwright' }, { id: 'appium', label: 'Appium' }],
  layouts: [{ id: 'split', label: 'One file per page' }, { id: 'single', label: 'One file of each kind' }],
} satisfies { languages: Array<{ id: ProjectLanguage; label: string; runner: string }>; frameworks: Array<{ id: ProjectFramework; label: string }>; layouts: Array<{ id: ProjectLayout; label: string }> };
