# assisted-job-apply

A **human-in-the-loop** assistant that helps you search LinkedIn Jobs and fill in **Easy Apply**
applications with your own data — then **pauses and waits for your explicit approval before it
ever submits anything**. It drives a real browser with [Playwright](https://playwright.dev),
triages postings against your profile, drafts cover letters, and keeps a local SQLite record of
everything.

> ⚠️ **Disclaimer** — This automates **your own** LinkedIn account using your own session.
> Automated access may conflict with LinkedIn's User Agreement and could lead to account
> restrictions. Use it responsibly, at a modest volume, and entirely at your own risk. It is a
> personal productivity aid, not a mass-application bot. No submission ever happens without you
> approving it first.

---

## Contents

- [What it does](#what-it-does) — the pitch, and what it deliberately won't do
- [How it works](#how-it-works) — the pipeline, end to end
- [Adapters](#adapters) — the job portals it can drive
- [Repository layout](#repository-layout) — what every file is
- [Prerequisites](#prerequisites)
- [Setup](#setup) — install, your profile, your CV, your searches, the database
- [Usage](#usage) — login → search → triage → prepare → apply
  - [The approval protocol](#the-approval-protocol) — how the driver pauses for you
- [Dashboard (web UI)](#dashboard-web-ui) — local view over your applications
- [Configuration](#configuration) — `config/profile.json` and `config/search.json`
- [Database](#database) — the SQLite record and its CLI
- [Customization](#customization) — tuning it to your own search
- [Limitations & troubleshooting](#limitations--troubleshooting)
- [Changelog](#changelog)
- [License](#license)

---

## What it does

- 🔐 **Log in once** in a real browser; the session is reused so your password is never stored or scripted.
- 🔎 **Search** LinkedIn Jobs (remote, date-posted, location filters) and scrape the result cards.
- 🗃️ **Store** every job in a portal-agnostic **SQLite** database (dedup, status tracking).
- 🔬 **Triage** each posting: full description, Easy-Apply vs. external, open/closed, already-applied, salary hints.
- ✍️ **Prepare** a tailored cover letter, and the right document to attach: your **CV**, or a
  **Résumé** created on demand (shorter, US-style, tailored to the role) when a form asks for one.
- ✅ **Apply** through the multi-step Easy Apply form — filling contact info, screening questions,
  compliance attestations, selecting the right resume, uploading a cover letter — then **stopping at
  the review page for your approval**.
- 🏢 **External ATS portals** (BambooHR, Teamtailor, Bizneo, Workable, Workday, Greenhouse, Viterbit, Ashby, TalentClue, Connexys, Deel and Lever today) have
  their own *apply adapters* that fill the company form and pause for you to review and submit — same
  never-auto-submit rule. See [Adapters](#adapters).

## How it works

```
config/search.json ─▶ linkedin/search.js ─▶ ingest_search.py ─▶ [ SQLite: found ]
                                                                        │
                                                     linkedin/job-detail.js (triage)
                                                                        │  (you decide fit)
                                                                        ▼
              templates/ ▶ common/md-to-pdf.js ◀─ cover letter / CV / résumé ─ [ prepared ]
                                                                        │
                              linkedin/easyapply.js  ·OR·  <site>/apply.js (headed)
                                                        fills every step … then PAUSES
                                                                        │
                                          you review screenshot ▶ create APPROVE / ABORT / CLOSE
                                                                        │
                                                                 [ applied ] ─▶ SQLite
```

The apply driver **never clicks the final Submit on its own**. It fills the form, screenshots the
review page, writes `output/<jobId>/state.json`, and polls for a signal file you create.

## Adapters

Scripts are organized as per-site **adapters** (`scripts/<site>/`) over shared `scripts/common/`
utilities. LinkedIn drives the whole pipeline; external ATS portals are reached through the
"Apply on company website" link found during triage, so they implement **apply only**. Every
adapter obeys the same contract: fill from `answers.json`, never invent data, verify each field,
screenshot, and **stop before submit**.

| Portal | Capabilities | Run it |
|---|---|---|
| **LinkedIn** | session · search · triage · apply | `npm run login` · `search` · `detail` · `apply` |
| **BambooHR** | apply | `npm run apply:bamboohr -- --url <careers-url> --id <dbId>` |
| **Teamtailor** | apply | `npm run apply:teamtailor -- --url <careers-url> --id <dbId>` |
| **Bizneo** | apply | `npm run apply:bizneo -- --url <careers-url> --id <dbId>` |
| **Workable** | apply | `npm run apply:workable -- --url <careers-url> --id <dbId>` |
| **Greenhouse** | apply | `npm run apply:greenhouse -- --url <apply-url> --id <dbId>` |
| **Viterbit** | apply | `npm run apply:viterbit -- --url <apply-url> --id <dbId>` |
| **Ashby** | apply | `npm run apply:ashby -- --url <apply-url> --id <dbId>` |
| **TalentClue** | apply | `npm run apply:talentclue -- --url <job-or-apply-url> --id <dbId>` |
| **Connexys** | apply | `npm run apply:connexys -- --url <job-or-apply-url> --id <dbId>` |
| **Deel** | apply | `npm run apply:deel -- --url <careers-or-apply-url> --id <dbId>` |
| **Lever** | apply | `npm run apply:lever -- --url <job-or-apply-url> --id <dbId>` |
| **Workday** | session (per tenant) · apply | `npm run login:workday -- --tenant <tenant-url>`, then `npm run apply:workday -- --url <job-url> --id <dbId>` |

Worth knowing before you use one:

- **Workday needs an account**, unlike the others, and it is **per tenant** — an account with one
  employer does not work for another, so each gets its own `.auth/workday-<tenant>-state.json`.
  It also keeps your résumé on the *candidate profile* rather than the application, so re-running
  appends duplicates; the adapter skips re-uploading a file it already finds attached.
- **BambooHR** leaves Address/ZIP to you and has a reCAPTCHA you solve before submitting.
- **Teamtailor** hides a cookie wall in front of the form and opens the application as an in-page
  overlay; its dropdowns reject a forced value and will block the submit if faked, and its salary
  slider only shows a value that arrived through real key events. Many companies serve it from
  their own domain (`careers.<company>.com`), recognisable by its `teamtailor-cdn` assets.
- **Bizneo** is a public form (no login). Its Country/City are select2 widgets — City is a *remote
  autocomplete*, and setting the native value never fires the country→city cascade — and the dates
  use a JS datepicker, so the adapter drives all three through their real UI, not raw values. It
  also supports `--dryRun` (headless, no human gate) to validate a fill end to end.
- **Workable** is a public form (no login). Its "Salary expectations" is a *formatted-number* field
  (takes a plain integer — `65000` renders as `65.000`), the phone is an intl-tel-input widget, and
  the "Resume" upload genuinely asks for a résumé, so it gets a tailored one rather than the full CV.
  Also supports `--dryRun`. Its **Submit is gated by a Cloudflare Turnstile** — see the next note.
- **Greenhouse** is a public form (no login). The application lives **inside an iframe** on the company
  careers page (e.g. `careers.<company>.com/…/apply/?gh_jid=<id>`, pointing at Greenhouse's board —
  Fever's is the EU board), so the adapter finds that frame and fills inside it. Its select questions
  are **react-select comboboxes** (the chosen value shows in a `.select__single-value`, not the input),
  the privacy authorization is a required single-option combobox, and the "Country" field is the phone
  widget's dial-code selector. The "Resume/CV" slot takes the full CV; the cover letter is optional and
  left blank. Supports `--dryRun`. Its **Submit is gated by an invisible reCAPTCHA Enterprise** — see the
  next note.
- **Viterbit** is a Spanish ATS that runs on the company's *own* careers domain (e.g.
  `talento.between.tech`) — the "Hiring with Viterbit" footer is the only reliable tell. Public form, no
  login, at the `/apply/` sub-path of the job page. Two things make it unlike the others: **Cloudflare
  challenges the page load rather than the submit**, so the adapter runs a real headed browser by default
  and there is no headless dry run; and its **radio questions arrive pre-checked on the first option**, so
  an unanswered radio still submits an answer — the adapter sets every radio explicitly and reports any it
  could not match along with the value the site would have sent. City is an AJAX-backed select2 with no
  static options. Supports `--dryRun` (still opens a window; it just skips the review pause).
- **Ashby** is a lean public form (no login) at `jobs.ashbyhq.com/<org>/<jobId>/application`; a
  company-hosted board (`<company>.com/careers?ashby_jid=<uuid>`) renders the same form inline and the
  adapter finds it either way. Standard fields have stable ids (note **Full Name** is one field, not
  first/last); custom questions are per-posting UUIDs matched by label wording. Two traps: the page has
  **two file inputs** — the first is an "Autofill from resume" widget whose parser *rewrites the fields
  you just filled*, so the résumé must be attached to `#_systemfield_resume` by id — and its **Yes/No
  questions are toggles, not radio groups**, so clicking the already-selected option *unsets* it. That
  last one bites humans, not scripts: clicking "Yes" to confirm a prefilled answer clears it and Submit
  fails with "Missing entry for required field", so the adapter tells you to check the highlight rather
  than click it. Submit is gated by an invisible reCAPTCHA — see the next note. Supports `--dryRun`.
- **TalentClue** is a public **Drupal 7** form (no login) reached from the job page's "Inscríbete" link;
  the adapter takes either URL. Everything unusual about it comes from its widgets: **every dropdown is a
  hidden `<select>` wrapped by jQuery Chosen**, so it is driven through jQuery rather than `selectOption`,
  and **País and Formación are hierarchical (SHS)** — picking "España" or "Ciclo Formativo Superior" spawns
  a second dropdown (provincia / familia profesional) whose value is the one actually submitted, so
  `country_sub` and `degree_sub` belong in `answers.json`. The **phone field rejects separators**
  (`+34 600 123 456` fails, `+34600123456` is fine), the CV upload is AJAX and is only done when its
  hidden `fid` stops being `0`, and
  submit is gated by a **visible reCAPTCHA v2 checkbox** you tick. It also requires an **ID document number
  and date of birth**: leave them out of `answers.json` and they are reported as pending for you to type at
  the review gate. Supports `--dryRun`.
- **Connexys** is a Salesforce-native ATS (Bullhorn) behind an **Angular careers SPA**, usually reached
  through an `easyapply.jobs` redirector; adverts syndicated from it carry the Dutch headings
  *Functie-eisen* / *Arbeidsvoorwaarden* / *Bedrijfsomschrijving*. Two things to know: its **CV upload
  parses the CV and overwrites the name/e-mail/phone fields a few seconds later**, so the adapter
  uploads first and then fills over the parser's guesses (it truncated a two-surname Spanish name), and
  **most fields in the DOM are the recruiter's own hidden back-office fields** — including "Origine"
  and "Plateforme", which look like source-tracking you should answer but are not yours to set. Only
  visible fields are touched. Supports `--dryRun`.
- **Deel** ("Hire with Deel") is Deel's own ATS at `jobs.deel.com`, used for Deel's roles and by employers
  hiring through Deel. LinkedIn's link for a Deel role opens `www.deel.com/careers/job/?ats_id=…`, whose ids
  are Ashby ids, but the form is **not** an Ashby form; the adapter takes either URL. Posting questions are
  matched by their wording or uuid, dropdowns are searchable lists whose long options load as you scroll
  (the dial code filters on "Spain"/"ES", not "+34"), and an optional **Talent Pool** box is left for you.
  A screening entry with `"value": null` and a `verify` note hands a question to you with its evidence.
  Supports `--dryRun`.

- **Some portals gate the final Submit with an anti-bot challenge** (Cloudflare Turnstile, hCaptcha,
  reCAPTCHA) that rejects Playwright's bundled Chromium by its automation fingerprint, so the "Verify
  you are human" checkbox fails no matter how you click it. The fix is to make the driven browser
  trustworthy: the **Workable** and **Greenhouse** adapters strip the automation tells at launch and accept
  **`--channel msedge`** (or `chrome`) to drive a real installed browser, which clears the challenge —
  the same fix ports to any other adapter when a portal needs it. If a hardened challenge still blocks,
  just finish that one submit in your own everyday browser (nothing is lost for a no-login form). First
  hit on Workable (Turnstile); Greenhouse and Ashby use an invisible reCAPTCHA; assume any portal can do
  it. Ashby is the strictest seen so far: a Submit attempt from headless bundled Chromium is answered
  with "flagged as possible spam" and the form is replaced outright, so real Edge headed is the only way
  a submit gets through there.
- Most portals ship a `probe-fields.js` — read-only reconnaissance that enumerates a form and its
  screening questions so a job's `answers.json` can be written against what the page really is.

[scripts/README.md](scripts/README.md) has the capability matrix, the adapter contract, and the
full per-site quirk list — read it before adding a portal.

## Repository layout

| Path | What it is |
|------|-----------|
| `scripts/linkedin/login.js` | One-time manual login; saves the session to `.auth/`. |
| `scripts/linkedin/verify.js` | Sanity-check that the saved session still works. |
| `scripts/linkedin/search.js` | Scrape one job search into JSON. |
| `scripts/linkedin/job-detail.js` | Fetch one job's full detail for triage. |
| `scripts/linkedin/easyapply.js` | Fill an Easy Apply form and pause for approval. |
| `scripts/linkedin/closed-notice.js` | The wordings LinkedIn uses for a closed posting, shared by the two scripts above. |
| `scripts/bamboohr/apply.js` | Fill a BambooHR external form and pause for you to submit. |
| `scripts/teamtailor/apply.js` | Fill a Teamtailor external form and pause for you to submit. |
| `scripts/bizneo/apply.js` | Fill a Bizneo external form and pause for you to submit. |
| `scripts/workable/apply.js` | Fill a Workable external form and pause for you to submit. |
| `scripts/greenhouse/apply.js` | Fill a Greenhouse external form and pause for you to submit. |
| `scripts/viterbit/apply.js` | Fill a Viterbit external form and pause for you to submit. |
| `scripts/ashby/apply.js` | Fill an Ashby external form and pause for you to submit. |
| `scripts/talentclue/apply.js` | Fill a TalentClue external form and pause for you to submit. |
| `scripts/connexys/apply.js` | Fill a Connexys external form and pause for you to submit. |
| `scripts/deel/apply.js` | Fill a Deel ("Hire with Deel") external form and pause for you to submit. |
| `scripts/lever/apply.js` | Fill a Lever external form and pause for you to submit. |
| `scripts/workday/login.js` · `verify.js` | Per-tenant Workday candidate session → `.auth/`. |
| `scripts/workday/apply.js` | Walk Workday's 5-step wizard and stop at Review. |
| `scripts/<site>/probe-fields.js` | Read-only recon of a form, to build its `answers.json`. |
| `scripts/common/md-to-pdf.js` | Render a Markdown CV/résumé/letter to PDF (via Chromium + `templates/`). |
| `scripts/common/md-to-text.js` | Flatten a Markdown letter to prose for a cover-letter textarea. |
| `templates/` | HTML + CSS for the rendered PDFs (`cv.html`, `resume.html`, `letter.html`) — all styling lives here, plus how and when to use each document. |
| `scripts/common/classify-doc-field.js` | Classify an upload field as asking for a CV vs a Résumé. |
| `scripts/README.md` | Script layout, capability matrix, and the per-site adapter contract. |
| `db/jobs_db.py` | SQLite data layer + CLI. |
| `db/ingest_search.py` | Load search JSON into the database. |
| `web/app.py` | Local web **dashboard** over the database (stdlib only). |
| `config/search.json` | Your searches + filters (committed example). |
| `config/profile.example.json` | Template for your answers → copy to `config/profile.json`. |
| `assets/` · `output/` · `data/` | Personal files — **git-ignored**; each has a README describing its contents. |
| `.auth/` | Your LinkedIn session token — **git-ignored, secret**. |
| `docs/ARCHITECTURE.md` | Deeper design notes. |

## Prerequisites

- **Node.js 18+** and **Python 3.10+**
- A LinkedIn account

## Setup

```bash
# 1. Install dependencies
npm install
npx playwright install chromium        # download the browser Playwright drives

# 2. Your answers
cp config/profile.example.json config/profile.json
#   edit config/profile.json — name, email, phone, city, links, experience, work auth, salary…

# 3. Your CV (see assets/README.md for the expected files)
#   put CV.pdf (ATS-friendly) and optionally CV.md into assets/
#   and point config/profile.json → default_cv_pdf at it

# 4. Your searches
#   edit config/search.json (keywords, location, geoId, remote, date range)

# 5. Create the database
python db/jobs_db.py init
```

> Python note: the DB layer is **standard-library only** (`sqlite3`) — no `pip install` needed.
> A virtualenv is optional; if you use one, create it with `python -m venv .venv`.

## Usage

Run everything **from the project root** (so Node resolves `node_modules`).

**1. Log in (once):**
```bash
node scripts/linkedin/login.js
# a browser opens — log in manually (incl. 2FA). The session saves to .auth/linkedin-state.json.
node scripts/linkedin/verify.js        # optional: confirm it works
```

**2. Search and store:**
```bash
node scripts/linkedin/search.js --keywords ".NET AI Engineer" \
     --location "Spain" --geoId 105646813 --tpr r604800 --remote --max 25 \
     --out search.json
python db/ingest_search.py --file search.json --tag ".NET + AI/RAG"
```
- `--tpr` = date posted: `r86400` (24h), `r604800` (past week).
- `--geoId` = LinkedIn's location id. Find it by running a Jobs search in your browser and copying
  the `geoId=` value from the URL (e.g. Spain = `105646813`).
- Add `--headed` to watch the browser; omit for headless.
- Jobs already in the database are left as they are (listed under `existing` in the summary), so
  re-running a search never resets an applied or skipped job back to `found`.

**3. Triage a job:**
```bash
node scripts/linkedin/job-detail.js --id <linkedinJobId>
# returns description, apply_type (easy_apply | external | closed | already_applied),
# external_url when the apply control is a link, LinkedIn's salary band, applicant count, salary hint…
```
Decide fit, then record it, e.g.:
```bash
python db/jobs_db.py set-status --id <dbId> --status skipped --notes "below salary floor"
```

**4. Prepare artifacts** — for the form you actually see. Run step 5 first: the driver **holds
the page** (status `needs_input`) when the form has a cover-letter slot and no letter was supplied,
or asks for a document you haven't prepared, so nothing is written in advance and nothing generic
is sent. Every cover letter is written for that position: write `output/<dbId>/Cover letter.md`,
then put its text in `answers.json` → `cover_letter` for a text box, or render it for an upload:
```bash
node scripts/common/md-to-pdf.js --in "output/<dbId>/Cover letter.md" --out "output/<dbId>/Cover letter.pdf"
```
Write only the letter itself — the letterhead (name, contacts, date) is generated from
`config/profile.json`, and the template is picked from the filename.

The **form** decides which document to attach, not the job description: the company configured
the form, so its upload slot is the real ask. A **CV** slot ("CV", "Currículum") gets your CV.
A **Résumé** slot gets a shorter, role-tailored `output/<dbId>/resume.md` (condensed from your CV),
rendered the same way to `resume.pdf` (add `--role "…"` to tailor its title line); point
`answers.json` → `resume_upload` at that PDF.
If it asks for a **presentation letter** instead of a cover letter, render the reusable
`assets/presentation-letter.md`. See [templates/README.md](templates/README.md) for which document
to use when, and [scripts/README.md](scripts/README.md) for the adapter contract.

**5. Apply (human-gated):**
```bash
node scripts/linkedin/easyapply.js --id <linkedinJobId> \
     --answers "output/<dbId>/answers.json" --signalDir "output/<dbId>"
```
It opens a **visible** browser, fills every step, and stops at the review page. Watch it, check
`output/<dbId>/review.png`, then:
```bash
# approve and submit:
touch "output/<dbId>/APPROVE"
# or discard without submitting:
touch "output/<dbId>/ABORT"
```
On success it screenshots the confirmation. Record it:
```bash
python db/jobs_db.py set-status --id <dbId> --status applied --notes "…"
```

### The approval protocol
`linkedin/easyapply.js` writes `output/<jobId>/state.json` with a `status`:
- `ready_for_approval` — everything filled; waiting for you.
- `needs_input` — a required field it couldn't answer; complete it in the live browser, then `APPROVE`.
  Also used for a **document hold** (`needs_cover_letter`, `needs_resume` or `needs_cv` in the event
  log): prepare the letter or document, `ABORT`, and run the driver again.
- `applied` / `aborted` / `timeout` — terminal.

It polls for `APPROVE`/`ABORT` for `--timeoutMs` (default 15 min). See `output/README.md` for every artifact.

## Dashboard (web UI)

A small, local web view of the database — see every job at a glance, open its documents, filter, and
**track each application through the interview process**:

```bash
python web/app.py                 # then open http://127.0.0.1:8000
#   --port 8000   change the port
#   --host 127.0.0.1  bind address (keep it local — it serves your personal DB and docs)
```

- **Filter** by status, market (`search_tag`), country, source, or a role/company text search; the
  summary chips show live counts per status (click one to filter).
- **Documents** — direct links to each job's cover / presentation letters, any tailored CV, and an
  on-demand **Résumé** when one was created (a `.md` links its rendered `.pdf` when present); your
  base CV in `assets/` is linked in the header. Apply screenshots show up as 📎 evidence.
- **Track status** — an inline dropdown changes a job's status through the funnel:
  `found → prepared → applied → screening → call / technical / final interview → offer → accepted`,
  with `rejected` / `withdrawn` / `on-hold` as outcomes. Notes are editable inline. Changes write
  straight to `data/jobs.db` (same validation as the CLI), so the dashboard and `jobs_db.py` stay in
  sync. Stdlib only — no `pip install`, no build step.

## Configuration

- **`config/profile.json`** (from the example) — all the answers used to fill forms: identity,
  location, links, years of experience, work authorization, salary floor, languages, screening
  answers, and `compliance_defaults` (how conflict-of-interest / privacy-policy questions are
  answered by default). Git-ignored.
- **`config/search.json`** — a list of searches (`tag`, `keywords`) plus shared `defaults`
  (`remote`, `datePostedDays`, `maxPerSearch`, `locations` with `geoId`).

## Database

SQLite at `data/jobs.db`, managed by `db/jobs_db.py` (`init | upsert | get | list | set-status`).
Portal-agnostic schema so other job boards can be added later. Full schema + CLI in `data/README.md`.

## Customization

- **Form field matching** lives in `scripts/linkedin/easyapply.js` as a `RULES` array (label
  regex → answer key). Add rules for questions specific to your field.
- **Adding a job board** — scripts are organized as per-site *adapters* (`scripts/<site>/`) over
  shared `scripts/common/` utilities. See [Adapters](#adapters) for what exists today and
  [scripts/README.md](scripts/README.md) for the layout, capability matrix, and adapter contract;
  `scripts/teamtailor/` is a compact worked example (probe + apply, no session).
- **Compliance defaults** (all conflict questions → "No", accept policy, "found via LinkedIn",
  never auto-follow the company) are applied automatically and shown on the review screen before you approve.
- **Headed vs. headless**: search/detail default to headless; the apply driver is headed so you can watch.

## Limitations & troubleshooting

- LinkedIn's logged-in DOM is **heavily obfuscated** (hashed class names). The scripts rely on
  accessible labels/roles and stable text anchors, but LinkedIn changes its UI often — if a
  selector breaks, the diagnostic pattern in `docs/ARCHITECTURE.md` shows how to inspect and fix it.
- **External application sites** — [supported portals](#adapters) have an *apply adapter* under
  `scripts/<site>/` (BambooHR, Teamtailor, Bizneo, Workable, Workday, Greenhouse, Viterbit, Ashby, TalentClue, Connexys, Deel, Lever). Anything else (Factorial, …) is
  logged for you to complete manually. Adapters fill the form and pause — you review and submit (never
  auto-submitted).
- **"Verify you are human" fails at submit** — a Cloudflare Turnstile / reCAPTCHA (or similar) is rejecting
  the automated browser. Re-run an adapter that supports it (Workable, Greenhouse today) with **`--channel
  msedge`** (or `chrome`) to drive a real installed browser; if it still blocks, finish that submit in your
  own everyday browser. See [Adapters](#adapters).
- **The form never appears at all, just "Verificación de seguridad en curso"** — the same challenge, but
  guarding the *page load* (Viterbit does this). No headless browser clears it; the adapter already runs
  real headed Edge, so if it still hangs, open the apply URL in your own browser and fill from the values
  in `output/<id>/answers.json`.
- If the LinkedIn session expires, re-run `linkedin/login.js`; for Workday, re-run
  `workday/login.js --tenant <tenant-url>` (`workday/verify.js` tells you whether it is still good).
- Run scripts from the project root; if you must run from elsewhere, set `NODE_PATH` to the project's `node_modules`.

## Changelog

Newest first. Entry format: `### YYYY-MM-DD — Specific title`, followed by its PR link where there
is one, then one bullet per notable change — not one per commit.

### 2026-12-16 — LinkedIn: "Not currently accepting applications" counts as closed

- **`job-detail.js` and `easyapply.js` recognise LinkedIn's second closed notice.** Both knew only "No longer accepting applications", so a posting marked "Not currently accepting applications" came back as `apply_type: "unknown"` and `closed: false`. The wordings now live in one place, `scripts/linkedin/closed-notice.js`.
- **The Easy Apply guard looks for the notice in the job header only**, the text before the description, so a description that says "not currently accepting applications from agencies" does not stop an open job.

### 2026-12-16 — Lever adapter; Ashby radio groups, dropdowns and phone

- **Lever supported** — `scripts/lever/apply.js`, the twelfth ATS, for `jobs.lever.co` and `jobs.eu.lever.co`. Lever parses the uploaded document and writes what it finds into the form, so the adapter uploads first, waits for the parser, then sets every field from `answers.json` and clears any it has no value for. The location is a typeahead whose suggestions name the country by ISO alpha-3 code, hence the new `country_iso3` key. Optional consents and pronouns are left to you, and a question with no entry is listed at the gate with its choices.
- **Ashby answers radio groups and fixed-list dropdowns**, and finds a phone question that has no standard id. Before this, the lookup for a radio question climbed out of the question's block and resolved to the form's first text input, Full Name. Lookups now stay inside the question. Required questions left blank are listed at the gate, and a résumé rendered under a custom file name is attached under that name.

### 2026-11-24 — Deel adapter

- **Deel supported** — `scripts/deel/apply.js`, the eleventh ATS. Deel's own ATS ("Hire with Deel") serves a public Material UI form at `jobs.deel.com/<org>/job-details/<id>/application`. LinkedIn's link for Deel's own roles opens a `www.deel.com/careers/job/?ats_id=<uuid>` marketing page whose ids are **Ashby** ids, yet Ashby's hosted form for them is a 404 and the page carries none of Ashby's field ids, so the Ashby adapter cannot fill it. The new adapter rewrites either URL to the form, and `apply.py` routes any `deel.com` domain to it.
- **Questions are matched by uuid or wording, and the widget is detected per question.** Each posting question is a `[data-field-id]` block, answered from `answers.screening[]` by `question_id` or `label_contains` as a radio, single or multi-select, text or checkbox. A question with no entry, or with `"value": null` and a `verify` note, is listed at the gate with its choices and that note, which is how a question only the applicant can answer is handed over with its evidence.
- **Searchable dropdowns with lists that load as you scroll.** A value counts only once an option is clicked, and only a screenful of a long list exists in the page at a time. The dial-code list filters on the country name or ISO code but not on "+34", so the adapter types the country first and otherwise scrolls the list until the option appears; after the pick the field shows only "+34", which the check accepts.
- **The résumé slot's wording lives in the hidden file input's `aria-label`**, and it decides CV vs résumé as on every other portal. The "upload your resume to autofill" banner is never touched, and identity fields are re-checked after the upload.

### 2026-11-17 — Teamtailor: salary sliders and dropdowns without search text

- **Salary range sliders are filled, and the page shows the filled value.** A Teamtailor range question hides the real `<input type=range>` under a custom slider and refreshes its large displayed number only on a *trusted* change event. Filling the input changed what would be submitted but left the number at the 10 000 minimum, so the person at the gate saw the wrong figure. The adapter now steps the focused slider with arrow keys, and reports the value as filled only once the submitted value and the displayed number both match.
- **Dropdown options are matched by their text.** Some forms' dropdown menu items carry no `data-search-text`, so the English-level question was left unanswered. Options now match on `data-search-text`, then on their visible text, then on `data-value` against the radio's value. The `isChecked()` confirmation is unchanged.

### 2026-11-01 — Job detail reads the header and link-style apply controls; re-ingest is safe

- **`job-detail.js` reported closed postings as open.** The job header ("No longer accepting applications", the apply control, LinkedIn's salary band) renders after the description, and a fixed 3 s wait read the page too early. It now waits until the description heading and an apply/closed/applied marker are both present, and reads the header from the page body, since on some layouts the header sits outside `<main>`.
- **Link-style apply controls are recognised.** Many postings use an `<a>` ("Apply on company website", "Easy Apply to this job") rather than a `<button>`, and came back as `apply_type: "unknown"` — which looked like a broken posting but covered both Easy Apply and external sites. The first apply control before the description heading is now read whatever its tag, and an external link's `linkedin.com/safety/go/?url=…` wrapper is unwrapped into `external_url` without clicking anything.
- **New fields:** `salary_band` (LinkedIn's own band, e.g. `25K EUR/yr - 35K EUR/yr + Bonus`, which never appears in the description), `applicants` and a short `header` excerpt. The "see more" expander now clicks buttons inside `<main>` only, because links labelled "more" navigate away.
- **`db/ingest_search.py` no longer touches jobs that are already in the database.** It wrote `status: "found"` for every item, so re-ingesting a card that came back in a later search reset an applied or skipped job to `found` and overwrote its search tag. Existing jobs are now skipped and listed under `existing` in the summary.

### 2026-10-13 — Easy Apply: position-specific letters, the document the form asks for ([#16](https://github.com/davamix/assisted-job-apply/pull/16))

- **LinkedIn pre-fills the cover-letter box with your previous application's letter**, addressed to that other company. The driver only filled *empty* boxes, so it kept the stale letter. Now any prefill is replaced by `answers.cover_letter`; with no letter supplied, the box is cleared and the page is **held** (`needs_cover_letter`), even when the slot is optional, so every letter is written for the position at hand. The same hold applies to a cover-letter *upload* slot.
- **The document sent is the one the form asks for.** A "Resume" slot with no résumé prepared used to log `needs_resume` and carry on, and LinkedIn auto-selects the most recently used file, so the CV went out in its place. A CV slot where the CV can't be confirmed as selected is now held too (`needs_cv`), since the latest upload may be a résumé tailored for another posting. The form label decides, never the job description. Holds are skipped on the final review page, which only summarises earlier choices.
- **New answer keys:** `gender`, for forms that make it a required field (only from `answers.json`, never inferred), and `currency`, for the currency picker next to a salary field.

### 2026-09-27 — LinkedIn search: new results layout

- **`linkedin/search.js` reads LinkedIn's new job-search page.** `/jobs/search/` now redirects to `/jobs/search-results/`, where the old card hooks (`li[data-occludable-job-id]`, `.job-card-container`) no longer exist, so every search returned an empty array **with exit code 0** — check the card count, not the exit status. Cards are now `div[role=button][componentkey="job-card-component-ref-<jobId>"]` with no `/jobs/view/` links; the job id comes from that attribute, and title / company / location from the card's `<p>`s in order (the title's screen-reader prefix/suffix, `Selected, …` and `… (Verified job)`, is stripped). The filters and `--start` pagination survive the redirect. The old layout is kept as a fallback.
- **Cards are collected while scrolling**, not once at the end, since the results column is lazily rendered.

### 2026-09-05 — Connexys adapter

- **Connexys supported** — `scripts/connexys/apply.js`, the tenth ATS. Connexys is a Salesforce-native ATS (Bullhorn) whose careers site is an **Angular SPA** on the customer's own domain (`/job/<18-char Salesforce id>/apply`), reached from LinkedIn through an `easyapply.jobs/r/<token>` redirector. Its Dutch origin leaks into syndicated adverts as the headings *Functie-eisen* / *Arbeidsvoorwaarden* / *Bedrijfsomschrijving*, which is a usable tell before the form is ever opened. `networkidle` never fires on the page, so navigation waits on `domcontentloaded` and polls for a field.
- **The CV upload parses the CV and overwrites the identity fields — so the fill order is forced.** The upload widget wraps a *cross-origin* Salesforce iframe (`…/apex/cxsrec__cxsApplyFormDocument?…parseCV=true`), so there is no `input[type=file]` in the page at all and the click has to be caught with Playwright's `filechooser` event. About 5-6 s after the file lands, the parser writes its own guesses into first name / last name / e-mail / phone, clobbering anything already typed. The adapter therefore **uploads first, waits for the parse to settle, then fills the identity fields**, and reports any value it had to correct. That is not tidiness: on a Spanish two-surname name the parser dropped half of it (a "García Fernández" comes back as "Fernández"), so accepting the parse would have submitted a wrong legal name.
- **Most of the form's fields belong to the recruiter, not the applicant.** Connexys renders its back-office fields into the same form and only hides them with CSS — 7 of 15 on the first tenant seen. Two of them, **"Origine"** and **"Plateforme"**, read exactly like the standing *how did you hear about us → LinkedIn* answer, but they are the recruiter's internal source-tracking, pre-set from the referer; filling them would forge attribution. Every lookup goes through a visible-only label resolver, which also handles the selects carrying **no `name`** and positional `cxsField_<n>` ids.
- **`required` is not in the DOM — it is only in the rendered label.** Every field reports `required: false` while the page draws `*` markers on five of them. The filled-form screenshot, not the attribute, is what tells you which fields actually block submit; it is what confirmed that the deliberately-unanswered postcode and RQTH questions are optional.

### 2026-09-02 — TalentClue adapter

- **TalentClue supported** — `scripts/talentclue/apply.js` + `probe-fields.js`, the ninth ATS. A public, no-login **Drupal 7** form (`form_id` `cv_node_form`) at `<company>.talentclue.com/<lang>/node/add/cv/job/<jobId>/company/<companyId>/<token>`, linked as "Inscríbete" from the job page; the adapter accepts either URL. Field ids are stable Drupal ids, but the posting's open questions (`#edit-oq<N>-answer`) are numbered in the order the recruiter typed them, so they are matched by label wording like every other adapter's screening questions.
- **Every dropdown is a hidden `<select>` behind jQuery Chosen.** `selectOption` fails its actionability check, and forcing it would leave the visible control reading "- Escoge -" while skipping the `change` the page's own behaviours listen for. The adapter drives the native select through jQuery — `.val(v).trigger('change').trigger('chosen:updated')` — which sets the value, runs the dependent behaviours and repaints the widget together.
- **The hierarchical fields hide the value that actually gets submitted.** País and Formación are SHS widgets: the element carrying the form `name` is a *hidden text input* holding a taxonomy tid, the visible dropdown is a generated `-select-1` with no name, and picking a level-1 value spawns a level-2 (provincia; familia profesional) whose tid **replaces** it. An adapter that stopped at level 1 would submit a plausible-looking wrong term, so sub-values are supplied via `country_sub` / `degree_sub` and the hidden input is read back to confirm.
- **The screenshot caught a bug the EVENT log could not — and the error message then misdescribed it.** Every field reported filled and the phone still failed: TalentClue rejected the canonical `+34 600 123 456` inline, which would have blocked the submit. `inputValue()` said the field held exactly what was typed, because the complaint lived in a sibling error node — **reading the filled-form screenshot is the check that found it**. The message («debe ser numérico. Por ejemplo "0034678901234"») reads as *digits only*, so the first fix converted `+` → `00`. That was wider than necessary: the `+` is fine and the **separators** are what fail, as the first real submit showed when the applicant switched it back by hand. The adapter now strips separators and keeps the `+`. **An inline validation message is a hint about the rule, not the rule.**
- **A form can require personal data the profile deliberately does not hold.** This one demands an identity-document type + number and a date of birth. When `answers.identity_document` / `answers.birth_date` are absent, the adapter reports them as `pending` with an explicit "not invented" note and leaves them for the human at the review gate — the same rule the degree fields already follow.

### 2026-08-08 — Ashby adapter

- **Ashby supported** — `scripts/ashby/apply.js` + `probe-fields.js`. A lean public form (no login) at `jobs.ashbyhq.com/<org>/<jobId>/application`; a company-hosted board (`<company>.com/careers?ashby_jid=<uuid>`) renders the same form inline, so the adapter takes whichever frame holds `#_systemfield_name`. Identity by stable `_systemfield_*` ids — note **Full Name** is a single field, not first/last — and custom questions by per-posting UUID, matched on `label_contains` wording.
- **Two file inputs, and the first one is a trap.** Ashby puts an *"Autofill from resume"* widget above the form whose parser **rewrites the fields already filled**; the real slot is the second input, `#_systemfield_resume`. Taking `input[type=file]` first-match — which is correct on Workable's form — silently hands the résumé to the parser here, so the slot is addressed by id.
- **Yes/No questions are toggles, not radio groups** — clicking the already-selected option *unsets* it. This one bites the human, not the script: reviewing a filled form and clicking "Yes" to confirm it clears the answer, and Submit then fails with *"Missing entry for required field"* on a question that was filled correctly. Adapters can only report state, not intent, so any Yes/No answer now carries a verify note telling the reviewer to **check the highlight rather than click it**. It is the mirror image of Viterbit's pre-checked radios: there, leaving a control alone submits an answer never given; here, clicking one to confirm withdraws the answer given. Verification reads the button's `_active_` class, since the backing checkbox is unchecked for both "No" and "unanswered".
- **Invisible reCAPTCHA at submit, and the strictest seen so far** — a Submit attempt from headless bundled Chromium is answered with *"flagged as possible spam"* and the form is replaced outright, so field validation is unreachable headlessly. Anti-detection flags are always-on and `--channel msedge` is available; `--dryRun` fills headlessly and never submits.

### 2026-07-30 — Viterbit adapter

- **Viterbit supported** — `scripts/viterbit/apply.js`. A Spanish ATS that serves each customer on their own careers domain (the *"Hiring with Viterbit"* footer is the tell, not the hostname); public form, no login, at the `/apply/` sub-path of the job page. Symfony-named fields (`apply[…]`), identity by name, screening questions by `question_id` with label-wording fallback, city driven as an AJAX-backed select2 with no static options, and the upload's real prompt read from the `.form-group` label ("Curriculum" → CV) rather than Bootstrap's empty filename `<label>`.
- **Cloudflare gates the page load, not the submit** — a first for this project. Bundled Chromium fails it in either mode and even real Edge fails it *headless*, so the adapter defaults to `channel: 'msedge'` + `headless: false` and waits out the interstitial by polling the page title. `--dryRun` still opens a window; it only skips the review pause.
- **Radio questions arrive pre-checked on their first option**, so leaving one alone silently submits an answer the candidate never gave — the opposite of a blank text field. Every radio is now set explicitly from `answers.json`, and an unmatched one is reported in `pending` together with the value the site would have posted. `answers.screening[]` gained an optional `verify` note for answers a human should confirm on screen.

### 2026-07-18 — Greenhouse adapter ([#10](https://github.com/davamix/assisted-job-apply/pull/10))

- **Greenhouse supported** — `scripts/greenhouse/apply.js`. A public application form (no login) served **inside an iframe** on the company careers page (`careers.<company>.com/…/apply/?gh_jid=<id>`, pointing at a Greenhouse board — the EU board `job-boards.eu.greenhouse.io` in this case); the adapter locates that frame and fills inside it. Identity fields by stable id, custom questions by `question_<id>` (falling back to label wording), and select questions driven as **react-select comboboxes** — the chosen value renders in a `.select__single-value`, not the input, so that is where the fill is verified. The privacy authorization is a required single-option combobox; the "Country" field is the phone widget's dial-code selector. The "Resume/CV" slot takes the full CV and the optional cover letter is left blank. Ships `probe-fields.js` + `probe-selects.js` recon and supports `--dryRun`.
- **Submit gated by an invisible reCAPTCHA Enterprise** — no visible checkbox; it scores the browser when you click Submit. The adapter ships the anti-automation launch flags always-on and takes `--channel msedge`, same as Workable's Turnstile.

### 2026-07-17 — Workable adapter ([#9](https://github.com/davamix/assisted-job-apply/pull/9))

- **Workable supported** — `scripts/workable/apply.js`. A public application form (no login) reached via the LinkedIn "Apply on company website" link. Identity fields by name; custom questions (e.g. "Salary expectations", a formatted-number field) matched by label wording; intl-tel-input phone; visually-hidden `gdpr` consent. The "Resume" upload correctly attaches a tailored résumé, not the full CV. Supports `--dryRun`.
- **Bot-detection at submit, documented as cross-cutting** — some portals gate the final Submit with a Cloudflare Turnstile/hCaptcha/reCAPTCHA that rejects Playwright's bundled Chromium. The Workable adapter strips the automation tells at launch and accepts `--channel` (e.g. `msedge`) to drive a real installed browser (the pattern ports to the others); fallback is to finish that submit in your own browser.

### 2026-07-16 — Bizneo adapter ([#7](https://github.com/davamix/assisted-job-apply/pull/7))

- **Bizneo supported** — `scripts/bizneo/apply.js`. A public application form (no login) reached via the LinkedIn "Apply on company website" link.
- Country/City are **select2** widgets driven through their real UI: setting the native value never fires the country→city cascade, and City is a **remote autocomplete** with no static option list. The dates use a JS datepicker, and the visually-hidden consent checkbox needs `check({ force: true })`.
- Adds a `--dryRun` mode (headless, no human gate) to validate a fill end to end.

### 2026-07-15 — Workday adapter ([#4](https://github.com/davamix/assisted-job-apply/pull/4))

- **Workday supported** — `scripts/workday/`: `login.js` / `verify.js` for a **per-tenant** candidate session, `apply.js` to walk the 5-step wizard and stop at Review, `probe-fields.js` for recon. First portal needing an account.
- Workday keeps your **résumé on the candidate profile**, not the application, and the widget appends — re-running stacked duplicate CVs. The adapter now skips uploading a file it already finds attached.
- `login.js` and `verify.js` share one signed-in probe requiring **positive evidence**: an earlier version read "no Sign In button" as success and saved an anonymous session.

### 2026-07-15 — Teamtailor adapter ([#3](https://github.com/davamix/assisted-job-apply/pull/3))

- **Teamtailor supported** — `scripts/teamtailor/apply.js` + `probe-fields.js`. Handles the cookie wall, the in-page Stimulus form overlay, and Rails-named fields.
- Screening questions are matched on **question wording, not field index**, so a re-ordered posting fails loudly instead of filing the right answer under the wrong question.
- Every choice is confirmed with `isChecked()` before being reported as filled — two bugs shipped as *false successes* (an unticked consent box, an unset location) that would have blocked the submit.
- `common/md-to-text.js` added: letters are authored in Markdown, but a cover-letter textarea takes prose.

### 2026-07-15 — HTML templates for rendered documents ([#2](https://github.com/davamix/assisted-job-apply/pull/2))

- **All PDF styling now lives in [`templates/`](templates/)** (`cv.html`, `resume.html`, `letter.html`); `md-to-pdf.js` holds none. Edit the CSS there and re-render — no code change.
- **The letterhead is generated**, not authored: name, role, contacts and date come from `config/profile.json` at render time. Write documents *without* a name/contact header or you get it twice.
- **Presentation letters** (letters of introduction) added as a document type — reusable, kept at `assets/presentation-letter.md`, rendered through `letter.html`.
- Fixed: cover letters lost paragraph spacing and their signature line breaks in PDF; every `ASP.NET` / `VB.NET` on a CV rendered as a dead link (`.NET` is a real TLD); phone numbers split across lines.
- Documents produced before this keep their own headers and are left alone as historical records.

### 2026-07-14 — CV vs Résumé handling, per-site adapters ([#1](https://github.com/davamix/assisted-job-apply/pull/1))

- Upload fields are classified as **CV vs Résumé**; a Résumé is authored on demand (condensed from your CV, tailored to the role) and the CV is never substituted into a Résumé slot.
- `scripts/` reorganized into `common/` plus one folder per job portal; BambooHR apply adapter added.

### 2026-07-13 — Local web dashboard

- `web/app.py` serves a local dashboard over `data/jobs.db`: filter by status/market/country, move jobs through the status funnel, edit notes inline, and open each job's generated documents.

### 2026-07-13 — Initial public release

- LinkedIn job search, triage, and human-gated Easy Apply — the driver fills every step, screenshots the review page, and waits for your approval. Nothing is ever submitted on its own.

## License

[MIT](LICENSE).
