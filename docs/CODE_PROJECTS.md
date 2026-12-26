# Export tests as a complete code project

Turn recorded tests into a project your team can own: it runs with your usual tools and does not need healwright.

| Part | Java | TypeScript | Python |
|---|---|---|---|
| Feature files (what is tested, in plain sentences) | `src/test/resources/features/*.feature` | `features/*.feature` | `features/*.feature` |
| Step definitions (what each sentence does) | `…/steps/*.java` | `src/steps/*.ts` | `features/steps/*.py` |
| Locators | `…/pages/*.java` | `src/pages/*.ts` | `pages/*.py` |
| Helpers (clicking, typing, checking, test data, API calls) | `…/support/*.java` | `src/support/*.ts` | `support/*.py` |
| Dependencies, with fixed versions | `pom.xml` | `package.json` | `requirements.txt` |
| Runs with | Cucumber and JUnit: `mvn test` | Cucumber: `npm test` | behave: `behave` |

Each language works with **Selenium**, **Playwright** and **Appium**. The features, steps and page names are the same for all three; only the locators, two helper files and the dependencies change. So a team can move to another framework without rewriting its tests.

To export one test as one file, also for Cypress, WebdriverIO and C#, see [FRAMEWORKS.md](FRAMEWORKS.md).

## In the studio

Open **Export as code** in the sidebar, or choose **Export as a code project…** in the menu of a test. Pick the tests, the language, the framework and how to divide the files:

- **One file per page** (the default): a feature file per test, and a steps file and a locators file per page of your site. Easier to work on together.
- **One file of each kind**: one feature file, one steps file, one locators file. Easier to read for a few tests.

The page shows every file before you download the zip. **Things to know** lists what could not be exported as it was recorded. The page belongs to the **Export as code** feature switch.

## From the command line

```bash
# From a folder of exported JSON tests
healwright export tests/ --out shop-tests --format project --language java --framework selenium --package com.acme.shop

# From a running studio, in one file of each kind
healwright export --server https://studio.example.com --token $HEALWRIGHT_TOKEN --out shop-tests \
  --format project --language python --framework playwright --layout single --name "Shop tests"
```

If the folder already has files that differ from the export, nothing is written unless you add `--overwrite`. So your own changes are never lost by accident. Commit the project first: then `git diff` shows what a new export changes.

From the API (viewer role): `POST /api/workspaces/<id>/code-project` with `{ "testIds": […], "language": "java", "framework": "selenium", "layout": "split", "name": "Shop tests", "package": "com.acme.shop" }` answers with the files, and `…/code-project/zip` with a zip file.

## What it looks like

```gherkin
Feature: Home shows who signed in

  Scenario: Home shows who signed in
    When I do the "Sign in" steps with email "ada@tea.example"
    And I open "/shop/home"
    Then the "who" text has the text "Signed in as ada@tea.example"
```

```java
@When("I click the \"Sign in\" button on the Sign In page")
public void clickSignInButtonSignInPage() {
    ui.click(SignInPage.SIGN_IN_BUTTON);
}
```

```java
public static final Element SIGN_IN_BUTTON = Element.of("the \"Sign in\" button on the Sign In page",
    By.xpath("//button[contains(normalize-space(), 'Sign in')]"));
```

## How recorded things are exported

| In healwright | In the project |
|---|---|
| Secrets | Read from the environment or `.env`. `.env.example` lists the names; values are never exported |
| Variables | A `the test data` table. `TEST_USER_NAME=…` in the environment changes `userName` for a run |
| Made-up values such as `${fake.email}` | Made again on each run |
| Data rows | A `Scenario Outline` with an `Examples` table |
| Shared steps | One sentence, with the values that differ |
| API steps | Sent with the browser's cookies, and checked |
| Files to upload | In `test-files/`. The command line can only add them with `--data-dir`; otherwise the README asks you for them |
| Several locators per element | The best one, and a backup that is tried when the first finds nothing for a third of the waiting time. The run then prints which locator to check. A backup never makes a "hidden" or "how many" check pass |
| Frames, shadow DOM, tabs, dialogs, downloads | Handled by the helpers |

## What it cannot do

The export says so in **Things to know** and in the project's README, and marks the scenario with `@needs-work` when it checks less than the recorded test.

- **AI healing** stays in healwright. The project has the backup locator, but it does not repair itself.
- **Visual snapshots** become plain screenshots: nothing is compared.
- **Network rules** (blocking, fake answers) work in Playwright projects only.
- **AI agent and MCP steps**, and **Windows desktop tests**, are not exported.
- **Android and iOS app tests** need Appium. They are left out of Selenium and Playwright projects.
- Changes you make in the project do not come back to healwright.

## Settings of a project

`settings.env` holds the shared settings, `.env` your own (it is not committed), and environment variables win over both.

| Setting | Meaning |
|---|---|
| `BASE_URL` | The site under test |
| `UI_TIMEOUT` | Seconds to wait for an element or a check |
| `HEADLESS` | `0` shows the browser window |
| `BROWSER` | `chrome`, `edge` or `firefox` (Playwright also `chromium` and `webkit`) |
| `SELENIUM_REMOTE_URL` | A Selenium server or grid |
| `APPIUM_URL` | The Appium server. Phones and apps are described in `capabilities/*.json` |

## How it is tested

`npm run export-matrix` exports 41 tests: 19 made by healwright's recorder, 17 written to be awkward (frames, dialogs, tabs, uploads, API calls, quotes and emoji in every place) and 5 for a mobile app. It runs the projects with Maven, npm and behave, then runs them again against a copy of the site where every button is dead. There the exported tests must fail: a test that passes on a broken site is worthless. One recorded test fails on purpose, and has to keep failing.

CI does this for every language with Selenium and Playwright, and with Appium against a made-up Android app (`tests/fake-appium.ts`). To run the website tests through a real Appium server, set `APPIUM_URL` and `APPIUM_CAPABILITIES`.

## For developers

`src/codegen/project/`: `plan.ts` turns tests into features, steps and elements without knowing the language; `java.ts`, `typescript.ts` and `python.ts` print them; `templates/` holds the helpers as real source files, with `//#if selenium` blocks where frameworks differ; `build-files.ts` has the dependencies and their versions (`PROJECT_VERSIONS`).
