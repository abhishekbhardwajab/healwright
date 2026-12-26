# Export tests to other frameworks

This page is about one test as one file. To turn many tests into a complete project with feature files, step definitions, locators and helpers, see [CODE_PROJECTS.md](CODE_PROJECTS.md).

A test recorded in healwright can be exported as code for the framework your team already uses, in its own language, with the framework version pinned.

| Framework | Languages | Test runner | Default version |
|---|---|---|---|
| Playwright | TypeScript, Python, Java, C# | Playwright Test, pytest, JUnit 5, NUnit | 1.65.2 |
| Selenium | Java, Python, JavaScript, C# | JUnit 5, pytest, node:test, NUnit | 4.54.0 |
| WebdriverIO | JavaScript | WDIO test runner (mocha) | 10.2.0 |
| Cypress | JavaScript | Cypress | 16.5.0 |

Native Android/iOS tests export as Appium + WebdriverIO, and Windows desktop tests as WebdriverIO for WinAppDriver (unchanged).

## In the studio

Open a test, go to the **Code** tab and pick a format under **Export as**. The code updates as you edit steps. **Download** saves the file with the name the framework expects (`LoginFlowTest.java`, `test_login_flow.py`, `login-flow.cy.js`…). The choice is remembered in this browser.

If a step cannot be written exactly in the chosen framework, a yellow note above the code says which, and the same note is at the top of the file.

Downloading from the API: `GET /api/tests/<id>/export?format=selenium-java`. The list of formats: `GET /api/export-formats`.

## From the command line

```bash
# Every test in a folder of exported JSON tests, as a Maven project pinned to Selenium 4.21.0
healwright export tests/ --out selenium-tests --format selenium-java --framework-version 4.21.0
cd selenium-tests && mvn test

# Straight from a running studio, as pytest + Playwright for Python
healwright export --server https://studio.example.com --token $HEALWRIGHT_TOKEN --out py --format playwright-python

healwright export --list-formats
```

`--format` is one of `playwright-ts`, `playwright-python`, `playwright-java`, `playwright-csharp`, `selenium-java`, `selenium-python`, `selenium-js`, `selenium-csharp`, `webdriverio`, `cypress`, or `json` (the default: test files for `healwright run`).

Besides the tests, the folder gets the project file that pins the framework: `pom.xml` (Java tests go in `tests/`), `requirements.txt`, `package.json` (+ `wdio.conf.js` or `cypress.config.js`), or a `.csproj`. `--framework-version` sets that version. A project file that is already in the folder is never overwritten, so you can export again into your own project.

## What the exported code does

- **Waits like Playwright.** Selenium exports find elements through a small `find()` helper that waits for them, and checks retry until they pass or time out (`HEALWRIGHT_TIMEOUT`, default 10 s), so they are not flakier than the recording.
- **Locators.** Playwright exports keep the recorded locators (`getByRole`, `getByLabel`…). Selenium, WebdriverIO and Cypress only know CSS and XPath, so healwright picks the best recorded locator per element: test ids, placeholders, `alt`/`title` and good CSS are translated exactly; role, label and text locators become XPath that follows the same rules for the usual cases (implicit roles of HTML elements, `<label for>`, wrapping labels, `aria-label`). The test suite checks on real pages that each translation finds the same element as the recorded locator. A file that uses such a translation says so at the top.
- **Test data.** Test variables are read from `TEST_<NAME>` environment variables with the recorded value as the default. Secrets are only read from the environment, never written into the file (Cypress: `CYPRESS_<NAME>`).
- **Tabs, frames and dialogs.** New tabs, iframes and alert/confirm/prompt dialogs are followed in every framework except Cypress, which runs in one tab and needs a plugin for iframes.
- **Clean-up steps** ("always run") go in a `finally` block.
- **Run on a grid.** Selenium exports use `SELENIUM_REMOTE_URL` when it is set (for example a Selenium Grid or healwright's grid), else a local Chrome. `CHROME_BIN` and `CHROME_ARGS` pick the browser binary and extra flags; `HEADLESS=0` shows the window.

## What is not exported

| Step or setting | Playwright (Python/Java/C#) | Selenium / WebdriverIO | Cypress |
|---|---|---|---|
| API steps | comment | comment | comment |
| Visual snapshots | screenshot only | screenshot only | screenshot only |
| Swipe | comment | comment | comment |
| Network rules, device emulation, data rows | note | note | note |
| Drag and drop | yes | yes (HTML5 drag may need a JS helper) | comment |
| Tab key | yes | yes | not possible in Cypress |
| New tabs | yes | yes | not followed |
| Iframes | yes | yes | comment |

`${fake.email}`-style generated values and API values are written as their plain text.

## How it is tested

`tests/export-frameworks.spec.ts`:

- every recorded-locator translation is checked against the real element on the fixture pages;
- every format is generated for every step type and parsed (Python, JavaScript, Java syntax);
- quotes, backslashes, line separators and code-like text in values can never break out of a string;
- four real recordings (login with a secret, a form with a dropdown, radio and checkboxes, a new tab, an iframe) are exported and **run** with the real frameworks.

Selenium for Python runs wherever python3 has `selenium` and `pytest` and a chromedriver is on the PATH. The **Exported code** CI job installs everything else and runs all ten formats (`HEALWRIGHT_EXPORT_E2E=1 CYPRESS_E2E=1`).
