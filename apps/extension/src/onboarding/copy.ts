/**
 * The onboarding copy (task 1.1 of add-onboarding, design.md decisions 1–5).
 *
 * ONE static const, bundled with the build: the guide cards (task 2.1) take
 * every word from here. Nothing is fetched and nothing on these cards is
 * SENT anywhere — no remote content, no analytics, no telemetry, no network
 * call in the guide at all (Web Store rule: the extension ships its own
 * logic). Design.md decisions 2–4 pin the wording:
 *
 * - The profile advice is a QUESTION, not a detector: the extension cannot
 *   tell which Chrome profile it runs in and stores nothing about the answer.
 * - The expectations line is chosen by trigger frequency ONLY (task 2.2 does
 *   the choosing): sub-weekly crons get the hands-free line, monthly or
 *   rarer the sign-in-once line — and the bank line is ALWAYS appended,
 *   because the extension does not guess the site type.
 * - The single-session note keeps the three facts of the existing
 *   approval-logic.ts `earlyCheckOnboardingLine`: the early check opens the
 *   site, single-session sites can end the user's session elsewhere, and
 *   the switch beside it turns it off.
 *
 * Claims discipline: every line is TRUE of THIS build (docs/store/
 * listing.md) — read-only jobs, the user's own computer, nothing runs on our
 * servers, one approved site at a time, files land in Downloads, the
 * extension never sees credentials. Each key below gets a row in
 * docs/store/claims-audit.md (task 3.1) pointing at the code that makes it
 * true; a later test asserts every key appears there, so new copy cannot
 * ship unaudited.
 */

