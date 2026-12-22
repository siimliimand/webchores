/**
 * The public landing page, shown at `/` to visitors without a session
 * (signed-in users get the dashboard at the same path — see App +
 * RequireSession's `anonymous` slot). Every product claim here mirrors the
 * audited store listing (docs/store/listing.md + claims-audit.md): no
 * recorder, no AI, no promise the store build does not keep.
 */

import { href } from '../lib/router'
import { Link } from '../nav'

const REPO_URL = 'https://github.com/siimliimand/webchores'

const STEPS = [
  {
    title: 'Describe the chore',
    body: 'A workflow is a small JSON file, not a program: open a page, check the right thing is there, save it. Write one or import one someone shared with you.',
  },
  {
    title: 'Approve exactly what it may do',
    body: 'Before anything runs you see every step, every site and every permission in plain language. Approving is the moment Chrome asks for that one site — never all sites.',
  },
  {
    title: 'Let it run on schedule',
    body: 'Runs happen in their own window while you keep working. Files land in your Downloads folder, under names you chose.',
  },
]

const FEATURES = [
  {
    icon: '⏱',
    title: 'Real schedules',
    body: 'Daily, weekly, monthly or any cron rule in your time zone, with correct daylight-saving handling.',
  },
  {
    icon: '↻',
    title: 'Catches up after a break',
    body: 'Computer off when a run was due? It is not an error. Work resumes when you are back, and you see what happened while you were away.',
  },
  {
    icon: '🔒',
    title: 'Read-only by design',
    body: 'Write steps are refused outright, and so are workflows that contain passwords or secrets. Steps outside the built-in vocabulary never run.',
  },
  {
    icon: '🔑',
    title: 'Your sign-ins stay yours',
    body: 'When a site needs you to sign in, the run pauses and asks. You sign in yourself; the run continues. No credentials are ever stored in workflows.',
  },
  {
    icon: '🧭',
    title: 'One site at a time',
    body: 'Each workflow names the sites it may visit, and every URL it opens is checked against that list before it loads.',
  },
  {
    icon: '📋',
    title: 'Clear run history',
    body: 'Every run keeps a step-by-step log of what was checked and what passed — never the content of your pages.',
  },
]

const FAQ = [
  {
    q: 'Does anything run on your servers?',
    a: 'No. Workflows run only in your Chrome, on your computer, and only while it is on. There is no cloud browser, and your session cookies never leave your machine.',
  },
  {
    q: 'Do I need an account?',
    a: 'No. Everything works without one. Pairing with an account is optional: it backs up your workflows so you can restore them on another computer, and emails you about runs if you want that.',
  },
  {
    q: 'What happens if my computer is off at the scheduled time?',
    a: 'The run waits. When your computer and Chrome are back, it catches up and the panel tells you what happened while you were away. Closing Chrome pauses the work — by design.',
  },
  {
    q: 'Can a workflow change things on a website?',
    a: 'No. Websites are only read: a workflow can open pages, check them, and save pages or files. Steps that submit or change data are refused before a run starts. Builds with Google files can also add collected rows to a Sheet or Doc you choose, in your own Google account.',
  },
  {
    q: 'What permissions does the extension ask for?',
    a: 'At install only storage, alarms, the side panel, scripting, keep-awake, an offscreen page and the page you are on when you click our icon — none of which shows a warning. Access to a site, and to downloads, is asked for per workflow when you approve it.',
  },
  {
    q: 'Is the code open?',
    a: 'Yes, the source is public on GitHub under the Functional Source License; each version becomes Apache 2.0 two years after release.',
  },
]

function Logo() {
  return (
    <Link to={href.dashboard} className="lp-logo">
      <img src="/icon-128.png" alt="" width={28} height={28} />
      <span>WebChores</span>
    </Link>
  )
}

/** The hero illustration: a stylised approval screen, the product's core moment. */
function ApprovalMock() {
  return (
    <div className="lp-mock" aria-hidden="true">
      <div className="lp-mock__bar">
        <span className="lp-dot" />
        <span className="lp-dot" />
        <span className="lp-dot" />
        <span className="lp-mock__title">WebChores · side panel</span>
      </div>
      <div className="lp-mock__body">
        <p className="lp-mock__eyebrow">Review before approving</p>
        <h3 className="lp-mock__name">Monthly billing statement</h3>
        <p className="lp-mock__meta">Runs at 9:00 on the 15th of every month · Europe/Tallinn</p>
        <ol className="lp-mock__steps">
          <li>
            <span className="lp-step-no">1</span>Open <code>billing.example.com/statements</code>
          </li>
          <li>
            <span className="lp-step-no">2</span>Check the page shows “Statements”
          </li>
          <li>
            <span className="lp-step-no">3</span>Find last month’s row in the table
          </li>
          <li>
            <span className="lp-step-no">4</span>Save the PDF to <code>Downloads/statements/</code>
          </li>
        </ol>
        <div className="lp-mock__perms">
          <span className="lp-chip">Site: billing.example.com</span>
          <span className="lp-chip">Downloads</span>
          <span className="lp-chip lp-chip--ok">Read-only</span>
        </div>
        <div className="lp-mock__actions">
          <span className="lp-btn lp-btn--ghost lp-btn--sm">Not now</span>
          <span className="lp-btn lp-btn--primary lp-btn--sm">Approve</span>
        </div>
      </div>
    </div>
  )
}

