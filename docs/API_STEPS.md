# API steps

An **API step** sends an HTTP request in the middle of a recorded test and
checks the response. Use it to set up data before the UI part ("create an order
through the API"), to confirm what the UI did ("the order is now paid"), or to
test an endpoint on its own.

The request runs in the test's browser context, so by default it **shares the
page's cookies**: after the test signs in through the UI, an API step calls the
app as that user.

![An API step's request, checks and response in the results](screenshots/api-step.png)

## Adding one

Under the steps, press **+ API request**. The step editor opens:

| Field | |
|---|---|
| Method and URL | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`. `${variables}` work in the URL. |
| Headers | One per line, `Name: value`. |
| Body | JSON (default; `content-type: application/json` is added), form (`a=1&b=2`) or text. `${variables}` work here too. |
| Send the page's cookies | On by default. Turn it off to call the API anonymously. |
| Checks | What the response must look like (below). |
| Save values | Keep part of the response as a variable for later steps. |

The ✨ AI tab can add them as well: "after login, call GET /api/me and check the
role is admin".

## Checks

| Check | Reads | Example |
|---|---|---|
| `status` | the HTTP status | status equals `201`, or matches `^2\d\d$` |
| `json` | a value in the JSON body, by path | `data.items[0].id` exists; `user.roles` contains `admin`; `items` length `3` |
| `header` | a response header (any case) | `content-type` contains `json` |
| `body` | the raw body text | body notContains `error` |
| `time` | response time in ms | time lessThan `800` |

Operators: `equals`, `notEquals`, `contains`, `notContains`, `matches` (regular
expression), `exists`, `notExists`, `lessThan`, `greaterThan`, `length`.
Expected values are read as JSON when they parse, so `3` matches the number 3,
`true` the boolean and `{"id":7}` an object; otherwise they are text. Paths look
like `data.items[0].id`, `$.data` or `['odd key']`; `items.length` is the length
of a list.

**A step without checks fails on any status of 400 or more.** A step with checks
lets you test error answers too (status equals `404`).

When a check fails, the step says what was expected and what came back:
`API checks failed: status is 200 (got 401); json user.name is Ada (got (missing))`.

## Passing values to later steps

**Save values** puts part of the response into a run variable:
`orderId` from `json` `id`. Later steps use it as `${orderId}`: in another API
step's URL, body, headers or checks, or as a value typed into a field.

## Secrets

Never type a token into a step. Write `${secret.NAME}` instead, for example a
header `Authorization: Bearer ${secret.API_TOKEN}`. The value is read from the
environment variable `API_TOKEN` when the step runs (in CI, set it as a secret),
never saved in the test, and masked as `••••••` in results, logs, errors and
reports. `healwright run` warns before the run when such a variable is not set.
Response headers `set-cookie` and `authorization` are never stored.

## Results, CI and history

- The results panel lists every API call with its status, time, each check (✓ or
  ✗), saved values and the first 4 KB of the response.
- The CLI's HTML report shows the same, and `results.json` carries it per step.
- Run history keeps the status code of each API step, so the dashboard's failing
  and slowest steps include API calls.
- Only `http` and `https` URLs are allowed, as for page navigation.

## Generated code

An API step becomes Playwright's own API testing calls:

```ts
const resorder = await page.request.fetch(`${BASE}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, data: `{"quantity": ${testData.qty}}` });
const resorderJson = await resorder.json();
expect(resorder.status()).toEqual(201);
const orderId = String(resorderJson?.id);
```

Secrets become `process.env.NAME` reads and saved values become constants.
Response-time checks are not exported.

## Limits

- One request per step; no retries beyond the step's normal retry setting.
- No file uploads (multipart) and no GraphQL helper yet (a POST with a JSON body
  works for GraphQL).
- API calls the page makes by itself are not recorded as steps; add them by hand
  or through the AI tab.