export const onboardingCopy = {
  /** The guide frame: first-run title, the four card headings, navigation labels. */
  guide: {
    title: 'Before your first workflow',
    intro: {
      title: 'What it does and does not do',
      readOnly:
        'It runs small, read-only jobs: open a page, check something is there, save a file. Websites are only read, never changed.',
      noPasswordsSeen:
        'It never sees, stores or types your passwords. You sign in yourself, in your own window.',
      asksYouToSignIn:
        'When a job lands on a sign-in page it pauses and asks you to sign in, then continues where it stopped.',
    },
    whenItRuns: {
      title: 'When it runs',
      onlyWhileOn:
        'Jobs run only while your computer and Chrome are on, in a window of their own. Close Chrome and the work pauses.',
      catchesUp:
        'A job that comes due while your computer is off is not an error. It runs when you are back.',
      awaySummary:
        'The panel keeps a "While your computer was off" summary so you can see what happened.',
    },
    /** The profile card's heading; the question and both answers live in `profile` below. */
    profile: {
      title: 'Which Chrome profile',
    },
    /** The first-site card's heading; the button and helper text live in `firstSite` below. */
    firstSite: {
      title: 'Allow your first site',
    },
    skipLabel: 'Skip',
    nextLabel: 'Next',
    finishLabel: 'Done',
    /** The heading when the guide is re-opened from Help (decision 4). */
    reopenTitle: 'The guide from your first open',
  },

  /** The profile question and both answers (decision 2: a question, not a detector). */
  profile: {
    question: 'Do you share this computer, or work by hand in the same portal while jobs run?',
    dedicatedAnswer:
      'A separate Chrome profile for the jobs keeps your own browsing and sign-ins apart. The costs:',
    costInstallAgain: 'You install this extension again in that profile.',
    costSignInAgain: 'You sign in to every site again there.',
    costKeepWindowOpen: 'A window of that profile stays open while jobs run.',
    costSingleSession:
      'On sites that allow only one signed-in session at a time, a running job can end your own session in another window.',
    howToLinkLabel: 'How to create a separate profile (Chrome Help)',
    howToUrl: 'https://support.google.com/chrome/answer/2364827',
    normalAnswer: 'Your normal profile is fine; runs use their own window.',
  },

  /**
   * The sign-in expectations (decision 3, shown by the schedule view in task
   * 2.2): `subweekly` for a trigger that fires more than once a week,
   * `monthly` otherwise — and `bank` is ALWAYS appended. The extension does
   * not guess the site type.
   */
  expectations: {
    subweekly: 'Daily or weekly: jobs are hands-free most of the time on sites that keep you signed in.',
    monthly: 'Monthly or less often: sign in once, then the runs are automatic.',
    bank: 'Short-session sites such as banks ask you to sign in every time.',
  },

  /**
   * The approval-screen note (decision 4: once per workflow, next to the
   * early-check switch). Modeled on approval-logic.ts
   * `earlyCheckOnboardingLine` and keeps its three facts: the early check
   * opens the site before runs, single-session sites can end the user's
   * session in another tab, and the switch beside it turns it off.
   */
  singleSessionNote:
    'Before a run, the early check opens the site once to see that you are still signed in. On a site that allows only one sign-in at a time, this can sign you out in another tab. Switch the check off here if that happens.',

  /**
   * The card write refusals link to (task 2.4): what version 1 can do, one
   * key per claim (decision 5). Every line is true of this build — see the
   * listing's "How it works" section.
   */
  whatVersion1CanDo: {
    title: 'What version 1 can do',
    readsAndDownloads: 'It reads pages and saves files to your Downloads folder.',
    neverWrites:
      'It cannot change anything on a site: no clicks that submit, buy or delete, and it never sends data to a site.',
    oneSiteAtATime:
      'It works on the one site (or sites) a workflow names, approved one workflow at a time — never all-sites access.',
    asksYouToSignIn:
      'It asks you to sign in when a run needs it, and never sees or types your password.',
    nothingOnServers:
      'Nothing runs on our servers. Jobs run on your computer, in your Chrome, only while your computer is on.',
  },

  /**
   * The first-site card's action (task 2.1 reuses the recorder-style
   * hostname + grant flow — RecordSection.tsx's helper text is the model).
   */
  firstSite: {
    buttonLabel: 'Allow on this site',
    helperText: 'Chrome will ask for access to the site; nothing runs until you approve a workflow for it.',
  },

  /**
   * add-guided-builder (the flow-teaching lines): a new user creates their
   * first workflow through the GUIDED session — every step
   * starts with pointing at an element on the page, and the inspect
   * view as the developers' path. Every line is true of this build: the
   * session makes one step at a time and the user confirms each one
   * (builder/session.ts), and the draft is cold-replay-tested before the
   * approval hand-off (draft-ready). Appended LAST on purpose: the
   * claims-audit rows (OB1…OBn) mirror this tree in declaration order.
   */
  createFlow: {
    title: 'How you create a workflow',
    guided:
      'You point at one element after another on the live page and describe what should happen with each. You confirm every step, and the finished draft is tested before you approve it.',
    showYou:
      'You describe it in your own words, and the AI makes one step on that element. WebChores does not press buttons that clearly pay, like “Pay now”.',
    inspect:
      'The inspect view shows a workflow\'s steps in full detail — it is there for developers. You do not need it to build your first workflow.',
  },

  /**
   * The one card of a first run (add-ai-led-building 3.4): at most 40 words;
   * everything else about limits is in Help (the guide above).
   */
  firstRun: {
    title: 'Welcome to WebChores',
    body: 'Show a chore on a website once, and WebChores repeats it. It never sees your passwords. It works only while your computer and Chrome are on.',
    /** The store build cannot record or build a workflow: it only adds them from a file. */
    storeBody: 'Add a workflow from a file, check what it does, and WebChores repeats it. It never sees your passwords. It works only while your computer and Chrome are on.',
    buttonLabel: 'Get started',
  },

  /**
   * Help about building when the AI leads (add-ai-led-building 8.3): shown
   * only while that way of building is switched on.
   */
  ledFlow: {
    title: 'How you create a workflow',
    leads: 'You say what you want in one sentence, and the AI does the steps on the page by itself. It can send, change or delete things there, and it asks you before anything it recognises as a payment. “Stop” stops it at any time, and “Undo” takes the last step out of the workflow.',
    sent: 'While you build or fix a workflow, your words and the text of the pages you work on are sent to the AI. What is typed into fields is hidden.',
    tested: 'The finished workflow is tested, and nothing runs on its own until you approve it.',
  },
} as const

/** The copy's shape — the claims-audit enumeration (task 3.1) walks this type. */
export type OnboardingCopy = typeof onboardingCopy