export function LandingPage() {
  return (
    <div className="lp">
      <header className="lp-nav">
        <div className="lp-container lp-nav__inner">
          <Logo />
          <nav className="lp-nav__links" aria-label="Site">
            <a href="#how">How it works</a>
            <a href="#features">Features</a>
            <a href="#faq">FAQ</a>
          </nav>
          <div className="lp-nav__cta">
            <Link to={href.signin} className="lp-btn lp-btn--ghost">
              Sign in
            </Link>
            <Link to={href.signup} className="lp-btn lp-btn--primary">
              Create account
            </Link>
          </div>
        </div>
      </header>

      <main>
        <section className="lp-hero">
          <div className="lp-container lp-hero__inner">
            <div className="lp-hero__copy">
              <p className="lp-badge">Chrome extension · coming soon to the Chrome Web Store</p>
              <h1>
                Your recurring browser chores, <span className="lp-accent">done on schedule.</span>
              </h1>
              <p className="lp-lead">
                WebChores downloads the monthly statement, saves the weekly report and checks the portal for you — in
                your own Chrome, on your own computer, with nothing run on our servers.
              </p>
              <div className="lp-hero__actions">
                <Link to={href.signup} className="lp-btn lp-btn--primary lp-btn--lg">
                  Create your account
                </Link>
                <a href="#how" className="lp-btn lp-btn--ghost lp-btn--lg">
                  See how it works
                </a>
              </div>
              <ul className="lp-trust">
                <li>Read-only workflows</li>
                <li>You approve every site</li>
                <li>No account required</li>
              </ul>
            </div>
            <ApprovalMock />
          </div>
        </section>

        <section id="how" className="lp-section">
          <div className="lp-container">
            <p className="lp-eyebrow">How it works</p>
            <h2>Three steps, and you stay in charge of each one</h2>
            <ol className="lp-steps">
              {STEPS.map((step, i) => (
                <li key={step.title} className="lp-card">
                  <span className="lp-steps__no">{i + 1}</span>
                  <h3>{step.title}</h3>
                  <p>{step.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="features" className="lp-section lp-section--alt">
          <div className="lp-container">
            <p className="lp-eyebrow">Features</p>
            <h2>Automation that behaves like a careful assistant</h2>
            <div className="lp-grid">
              {FEATURES.map((f) => (
                <article key={f.title} className="lp-card">
                  <span className="lp-feature__icon" aria-hidden="true">
                    {f.icon}
                  </span>
                  <h3>{f.title}</h3>
                  <p>{f.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="lp-section">
          <div className="lp-container lp-split">
            <div>
              <p className="lp-eyebrow">Privacy</p>
              <h2>Runs where you are. Nowhere else.</h2>
              <p className="lp-lead lp-lead--sm">
                Cloud automation tools run your logins in a data centre. WebChores runs in the Chrome you already
                use, so sites see you — not a bot from a server farm — and your sessions, pages and files never
                leave your computer.
              </p>
            </div>
            <ul className="lp-checklist">
              <li>
                <strong>Your files stay local.</strong> Saved pages and documents go straight to your Downloads
                folder. We never see them.
              </li>
              <li>
                <strong>No tracking.</strong> No ads, no selling data, no tracking of your browsing.
              </li>
              <li>
                <strong>Account is optional.</strong> Pair only if you want backups and email notices. Restored
                workflows always arrive unapproved.
              </li>
              <li>
                <strong>Two-factor sign-in.</strong> Accounts support authenticator apps and backup codes.
              </li>
            </ul>
          </div>
        </section>

        <section id="faq" className="lp-section lp-section--alt">
          <div className="lp-container lp-narrow">
            <p className="lp-eyebrow">FAQ</p>
            <h2>Questions, answered</h2>
            <div className="lp-faq">
              {FAQ.map((item) => (
                <details key={item.q}>
                  <summary>{item.q}</summary>
                  <p>{item.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="lp-section">
          <div className="lp-container">
            <div className="lp-cta">
              <h2>Hand off the chores you do every month</h2>
              <p>Create an account now and be ready when the extension lands in the Chrome Web Store.</p>
              <div className="lp-hero__actions lp-hero__actions--center">
                <Link to={href.signup} className="lp-btn lp-btn--light lp-btn--lg">
                  Create your account
                </Link>
                <Link to={href.signin} className="lp-btn lp-btn--outline-light lp-btn--lg">
                  Sign in
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-footer">
        <div className="lp-container lp-footer__inner">
          <div>
            <Logo />
            <p className="lp-footer__tag">Scheduled, read-only browser chores in your own Chrome.</p>
          </div>
          <nav className="lp-footer__links" aria-label="Footer">
            <Link to={href.legalPrivacy}>Privacy</Link>
            <Link to={href.legalTerms}>Terms</Link>
            <Link to={href.legalSubprocessors}>Subprocessors</Link>
            <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
              GitHub
            </a>
          </nav>
        </div>
        <div className="lp-container">
          <p className="lp-footer__copy">© {new Date().getFullYear()} WebChores</p>
        </div>
      </footer>
    </div>
  )
}
