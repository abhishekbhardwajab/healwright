import type { DomainPack } from './types.js';

/**
 * Built-in domain knowledge: what an experienced QA engineer already knows
 * about a kind of system before reading its spec. The planner adds the packs
 * you pick (or the ones your documents point to) to every plan, so standard
 * risks and cases are not forgotten just because the spec did not mention them.
 *
 * Content is deliberately generic and vendor-neutral. Regulations are named so
 * the right people check them; nothing here is legal advice.
 */
export const BUILTIN_DOMAINS: DomainPack[] = [
  {
    id: 'web-baseline', name: 'Any web application', icon: '🌐', builtIn: true,
    summary: 'Baseline every web app needs: sign-in, sessions, roles, forms, navigation, errors and browsers.',
    entities: ['User', 'Session', 'Role', 'Form', 'Page'],
    workflows: ['Sign in and sign out', 'Password reset', 'Navigate main sections', 'Create, edit and delete a record', 'Search and filter lists'],
    rules: ['Protected pages redirect to sign-in when the session has expired', 'Users only see actions their role allows', 'Every form validates required fields before saving', 'Errors are shown in plain language without stack traces'],
    regulations: ['WCAG 2.2 AA (accessibility)', 'OWASP ASVS (security baseline)'],
    risks: [
      { area: 'Authentication', description: 'Sessions not invalidated on sign-out or password change', likelihood: 3, impact: 5, mitigation: 'Sign out, then reuse the old session cookie and the back button' },
      { area: 'Authorisation', description: 'A user reaches another role\'s page or record by changing the URL or id', likelihood: 3, impact: 5, mitigation: 'Direct-URL and id-tampering checks per role' },
      { area: 'Forms', description: 'Server accepts input the browser blocked (required, length, format)', likelihood: 4, impact: 3, mitigation: 'Boundary and negative cases through the UI and the API' },
      { area: 'Compatibility', description: 'Layout or behaviour breaks in a supported browser or on a small screen', likelihood: 3, impact: 3, mitigation: 'Run smoke cases on Chromium, Firefox, WebKit and a phone viewport' },
    ],
    boundaries: ['Field length limits', 'Session timeout', 'Failed sign-in lockout count', 'Page size / pagination'],
    cases: [
      { type: 'sanity', title: 'Application loads and the home page renders without errors', priority: 'P0', steps: ['Open the application URL'], expected: 'Home page loads, no error banner, no console errors' },
      { type: 'sanity', title: 'User can sign in with valid credentials', priority: 'P0', steps: ['Open sign-in', 'Enter a valid user and password', 'Submit'], expected: 'User lands on the start page and sees their name' },
      { type: 'negative', title: 'Sign-in is refused with a wrong password and the message does not reveal which field was wrong', priority: 'P1', steps: ['Enter a valid user and a wrong password', 'Submit'], expected: 'Generic "invalid credentials" message; user stays signed out' },
      { type: 'security', title: 'Expired or signed-out session cannot open protected pages', priority: 'P0', steps: ['Sign in, open a protected page, sign out', 'Press back / reopen the protected URL'], expected: 'Redirected to sign-in; no protected data shown' },
      { type: 'security', title: 'User cannot open a record of another user or role by editing the URL', priority: 'P0', steps: ['As user A open a record and copy its URL', 'Sign in as user B without access and open the URL'], expected: 'Access denied or not found; nothing leaked' },
      { type: 'regression', title: 'Required-field validation on the main create form', priority: 'P2', steps: ['Open the create form', 'Submit with required fields empty'], expected: 'Each required field is flagged; nothing is saved' },
    ],
    keywords: ['login', 'sign in', 'password', 'session', 'user', 'role', 'dashboard', 'page'],
  },
  {
    id: 'compliance', name: 'Compliance & audit systems', icon: '🛡️', builtIn: true,
    summary: 'GRC, audit and regulated-data systems: controls, evidence, approvals, retention, consent and audit trails.',
    entities: ['Control', 'Policy', 'Evidence', 'Audit log', 'Approval', 'Data subject', 'Consent', 'Retention rule', 'Exception / waiver'],
    workflows: ['Maker-checker approval', 'Collect and review evidence for a control', 'Data subject access / deletion request', 'Record and withdraw consent', 'Periodic access review', 'Raise and close an exception'],
    rules: [
      'Every create, change, approval and deletion writes an audit entry with who, what, when and before/after values',
      'Audit entries cannot be edited or deleted, including by administrators',
      'The person who makes a change cannot approve it (segregation of duties)',
      'Personal data is kept only for its retention period, then deleted or anonymised',
      'Consent is recorded per purpose and can be withdrawn as easily as it was given',
      'Exports of regulated data are logged and limited to authorised roles',
    ],
    regulations: ['GDPR / UK GDPR', 'SOX (financial controls)', 'HIPAA (US health data)', 'ISO 27001', 'SOC 2', 'PCI DSS (card data)'],
    risks: [
      { area: 'Audit trail', description: 'A change path (bulk edit, API, import, admin tool) skips the audit log', likelihood: 3, impact: 5, mitigation: 'Make the same change through every path and compare audit entries' },
      { area: 'Segregation of duties', description: 'Maker can approve their own change through a second role or delegation', likelihood: 3, impact: 5, mitigation: 'Self-approval cases for every role combination and delegation' },
      { area: 'Retention', description: 'Data outlives its retention period in backups, exports, search indexes or logs', likelihood: 4, impact: 4, mitigation: 'Age test data past the limit and check every store' },
      { area: 'Consent', description: 'Processing continues after consent is withdrawn', likelihood: 3, impact: 5, mitigation: 'Withdraw consent, then trigger each processing purpose' },
      { area: 'Data subject requests', description: 'Access or erasure request misses data held in a secondary system', likelihood: 3, impact: 4, mitigation: 'Trace one subject across every system in the request' },
    ],
    boundaries: ['Retention period (day before, day of, day after)', 'Response deadline for subject requests (e.g. 30 days)', 'Approval thresholds by amount or risk level', 'Number of approvers required'],
    cases: [
      { type: 'compliance', title: 'Every change to a controlled record writes an immutable audit entry', priority: 'P0', steps: ['Change a controlled record', 'Open the audit log', 'Try to edit or delete the entry as an administrator'], expected: 'Entry shows user, time, old and new values; it cannot be changed' },
      { type: 'compliance', title: 'Maker cannot approve their own change', priority: 'P0', steps: ['User A submits a change', 'User A opens the approval queue'], expected: 'Approve is unavailable to A; a second authorised user must approve', tags: ['sod'] },
      { type: 'compliance', title: 'Withdrawn consent stops processing for that purpose', priority: 'P0', steps: ['Record consent for marketing', 'Withdraw it', 'Run the marketing job'], expected: 'Subject is excluded; withdrawal is in the audit log' },
      { type: 'boundary', title: 'Retention: records are purged exactly when their retention period ends', priority: 'P1', steps: ['Create records aged retention-1, retention and retention+1 days', 'Run the retention job'], expected: 'Only records past the period are deleted or anonymised' },
      { type: 'e2e', title: 'Data subject access request is fulfilled across all systems within the deadline', priority: 'P1', steps: ['Submit a request for a known subject', 'Process it', 'Download the export'], expected: 'Export contains the subject\'s data from every listed system; request closed and logged' },
      { type: 'security', title: 'Regulated data export is restricted to authorised roles and logged', priority: 'P1', steps: ['Export as an authorised role', 'Try the same as an unauthorised role'], expected: 'Authorised export logged; unauthorised refused' },
    ],
    keywords: ['audit', 'compliance', 'gdpr', 'consent', 'retention', 'sox', 'hipaa', 'regulat', 'control', 'approval', 'evidence', 'data subject', 'privacy', 'pii'],
  },
  {
    id: 'inventory', name: 'Inventory & warehouse', icon: '📦', builtIn: true,
    summary: 'Stock, locations, receipts, picking, transfers, reservations, counts and reorder points.',
    entities: ['Item / SKU', 'Location / bin', 'Warehouse', 'Stock level', 'Lot / batch', 'Serial number', 'Purchase order', 'Goods receipt', 'Transfer', 'Reservation', 'Cycle count'],
    workflows: ['Receive goods against a purchase order', 'Put away to a bin', 'Reserve stock for an order and pick it', 'Transfer between warehouses', 'Cycle count and adjust', 'Reorder when stock falls below the reorder point', 'Return to stock'],
    rules: [
      'On-hand stock never goes negative unless backorders are explicitly allowed',
      'Available = on hand - reserved - on hold',
      'Every stock movement has a reason, a user and a timestamp, and on-hand equals the sum of movements',
      'Lots issue FIFO or FEFO (first expiry) as configured; expired lots cannot be picked',
      'Units of measure convert exactly (case of 12 = 12 each) with no rounding drift',
      'A reorder is raised once when stock crosses the reorder point, not on every movement',
    ],
    regulations: ['GS1 barcodes', 'FDA / EU lot traceability for food and pharma', 'Financial stock valuation (FIFO, weighted average)'],
    risks: [
      { area: 'Concurrency', description: 'Two orders reserve the last unit at the same time (overselling)', likelihood: 4, impact: 5, mitigation: 'Parallel reservation of the last unit; check exactly one succeeds' },
      { area: 'Stock accuracy', description: 'A movement type (return, adjustment, cancelled transfer) does not update on-hand or the ledger', likelihood: 4, impact: 4, mitigation: 'Reconcile on-hand against the movement ledger after each workflow' },
      { area: 'Units of measure', description: 'Rounding when converting cases, packs and each', likelihood: 3, impact: 4, mitigation: 'Boundary cases on conversion factors and fractional quantities' },
      { area: 'Lot / expiry', description: 'Expired or quarantined lot is picked', likelihood: 3, impact: 5, mitigation: 'Pick with expired, expiring-today and quarantined lots present' },
      { area: 'Integration', description: 'Stock in the web shop or ERP drifts from the warehouse system', likelihood: 4, impact: 4, mitigation: 'End-to-end sync checks after each movement and on retry' },
    ],
    boundaries: ['Quantity 0, 1, available, available + 1', 'Reorder point (at, one below)', 'Maximum bin capacity', 'Expiry date (yesterday, today, tomorrow)', 'Decimal quantities for weighed items'],
    cases: [
      { type: 'smoke', title: 'Receive a purchase order and see on-hand stock increase', priority: 'P0', steps: ['Open an open PO', 'Receive all lines', 'Open the item'], expected: 'On-hand rises by the received quantity; PO is closed; movement is logged' },
      { type: 'e2e', title: 'Order to shipment: reserve, pick, pack, ship and stock decreases once', priority: 'P0', steps: ['Create an order for an in-stock item', 'Reserve, pick, pack and ship it'], expected: 'Available drops on reservation, on-hand on shipment; no double decrement' },
      { type: 'negative', title: 'Cannot ship or reserve more than available stock', priority: 'P0', steps: ['Reserve available + 1 units'], expected: 'Refused with a clear message (or backordered if allowed); stock unchanged' },
      { type: 'boundary', title: 'Reorder triggers exactly at the reorder point, once', priority: 'P1', steps: ['Set reorder point 10 and stock 11', 'Issue 1, then 1 more'], expected: 'One reorder raised when stock reaches 10; none at 11, no duplicate at 9' },
      { type: 'regression', title: 'Cycle count adjustment updates on-hand and writes a reason-coded movement', priority: 'P1', steps: ['Count a bin with a difference', 'Post the count'], expected: 'On-hand equals the count; movement has reason, user and time' },
      { type: 'functional', title: 'Expired lot cannot be picked; FEFO picks the earliest expiry first', priority: 'P1', steps: ['Stock lots expiring yesterday, in 5 days and in 30 days', 'Pick 1 unit'], expected: 'The 5-day lot is picked; the expired lot is never offered' },
      { type: 'e2e', title: 'Transfer between warehouses keeps total stock constant', priority: 'P2', steps: ['Transfer 5 units A to B', 'Check both warehouses while in transit and after receipt'], expected: 'A -5, in transit +5, then B +5; total never changes' },
    ],
    keywords: ['inventory', 'stock', 'sku', 'warehouse', 'bin', 'reorder', 'purchase order', 'goods receipt', 'pick', 'shipment', 'lot', 'batch', 'cycle count', 'replenish'],
  },
  {
    id: 'billing', name: 'Billing, invoicing & payments', icon: '💳', builtIn: true,
    summary: 'Prices, invoices, tax, subscriptions, payments, refunds, credit notes and currency.',
    entities: ['Customer account', 'Price / plan', 'Subscription', 'Invoice', 'Line item', 'Tax', 'Payment', 'Refund', 'Credit note', 'Currency'],
    workflows: ['Create and send an invoice', 'Take a card payment', 'Upgrade or downgrade a subscription mid-cycle (proration)', 'Refund fully or partially', 'Handle a failed payment and retry (dunning)', 'Issue a credit note'],
    rules: [
      'Money is stored in minor units or decimals, never floats; rounding follows one documented rule',
      'Invoice totals = sum of lines + tax - discounts, to the cent, in the invoice currency',
      'Payments are idempotent: a retried request never charges twice',
      'Refunds never exceed the captured amount, across all partial refunds',
      'Issued invoices are immutable; corrections are credit notes',
      'Tax is calculated from the customer\'s location and tax status at the time of the invoice',
    ],
    regulations: ['PCI DSS (card data)', 'PSD2 / SCA (EU strong customer authentication)', 'Local VAT / GST / sales tax rules', 'E-invoicing mandates where they apply'],
    risks: [
      { area: 'Double charge', description: 'Network retry or double click charges the customer twice', likelihood: 3, impact: 5, mitigation: 'Repeat the same payment request with the same idempotency key; double-submit the form' },
      { area: 'Rounding', description: 'Totals differ by a cent between invoice, payment and ledger', likelihood: 4, impact: 4, mitigation: 'Boundary amounts (0.005, 0.01, large values), multi-currency and many-line invoices' },
      { area: 'Proration', description: 'Mid-cycle plan changes bill the wrong amount', likelihood: 4, impact: 4, mitigation: 'Upgrade/downgrade on first day, last day and mid-cycle, month-end and leap years' },
      { area: 'Refunds', description: 'Partial refunds add up to more than was paid', likelihood: 3, impact: 5, mitigation: 'Sequence of partial refunds up to and past the captured amount' },
      { area: 'Card data', description: 'Card numbers appear in logs, emails or the database', likelihood: 2, impact: 5, mitigation: 'Search logs and stores for test card numbers after payments' },
    ],
    boundaries: ['Amount 0, 0.01, maximum transaction', 'Refund up to captured amount, +0.01', 'Billing cycle first/last day, Feb 29', 'Currency with 0 and 3 decimal places (JPY, KWD)', 'Discount 0% and 100%'],
    cases: [
      { type: 'smoke', title: 'Customer pays an invoice by card and the invoice shows as paid', priority: 'P0', steps: ['Open an unpaid invoice', 'Pay with a test card'], expected: 'Payment succeeds; invoice status Paid; receipt sent' },
      { type: 'negative', title: 'Declined card leaves the invoice unpaid and shows a clear reason', priority: 'P0', steps: ['Pay with a test card that declines'], expected: 'No charge; invoice stays unpaid; message says the card was declined' },
      { type: 'functional', title: 'Double-submitting payment charges once', priority: 'P0', steps: ['Click Pay twice quickly / retry the request with the same key'], expected: 'Exactly one charge and one payment record' },
      { type: 'boundary', title: 'Partial refunds cannot exceed the amount paid', priority: 'P0', steps: ['Pay 100.00', 'Refund 60.00, then 40.00, then 0.01'], expected: 'First two succeed; the 0.01 refund is refused' },
      { type: 'functional', title: 'Mid-cycle upgrade prorates the charge correctly', priority: 'P1', steps: ['Subscribe monthly', 'Upgrade halfway through the cycle'], expected: 'Charge equals the documented proration to the cent' },
      { type: 'regression', title: 'Invoice totals, tax and rounding match across invoice, PDF and ledger', priority: 'P1', steps: ['Create an invoice with many lines, a discount and tax'], expected: 'Screen, PDF and ledger agree to the cent' },
      { type: 'compliance', title: 'Issued invoice cannot be edited; a credit note corrects it', priority: 'P1', steps: ['Try to edit an issued invoice', 'Issue a credit note'], expected: 'Edit blocked; credit note references the invoice and adjusts the balance' },
    ],
    keywords: ['invoice', 'billing', 'payment', 'refund', 'subscription', 'tax', 'vat', 'gst', 'card', 'checkout', 'proration', 'credit note', 'currency', 'charge'],
  },
  {
    id: 'hr', name: 'HR & payroll', icon: '🧑‍💼', builtIn: true,
    summary: 'Employees, onboarding, leave, timesheets, payroll, benefits and the personal data around them.',
    entities: ['Employee', 'Position', 'Manager', 'Leave request', 'Leave balance', 'Timesheet', 'Payslip', 'Salary', 'Benefit', 'Document'],
    workflows: ['Onboard a new hire', 'Request and approve leave', 'Submit and approve a timesheet', 'Run payroll for a period', 'Change salary or position', 'Offboard and revoke access'],
    rules: [
      'Leave cannot exceed the available balance unless negative balances are allowed by policy',
      'Accrual follows the policy (pro-rata for joiners and leavers, carry-over caps at year end)',
      'Only the employee, their manager chain and HR see personal and pay data',
      'Payroll uses the salary effective on each day of the period',
      'Offboarding removes access on the last working day',
    ],
    regulations: ['GDPR / local privacy law for employee data', 'Working-time and minimum-wage rules', 'Payroll tax and social security reporting'],
    risks: [
      { area: 'Privacy', description: 'Salary or medical data visible to colleagues or the wrong manager', likelihood: 3, impact: 5, mitigation: 'Role and org-chart based access checks, including after a manager change' },
      { area: 'Payroll accuracy', description: 'Mid-period changes (joiner, leaver, raise) pay the wrong amount', likelihood: 4, impact: 5, mitigation: 'Effective-dated changes on period boundaries' },
      { area: 'Leave balances', description: 'Accrual, carry-over or pro-rata calculations drift', likelihood: 4, impact: 3, mitigation: 'Boundary dates: join date, year end, leap year, part-time' },
      { area: 'Offboarding', description: 'Leaver keeps access after their last day', likelihood: 3, impact: 4, mitigation: 'Check every system the day after the last working day' },
    ],
    boundaries: ['Leave request equal to / above balance', 'Join or leave on the first / last day of a period', 'Carry-over cap', 'Overtime threshold hours'],
    cases: [
      { type: 'smoke', title: 'Employee requests leave and the manager approves it', priority: 'P0', steps: ['Employee requests 2 days', 'Manager approves'], expected: 'Balance reduces by 2; calendar shows the absence; both are notified' },
      { type: 'boundary', title: 'Leave request equal to the balance is allowed, one day more is refused', priority: 'P1', steps: ['Balance 5 days: request 5, then 6'], expected: '5 accepted; 6 refused with the balance shown' },
      { type: 'security', title: 'Colleagues cannot see each other\'s salary or documents', priority: 'P0', steps: ['Sign in as a peer', 'Open another employee\'s profile and pay pages'], expected: 'Pay and personal documents hidden or access denied' },
      { type: 'e2e', title: 'Hire to first payslip: onboard, set salary, run payroll', priority: 'P1', steps: ['Onboard a joiner mid-month', 'Run payroll'], expected: 'Payslip is pro-rated from the start date' },
      { type: 'regression', title: 'Offboarded employee loses access on their last day', priority: 'P1', steps: ['Offboard with last day today', 'Sign in as them tomorrow'], expected: 'Sign-in refused; open approvals reassigned' },
    ],
    keywords: ['employee', 'payroll', 'leave', 'timesheet', 'onboard', 'salary', 'payslip', 'hr', 'manager', 'absence', 'benefit', 'hire'],
  },
  {
    id: 'crm', name: 'CRM & sales', icon: '🤝', builtIn: true,
    summary: 'Leads, contacts, accounts, opportunities, pipelines, activities, ownership and duplicates.',
    entities: ['Lead', 'Contact', 'Account', 'Opportunity', 'Pipeline stage', 'Activity', 'Owner', 'Territory', 'Quote'],
    workflows: ['Capture a lead from a web form', 'Qualify and convert a lead', 'Move an opportunity through stages', 'Assign by territory or round robin', 'Merge duplicates', 'Import contacts from CSV'],
    rules: [
      'Converting a lead creates or links the contact, account and opportunity exactly once',
      'Duplicates are detected by email / domain / phone before create and on import',
      'Users see records they own, their team\'s, or their territory\'s, as configured',
      'Stage changes record date and user; closed-won requires amount and close date',
      'Unsubscribed contacts are never emailed',
    ],
    regulations: ['GDPR / CAN-SPAM / CASL for marketing contact', 'Data residency where customers require it'],
    risks: [
      { area: 'Duplicates', description: 'Import or web forms create duplicate contacts and split history', likelihood: 4, impact: 3, mitigation: 'Import files with exact, case and whitespace variants of existing emails' },
      { area: 'Visibility', description: 'Sales reps see accounts outside their territory', likelihood: 3, impact: 4, mitigation: 'Record-level access checks per role and territory' },
      { area: 'Pipeline reporting', description: 'Forecast totals wrong after stage or currency changes', likelihood: 3, impact: 4, mitigation: 'Reconcile pipeline report with opportunity data' },
      { area: 'Consent', description: 'Unsubscribed contacts receive campaigns', likelihood: 3, impact: 5, mitigation: 'Unsubscribe, then send a campaign to a list containing them' },
    ],
    boundaries: ['Import file size / row limit', 'Field lengths (name, email, phone)', 'Probability 0% and 100%', 'Amount 0 and maximum'],
    cases: [
      { type: 'smoke', title: 'Create a lead and convert it to contact, account and opportunity', priority: 'P0', steps: ['Create a lead', 'Convert it'], expected: 'One contact, one account and one opportunity, linked; lead marked converted' },
      { type: 'functional', title: 'Duplicate email is detected on create and on import', priority: 'P1', steps: ['Create a contact with an existing email (different case and spaces)', 'Import a CSV containing it'], expected: 'Duplicate warning / merge offered; no silent duplicate' },
      { type: 'security', title: 'Rep cannot see or edit accounts outside their territory', priority: 'P1', steps: ['Sign in as a rep', 'Search for and open an account in another territory'], expected: 'Not found or read-only, as configured' },
      { type: 'e2e', title: 'Opportunity moves from qualification to closed-won and appears in the forecast', priority: 'P1', steps: ['Move through every stage to closed-won'], expected: 'Stage history recorded; forecast includes the amount once' },
      { type: 'compliance', title: 'Unsubscribed contact is excluded from campaign sends', priority: 'P0', steps: ['Unsubscribe a contact', 'Send a campaign to their list'], expected: 'They receive nothing; exclusion logged' },
    ],
    keywords: ['lead', 'contact', 'account', 'opportunity', 'pipeline', 'crm', 'sales', 'territory', 'campaign', 'deal', 'prospect'],
  },
  {
    id: 'ecommerce', name: 'E-commerce & retail', icon: '🛒', builtIn: true,
    summary: 'Catalogue, search, cart, checkout, promotions, shipping, orders, returns.',
    entities: ['Product', 'Variant', 'Cart', 'Order', 'Promotion / coupon', 'Shipping method', 'Address', 'Return'],
    workflows: ['Browse and search', 'Add to cart and check out as guest or customer', 'Apply a coupon', 'Track an order', 'Return an item and get a refund'],
    rules: [
      'Price in the cart equals the price charged (unless the customer is told before paying)',
      'Coupons respect their rules: dates, minimum spend, one per customer, stacking',
      'Out-of-stock items cannot be bought',
      'Order confirmation is sent once and matches the order',
    ],
    regulations: ['Consumer rights (returns window, price display)', 'PCI DSS', 'Accessibility (EAA in the EU from 2025)'],
    risks: [
      { area: 'Checkout', description: 'Price, tax or shipping changes between cart and payment', likelihood: 3, impact: 5, mitigation: 'Change price during an open checkout; compare cart, payment and order' },
      { area: 'Promotions', description: 'Coupons stack or apply outside their rules', likelihood: 4, impact: 4, mitigation: 'Coupon rule matrix: dates, minimum, reuse, stacking' },
      { area: 'Stock', description: 'Overselling during sales peaks', likelihood: 3, impact: 4, mitigation: 'Parallel checkout of the last unit' },
    ],
    boundaries: ['Cart quantity limits', 'Coupon minimum spend (at, below)', 'Free shipping threshold', 'Returns window last day'],
    cases: [
      { type: 'smoke', title: 'Guest can search, add to cart and complete checkout', priority: 'P0', steps: ['Search a product', 'Add to cart', 'Check out as guest and pay'], expected: 'Order confirmation page and email; order in the back office' },
      { type: 'boundary', title: 'Coupon minimum spend applies at the threshold, not one cent below', priority: 'P1', steps: ['Cart at threshold - 0.01, apply coupon', 'Cart at threshold, apply coupon'], expected: 'Refused below; applied at the threshold' },
      { type: 'negative', title: 'Expired or already-used coupon is rejected with a clear message', priority: 'P1', steps: ['Apply an expired coupon', 'Apply a single-use coupon twice'], expected: 'Both refused; totals unchanged' },
      { type: 'e2e', title: 'Return an item within the window and receive a refund', priority: 'P1', steps: ['Order, receive, request return, ship back'], expected: 'Refund to the original payment; stock returned' },
    ],
    keywords: ['cart', 'checkout', 'product', 'catalog', 'coupon', 'promotion', 'shipping', 'order', 'shop', 'store', 'return'],
  },
  {
    id: 'banking', name: 'Banking & fintech', icon: '🏦', builtIn: true,
    summary: 'Accounts, ledgers, transfers, limits, KYC/AML, statements and interest.',
    entities: ['Customer', 'Account', 'Ledger entry', 'Transfer', 'Beneficiary', 'Limit', 'KYC record', 'Statement'],
    workflows: ['Open an account with KYC', 'Add a beneficiary and transfer money', 'Schedule a recurring payment', 'Freeze a card / account', 'Generate a statement'],
    rules: [
      'Double-entry: every debit has an equal credit; balances equal the sum of entries',
      'Transfers respect daily and per-transaction limits and available balance',
      'New beneficiaries and high-value transfers need step-up authentication',
      'Transactions over thresholds or matching patterns are flagged for AML review',
      'Cut-off times decide the value date',
    ],
    regulations: ['KYC / AML (e.g. FATF, BSA, EU AMLD)', 'PSD2 / SCA', 'Local banking regulator rules'],
    risks: [
      { area: 'Ledger integrity', description: 'Failed or reversed transfers leave unbalanced entries', likelihood: 3, impact: 5, mitigation: 'Inject failures mid-transfer and reconcile the ledger' },
      { area: 'Limits', description: 'Limits bypassed by splitting or concurrent transfers', likelihood: 3, impact: 5, mitigation: 'Concurrent transfers that together exceed the daily limit' },
      { area: 'Fraud / AML', description: 'Suspicious patterns are not flagged', likelihood: 3, impact: 5, mitigation: 'Threshold and structuring scenarios' },
      { area: 'Authentication', description: 'Step-up skipped on a new device or beneficiary', likelihood: 2, impact: 5, mitigation: 'New device, new beneficiary and high value combinations' },
    ],
    boundaries: ['Daily limit (at, +0.01)', 'Balance exactly equal to the amount', 'Cut-off time (one minute before/after)', 'AML reporting threshold'],
    cases: [
      { type: 'smoke', title: 'Transfer between own accounts updates both balances', priority: 'P0', steps: ['Transfer 10.00 from A to B'], expected: 'A -10.00, B +10.00, two balanced ledger entries' },
      { type: 'boundary', title: 'Transfer at the daily limit succeeds; 0.01 more is refused', priority: 'P0', steps: ['Transfer up to the daily limit', 'Transfer 0.01 more'], expected: 'Second transfer refused with the limit shown' },
      { type: 'security', title: 'New beneficiary requires step-up authentication', priority: 'P0', steps: ['Add a beneficiary', 'Transfer to them'], expected: 'OTP / SCA challenge before the transfer' },
      { type: 'compliance', title: 'Transfer above the reporting threshold is flagged for review', priority: 'P1', steps: ['Transfer just above the AML threshold'], expected: 'Flagged in the review queue with customer and amount' },
    ],
    keywords: ['bank', 'ledger', 'transfer', 'beneficiary', 'kyc', 'aml', 'loan', 'interest', 'statement', 'wallet', 'balance'],
  },
  {
    id: 'healthcare', name: 'Healthcare (EHR / patient systems)', icon: '🏥', builtIn: true,
    summary: 'Patients, appointments, records, prescriptions, consent and clinical safety.',
    entities: ['Patient', 'Encounter', 'Appointment', 'Clinician', 'Medication / prescription', 'Allergy', 'Lab result', 'Consent'],
    workflows: ['Register a patient', 'Book and check in an appointment', 'Record an encounter', 'Prescribe medication', 'Share records with consent'],
    rules: [
      'Patient identity is confirmed with at least two identifiers',
      'Allergy and interaction checks run before a prescription is saved',
      'Access to records is role-based and every view is audited (break-glass logged)',
      'Clinical data is never silently changed; amendments keep the original',
    ],
    regulations: ['HIPAA', 'HL7 / FHIR interfaces', 'Clinical safety standards (e.g. DCB0129/0160)', 'GDPR special-category data'],
    risks: [
      { area: 'Patient safety', description: 'Wrong patient record opened (similar names)', likelihood: 3, impact: 5, mitigation: 'Look-alike patients; two-identifier confirmation' },
      { area: 'Medication', description: 'Allergy / interaction alert not shown', likelihood: 2, impact: 5, mitigation: 'Prescribe a drug matching a recorded allergy' },
      { area: 'Privacy', description: 'Record views not audited or visible to unrelated staff', likelihood: 3, impact: 5, mitigation: 'Access by role and care relationship; audit check' },
    ],
    boundaries: ['Dosage min/max', 'Age-based rules (paediatric, 18, 65)', 'Appointment slot length'],
    cases: [
      { type: 'smoke', title: 'Register a patient and book an appointment', priority: 'P0', steps: ['Register a patient', 'Book a slot'], expected: 'Patient searchable; appointment on the clinician calendar' },
      { type: 'functional', title: 'Prescribing a drug the patient is allergic to raises a blocking alert', priority: 'P0', steps: ['Record a penicillin allergy', 'Prescribe amoxicillin'], expected: 'Alert shown; override needs a reason; logged' },
      { type: 'compliance', title: 'Every record view is written to the access audit', priority: 'P1', steps: ['Open a record as a clinician', 'Check the audit'], expected: 'Who, when, which record and reason (for break-glass)' },
    ],
    keywords: ['patient', 'clinical', 'ehr', 'emr', 'appointment', 'prescription', 'medication', 'hipaa', 'fhir', 'hl7', 'diagnosis'],
  },
];

/** Packs whose keywords appear most in the text, best first (at least two distinct hits). */
export function suggestDomains(text: string, packs: DomainPack[], limit = 3): Array<{ id: string; name: string; score: number }> {
  const t = text.toLowerCase();
  return packs
    .filter((p) => p.id !== 'web-baseline')
    .map((p) => {
      let score = 0; let distinct = 0;
      for (const k of p.keywords) {
        const n = t.split(k.toLowerCase()).length - 1;
        if (n) { distinct++; score += Math.min(n, 10); }
      }
      return { id: p.id, name: p.name, score: distinct >= 2 ? score : 0 };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
