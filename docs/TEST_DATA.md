# Test data: generated values and data-driven runs

Two of the most common reasons a good test goes red have nothing to do with the app:

- **Data clashes.** The test signs up `alice@example.com`, passes once, and from then on fails with "email already registered". Two CI jobs running at once collide on the same record.
- **Copy-paste tests.** "Sign in as admin", "as editor", "as viewer" are three copies of one flow that drift apart.

healwright fixes both without code.

![A data-driven run with its generated values and seed](screenshots/test-data.png)

## Generated values

Type a generator anywhere you can type a value: a fill step, an expected text, a URL, an API body.

```
${fake.email}         ravi.smith.k3x9a7@example.com
${unique}             k3x9a7qd
${date:+3d:DD/MM/YYYY}  07/12/2026
${random.int:1:100}   42
```

| Generator | Example | Value |
|---|---|---|
| `unique` | `order-${unique}` | 8 random letters/digits |
| `uuid` | `${uuid}` | UUID v4 |
| `timestamp` | `${timestamp}` | ms since 1970 when the run started |
| `date` | `${date:+3d:DD/MM/YYYY}` | today ± N `d`/`w`/`m`/`y`; tokens `YYYY MM DD HH mm`; default `YYYY-MM-DD` |
| `random.int` | `${random.int:1:100}` | whole number in range |
| `random.digits` | `${random.digits:6}` | N digits (OTP, order number) |
| `random.string` | `${random.string:12}` | N letters/digits |
| `random.pick` | `${random.pick:red\|green\|blue}` | one of the values |
| `fake.firstName`, `fake.lastName`, `fake.fullName` | | a made-up person |
| `fake.email`, `fake.username` | | unique, at `example.com` (never a real inbox) |
| `fake.password` | | 12 chars: upper, lower, digit, symbol |
| `fake.phone` | | reserved 555-01xx range |
| `fake.company`, `fake.street`, `fake.city`, `fake.zip`, `fake.country` | | address data |
| `fake.word`, `fake.sentence` | | filler text |
| `fake.cardNumber` | | `4242424242424242`, the test card payment sandboxes accept |

Rules that make them useful in tests:

- **Fresh every run**, so nothing clashes with what an earlier run created.
- **Stable within a run.** The same expression gives the same value, so a later check can match what an earlier step typed: fill `${fake.email}`, then assert the page says `Welcome ${fake.email}`.
- **One person per key.** `${fake.firstName}` and `${fake.email}` belong to the same made-up person. Add `#key` for another one: `${fake.email#manager}`.
- **Reproducible.** Every run records a seed. The Results panel shows it with every value generated and a **Re-run with the same data** button; the CLI prints it, and `--seed <seed>` (or `HEALWRIGHT_SEED`) replays exactly the same values. Each test, data row and retry derives its own values from the run seed, so retries do not clash with what the failed attempt created.
- A test variable with the same name wins over a generator; unknown names are left as typed.

## The Test data page

**Test data** in the menu keeps tables of values. A test that uses a table runs once per row, with its columns available as `${column}`.

![A table of customers connected to the steps of a test](screenshots/test-data-page.png)

1. **Bring the data.** Upload or drop a file, or paste cells from a spreadsheet. You see what was read before it is saved.
2. **Use it in a test.** Pick the test. **Connect steps with the same name** puts the Email column into the Email box and so on; choose the others by hand, checks included.
3. **Run all rows.** One run after the other, with the settings and environment chosen in the Recorder. Each row shows its result and opens in the Recorder. The studio tab has to stay open; in CI, every row runs by itself.

| File | How it is read |
|---|---|
| CSV, TSV | Comma, semicolon, tab or pipe, worked out from the content. If the first line looks like data, the columns get plain names |
| TXT | A table with one of those separators, `name=value` or `name: value` lines (an empty line starts the next row), or one value per line |
| XML | The elements that repeat are the rows. Attributes and child elements are columns, nested ones as `address.country` |
| JSON | A list of objects, `{ "customers": [...] }`, or one object per line |
| Excel (.xlsx) | The first visible sheet, or the one you pick. Dates become `2026-12-31` |

Samples of each are in [`examples/test-data`](../examples/test-data).

- Column names with spaces or accents are changed so they work in `${…}`: `Full name` becomes `Full_name`. The preview says so.
- Changes save themselves and reach every test that uses the table. Renaming a column also changes the steps that use it.
- Deleting a table leaves the tests a copy of the rows. Moving a test to another workspace does too.
- Files are read in your browser. Only the rows you save are sent to the server.
- Everyone in the workspace can read a table, and values show up in reports. Keep real passwords in [environment secrets](ENVIRONMENTS.md).
- Limits: 5 MB per file, 1 MB per table, 100 tables per workspace, and the row limits below.

## Data rows of one test

For a few rows that only one test needs, open **Data rows** under the steps in the Recorder and paste a CSV. The first line names the columns:

```
label,role,email
Admin,admin,admin@example.com
Viewer,viewer,${fake.email}
```

- Row values may use generators (`${fake.email}` above).
- A `label` (or `name`) column names the run: "Sign in [row 1: Admin]".
- In the studio, choose the row under **Run settings → Data row**.
- In CI every row runs and is reported as its own test (`<id>#1`, `<id>#2`…), so the dashboard tracks flakiness per row.
- `healwright run tests/ --data-rows users.csv` runs every selected test once per row of a CSV, text, XML, JSON or Excel file, replacing the tests' own rows. JSON is a list of objects or `{ "rows": [...] }`.
- Limits: 500 rows, 50 columns, 2,000 characters per value.

## Exported Playwright code

The exported spec stays standalone: generators become plain JavaScript (fresh `unique`, emails and dates at run time; names and cities from a fixed sample), computed per test so each row and retry gets new values, and data rows become a `for (const row of rows)` loop around the test.

## Ideas not built yet

- Reset hooks: an API step that deletes what the test created, run even when the test fails.
- Pulling rows from a database query or an online spreadsheet.
