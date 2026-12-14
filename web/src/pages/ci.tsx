import { useState } from 'react';
import type { Me, Workspace } from '../api';
import { Btn } from '../panels';
import { PageHeader } from '../nav';

/**
 * Copy-paste CI setup for this workspace. The snippets carry this studio's
 * address and the workspace id, so results flow back to the dashboard.
 */
export function CiPage({ me, workspace, onTokens, onExportAll }: { me: Me; workspace: Workspace; onTokens: () => void; onExportAll?: () => void }) {
  const [tab, setTab] = useState<'github' | 'gitlab' | 'jenkins' | 'cli'>('github');
  const origin = location.origin;
  const team = me.mode !== 'none';
  const snippets: Record<typeof tab, { label: string; code: string }> = {
    github: { label: 'GitHub Actions', code: `# .github/workflows/e2e.yml (after your app is started)
- uses: abhishekbhardwajab/healwright@main
  with:
    tests: healwright-tests
    base-url: http://localhost:3000
    retries: 1
    upload-url: ${origin}
    workspace: ${workspace.id}
    token: \${{ secrets.HEALWRIGHT_TOKEN }}
  env:
    TEST_PASSWORD: \${{ secrets.TEST_PASSWORD }}` },
    gitlab: { label: 'GitLab CI', code: `healwright:
  image: mcr.microsoft.com/playwright:v1.63.0-noble
  variables:
    HEALWRIGHT_BASE_URL: http://localhost:3000
    STUDIO_TOKEN: $HEALWRIGHT_TOKEN
  script:
    - git clone --depth 1 https://github.com/abhishekbhardwajab/healwright.git .healwright
    - (cd .healwright && npm ci --omit=dev --no-audit --no-fund)
    # start your app here, or point HEALWRIGHT_BASE_URL at a test environment
    - node .healwright/bin/healwright.mjs run healwright-tests --retries 1
        --upload ${origin} --workspace ${workspace.id}
  artifacts:
    when: always
    paths: [healwright-report/]
    reports:
      junit: healwright-report/junit.xml` },
    jenkins: { label: 'Jenkins', code: `// Full pipeline: examples/ci/Jenkinsfile in the healwright repository
stage('E2E') {
  environment { STUDIO_TOKEN = credentials('healwright-token') }
  steps {
    dir('.healwright') {
      git url: 'https://github.com/abhishekbhardwajab/healwright.git', branch: 'main'
      sh 'npm ci --omit=dev --no-audit --no-fund'
    }
    sh 'node .healwright/bin/healwright.mjs run healwright-tests --retries 1 --upload ${origin} --workspace ${workspace.id}'
  }
  post { always { junit 'healwright-report/junit.xml' } }
}` },
    cli: { label: 'Command line', code: `# From a checkout of healwright (npm ci once)
# Run the tests saved in this studio, straight from it:
STUDIO_TOKEN=<token> npm run healwright -- run --server ${origin} --project ${workspace.id} --retries 1 \\
  --upload ${origin} --workspace ${workspace.id}

# Or run exported JSON files committed next to your app:
npm run healwright -- run ./healwright-tests --base-url http://localhost:3000` },
  };
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(snippets[tab].code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };

  return (
    <div className="flex-1 min-h-0 overflow-auto bg-slate-50" data-testid="ci-page">
      <div className="max-w-4xl mx-auto p-4 space-y-4">
        <PageHeader page="ci" />
        <ol className="space-y-3">
          <Step n={1} title="Get your tests into the repository">
            <p>Export tests as JSON from the Tests page (Export) and commit them in a <code>healwright-tests/</code> folder next to your app, or let CI read them from this studio with <code>--server</code>. Passwords are never exported: a password field is saved as a variable name such as <code>TEST_PASSWORD</code> that CI provides.</p>
            {onExportAll && <Btn onClick={onExportAll}>Go to Tests</Btn>}
          </Step>
          <Step n={2} title={team ? 'Create an API token for CI' : 'Give CI access'}>
            {team
              ? <><p>A token acts as you, with your roles. Save it as a secret named <code>HEALWRIGHT_TOKEN</code> in your CI.</p><Btn data-testid="ci-tokens" onClick={onTokens}>Create a token</Btn></>
              : <p>This studio runs in single-user mode. Use the access token it was started with (<code>STUDIO_TOKEN</code>), or start it with <code>AUTH_MODE=local</code> for personal tokens.</p>}
          </Step>
          <Step n={3} title="Add the run to your pipeline">
            <div className="flex gap-1" role="tablist">
              {(Object.keys(snippets) as (typeof tab)[]).map((k) => (
                <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`text-xs px-2 py-1 rounded border ${tab === k ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-slate-300 hover:bg-slate-100'}`}>{snippets[k].label}</button>
              ))}
            </div>
            <div className="relative">
              <pre data-testid="ci-snippet" className="bg-slate-900 text-slate-100 text-xs rounded p-3 overflow-auto">{snippets[tab].code}</pre>
              <button onClick={copy} className="absolute top-2 right-2 text-[11px] px-2 py-0.5 rounded bg-white/10 text-white hover:bg-white/20">{copied ? 'Copied' : 'Copy'}</button>
            </div>
            <p>Exit code 0 means everything passed, 1 that a test failed. <code>--retries 1</code> re-runs a failure once and reports a pass on retry as <b>flaky</b> instead of failing the build. Only failures a re-run can fix (environment problems, timeouts, elements that showed up late) are re-run; product bugs and failed checks fail at once. Use <code>--retry-on any</code> to re-run everything, <code>--retry-delay 5</code> to wait between attempts, and <code>--fail-on-flaky</code> to be strict. Quarantined tests (Dashboard or Tests page) still run but never fail the build.</p>
          </Step>
          <Step n={4} title="Watch the results here">
            <p>Each CI run appears under Runs and feeds the Dashboard: pass rate, flaky tests and self-heals. Set up Alerts to hear about failures in Slack, Teams or Jira. You can also upload a <code>results.json</code> by hand from the Dashboard.</p>
          </Step>
        </ol>
        <p className="text-xs text-slate-500">Full reference: docs/CI.md in the repository (all CLI options, exit codes, reports and the nightly AI-fix workflow).</p>
      </div>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="bg-white border border-slate-200 rounded-lg p-4 flex gap-3">
      <span aria-hidden className="w-6 h-6 shrink-0 rounded-full bg-indigo-100 text-indigo-800 text-xs font-semibold flex items-center justify-center">{n}</span>
      <div className="flex-1 min-w-0 space-y-2 text-xs text-slate-700"><h2 className="font-medium text-sm text-slate-800">{title}</h2>{children}</div>
    </li>
  );
}
