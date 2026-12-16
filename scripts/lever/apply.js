// Lever apply adapter. Fills a Lever public application form
// (jobs.lever.co/<org>/<postingId>/apply, or jobs.eu.lever.co for EU tenants) from a per-job
// answers.json, then STOPS before submit and keeps the browser open so the human reviews and
// clicks "Submit application". It NEVER clicks Submit.
//
// Lever serves a plain, no-login HTML form with stable field names. What shapes this adapter:
//   - THE RÉSUMÉ UPLOAD PARSES THE FILE and fills name, email, phone, company and links from
//     it. So the document goes FIRST, we wait for the parser to finish, and then every field is
//     written from answers.json. A field the parser filled that answers.json has no value for
//     (typically "Current company") is cleared, so nothing on the form comes from a guess.
//   - "Current location" is a typeahead. Typed text alone leaves the hidden `selectedLocation`
//     empty; a suggestion has to be clicked. Suggestions name the country by its ISO alpha-3
//     code ("Barcelona, Cataluña, ESP"), so set answers.country_iso3 as well as city.
//   - Employer questions are "cards": `cards[<uuid>][fieldN]`, with the wording in
//     `.application-label .text`. They are matched by wording from answers.screening[].
//     No entry, or `value: null`, means the question is reported for the human with its choices.
//   - Consents are not all alike. `consent[marketing]` ("contact me about future jobs") is
//     optional and left to the human; only a REQUIRED consent is ticked, when answers.consent
//     accepts the privacy policy.
//   - Pronouns are never inferred from anything else in answers.json; they are the human's.
//   - Submit runs an hCaptcha that Lever re-checks on its server. The anti-automation launch
//     flags are always-on and `--channel msedge` is available, but a human-solved challenge was
//     still rejected in headed Edge on id 394 ("There was an error verifying your application").
//     Then the human finishes in an everyday browser. The form also holds a hidden type=submit button, so an
//     Enter keypress in a text field could submit it: this script never presses Enter.
//
//   node scripts/lever/apply.js --url <lever-job-or-apply-url> --id <dbId> \
//        [--answers output/<id>/answers.json] [--outDir output/<id>] [--dryRun] [--channel msedge]
//
// With --dryRun and no screening[] yet, the `pending` list is the form's questions and choices:
// use it to write answers.json. Emits `EVENT {json}` lines and writes lever-state.json +
// lever-filled.png to --outDir.
const { chromium } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { classifyDocField } = require('../common/classify-doc-field');

const emit = (event, extra = {}) => console.log('EVENT ' + JSON.stringify({ event, ...extra }));
const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const accepts = (v) => v === true || /^(yes|accept|si|sí|true)$/i.test(String(v || ''));

function parseArgs(argv) {
  const a = {};
  for (let i = 2; i < argv.length; i++) {
    const t = argv[i];
    if (t && t.startsWith('--')) {
      const k = t.slice(2);
      const next = argv[i + 1];
      a[k] = next && !next.startsWith('--') ? argv[++i] : true;
    }
  }
  return a;
}

// Job page or apply page -> the apply form. The query string is kept: LinkedIn's own link
// carries ?source=LinkedIn, which Lever reads for attribution.
function toApplyUrl(url) {
  const u = new URL(String(url).trim());
  const p = u.pathname.replace(/\/+$/, '');
  u.pathname = /\/apply$/.test(p) ? p : p + '/apply';
  return u.href;
}

// Every custom question on the page, tagged in the DOM with data-aja-q=<index> for later lookup.
const readQuestions = (page) => page.evaluate(() => {
  const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
  return Array.from(document.querySelectorAll('li.application-question.custom-question')).map((li, i) => {
    li.setAttribute('data-aja-q', String(i));
    const label = li.querySelector('.application-label .text') || li.querySelector('.application-label');
    const radios = Array.from(li.querySelectorAll('input[type=radio]'));
    const boxes = Array.from(li.querySelectorAll('input[type=checkbox]'));
    const select = li.querySelector('select');
    const text = li.querySelector('textarea, input[type=text], input[type=email], input[type=url], input[type=number], input[type=date]');
    const widget = radios.length ? 'radio' : boxes.length ? 'checkbox' : select ? 'select' : text ? 'text'
      : li.querySelector('input[type=file]') ? 'file' : 'unknown';
    return {
      i,
      question: n(label && label.textContent).replace(/\s*✱\s*$/, ''),
      required: !!li.querySelector('.required, [required]'),
      widget,
      choices: widget === 'select' ? Array.from(select.options).map((o) => n(o.textContent)).filter(Boolean)
        : (radios.length ? radios : boxes).map((r) => r.value),
      answered: widget === 'select' ? !!select.value : widget === 'text' ? !!text.value
        : (radios.length ? radios : boxes).some((r) => r.checked),
    };
  });
});

async function answerQuestion(page, q, value) {
  const li = page.locator(`[data-aja-q="${q.i}"]`);
  const pick = (w) => q.choices.find((c) => norm(c).toLowerCase() === norm(w).toLowerCase());
  if (q.widget === 'radio' || q.widget === 'checkbox') {
    const wanted = (Array.isArray(value) ? value : [value]).map(pick);
    if (wanted.includes(undefined)) return { ok: false, reason: 'option-not-found' };
    const done = [];
    const inputs = li.locator(`input[type=${q.widget}]`);
    for (const w of wanted) {
      const box = inputs.nth(q.choices.indexOf(w));
      await box.check({ force: true, timeout: 4000 }).catch(() => {});
      if (await box.isChecked().catch(() => false)) done.push(w);
    }
    return { ok: done.length === wanted.length, value: done.join(', '), reason: 'not-checked' };
  }
  if (q.widget === 'select') {
    const w = pick(value);
    if (!w) return { ok: false, reason: 'option-not-found' };
    const sel = li.locator('select').first();
    await sel.selectOption({ label: w }).catch(() => {});
    const got = await sel.evaluate((s) => (s.selectedOptions[0] || {}).textContent || '').catch(() => '');
    return { ok: norm(got) === w, value: norm(got), reason: 'not-selected' };
  }
  if (q.widget === 'text') {
    const box = li.locator('textarea, input:not([type=hidden])').first();
    await box.fill(String(value), { timeout: 4000 }).catch(() => {});
    const got = await box.inputValue().catch(() => '');
    return { ok: got === String(value), value: got, reason: 'not-filled' };
  }
  return { ok: false, reason: `unsupported widget ${q.widget}` };
}

// Type the city, then click the suggestion that names both city and country.
async function pickLocation(page, city, countries) {
  const box = page.locator('#location-input');
  await box.click().catch(() => {});
  await box.fill('');
  await box.pressSequentially(city, { delay: 80 });
  const results = page.locator('.dropdown-results > *');
  await results.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  const options = (await results.allInnerTexts().catch(() => [])).map(norm);
  const has = (o, w) => o.toLowerCase().includes(String(w).toLowerCase());
  const inCountry = (o) => countries.some((c) => norm(o.split(',').pop()).toLowerCase() === c.toLowerCase());
  const hits = options.map((o, i) => [o, i]).filter(([o]) => has(o, city) && (!countries.length || inCountry(o)));
  // Without a country, an ambiguous city is the human's to settle.
  if (!hits.length || (!countries.length && hits.length > 1)) {
    await box.fill('').catch(() => {});
    return { ok: false, reason: 'no clear suggestion', choices: options.slice(0, 8) };
  }
  await results.nth(hits[0][1]).click({ timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(500);
  const hidden = await page.locator('#selected-location').inputValue().catch(() => '');
  return { ok: !!hidden, value: await box.inputValue().catch(() => ''), reason: 'suggestion clicked but not registered' };
}

(async () => {
  const a = parseArgs(process.argv);
  if (!a.url) { console.error(JSON.stringify({ error: 'need --url' })); process.exit(2); }
  const outDir = a.outDir || (a.id ? `output/${a.id}` : 'output');
  const answersPath = a.answers || path.join(outDir, 'answers.json');
  if (!fs.existsSync(answersPath)) {
    console.error(JSON.stringify({ error: `answers file not found: ${answersPath}` }));
    process.exit(2);
  }
  const answers = JSON.parse(fs.readFileSync(answersPath, 'utf8'));
  const links = answers.links || {};
  fs.mkdirSync(outDir, { recursive: true });
  const writeState = (o) => fs.writeFileSync(path.join(outDir, 'lever-state.json'), JSON.stringify(o, null, 2), 'utf8');
  const filled = [];
  const pending = [];

  const applyUrl = toApplyUrl(a.url);
  const dryRun = !!a.dryRun;
  const launchOpts = {
    headless: dryRun || !!a.headless,
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
  };
  if (a.channel) launchOpts.channel = a.channel;
  const browser = await chromium.launch(launchOpts);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  const page = await ctx.newPage();
  const resp = await page.goto(applyUrl, { waitUntil: 'domcontentloaded' });
  const ready = await page.locator('input[name="name"]').first().waitFor({ timeout: 20000 }).then(() => true, () => false);
  if (!ready) { // a withdrawn posting is a 404 page with no form
    const info = { url: applyUrl, landed: page.url(), http: resp && resp.status() };
    emit('form-not-found', info);
    writeState({ status: 'form-not-found', ...info });
    await browser.close();
    process.exit(4);
  }
  await page.waitForTimeout(1500); // the upload handler is bound by a late script
  emit('form-found', { url: applyUrl, title: await page.title() });

  // 1) Document FIRST: Lever parses it and writes into the fields below.
  const file = page.locator('#resume-upload-input');
  const docLabel = norm(await page.locator('li.application-question.resume .application-label').first()
    .innerText().catch(() => '')).replace(/\s*✱\s*$/, '');
  const kind = classifyDocField(docLabel); // "Resume/CV" -> 'cv': a combined ask gets the CV
  const haveResume = answers.resume_doc_type === 'resume' && !!answers.resume_upload;
  const uploadPath = kind === 'resume' ? (haveResume ? answers.resume_upload : '') : (answers.cv_upload || answers.resume_upload || '');
  const uploadedType = uploadPath && uploadPath === answers.resume_upload ? (answers.resume_doc_type || 'cv') : 'cv';
  emit('doc-field', { present: !!(await file.count()), label: docLabel, kind });
  const needsResume = kind === 'resume' && !haveResume;
  if (needsResume) {
    pending.push({ field: 'resume', note: 'slot asks for a RÉSUMÉ and none is prepared. The CV was not attached.' });
  } else if (!uploadPath || !fs.existsSync(path.resolve(uploadPath))) {
    emit('upload-missing', { path: uploadPath });
    pending.push({ field: 'resume', note: `file missing: ${uploadPath || '(set answers.cv_upload)'}` });
  } else if (await file.count()) {
    const base = path.basename(uploadPath);
    await file.setInputFiles(path.resolve(uploadPath));
    // "Success!" and "Couldn't auto-read resume." both mean the parser is done; the file is
    // attached either way.
    const parsed = await page.waitForFunction(() => {
      const vis = (s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== 'none'; };
      return vis('.resume-upload-success') ? 'parsed' : vis('.resume-upload-failure') ? 'not-parsed' : null;
    }, null, { timeout: 30000 }).then((h) => h.jsonValue(), () => 'timeout');
    await page.waitForTimeout(1000);
    // textContent, not innerText: the page upper-cases the name with CSS.
    const shown = norm(await page.locator('li.application-question.resume .filename').first().textContent().catch(() => ''));
    emit('uploaded', { file: base, kind, uploadedType, parser: parsed, shown });
    if (shown.includes(base)) filled.push({ field: 'resume', value: base, kind, uploadedType });
    else pending.push({ field: 'resume', note: `uploaded ${base}, but the form shows "${shown}"; check the attachment` });
  }

  // 2) Identity and links, by stable field name.
  const phone = answers.phone && !/^\+/.test(answers.phone)
    ? `${answers.phone_country_code || ''}${String(answers.phone).replace(/\s+/g, '')}` : answers.phone;
  const identity = [
    ['name', answers.full_name, 'full_name'],
    ['email', answers.email, 'email'],
    ['phone', phone, 'phone'],
    ['org', answers.current_company, 'current_company'],
    ['urls[LinkedIn]', answers.linkedin || links.linkedin, 'linkedin'],
    ['urls[GitHub]', answers.github || links.github, 'github'],
    ['urls[Portfolio]', answers.website || links.website, 'website'],
    ['urls[Twitter]', answers.twitter || links.twitter, 'twitter'],
    ['urls[Other]', answers.other_url, 'other_url'],
  ];
  const writeIdentity = async () => {
    const out = [];
    for (const [name, value, key] of identity) {
      const loc = page.locator(`input[name="${name}"]`).first();
      if (!(await loc.count())) continue;
      const before = await loc.inputValue().catch(() => '');
      const want = value ? String(value) : '';
      if (before !== want) await loc.fill(want, { timeout: 4000 }).catch(() => {});
      out.push({ key, want, before, got: await loc.inputValue().catch(() => ''), required: await loc.evaluate((e) => e.required) });
    }
    return out;
  };
  for (const r of await writeIdentity()) {
    if (r.before && r.before !== r.want) emit('parser-overruled', { field: r.key, was: r.before, now: r.want });
    if (r.want && r.got === r.want) filled.push({ field: r.key, value: r.got });
    else if (r.want || r.required) pending.push({ field: r.key, note: r.want ? `enter by hand: ${r.want}` : 'required, no value in answers.json' });
  }

  // 3) Location typeahead.
  if (answers.city && (await page.locator('#location-input').count())) {
    const r = await pickLocation(page, answers.city, [answers.country, answers.country_iso3].filter(Boolean));
    if (r.ok) filled.push({ field: 'location', value: r.value });
    else pending.push({ field: 'location', choices: r.choices, note: `pick ${answers.city} from the suggestions by hand (${r.reason})` });
  }

  // 4) Employer questions.
  for (const q of await readQuestions(page)) {
    const s = (answers.screening || []).find((x) => x.label_contains && new RegExp(x.label_contains, 'i').test(q.question));
    const choices = q.choices.length ? q.choices : undefined;
    if (!s || s.value === null || s.value === undefined) {
      pending.push({ question: q.question, type: q.widget, required: q.required, choices, note: s && s.verify });
      continue;
    }
    const r = await answerQuestion(page, q, s.value);
    emit('screening', { question: q.question, type: q.widget, ok: r.ok, reason: r.ok ? undefined : r.reason });
    if (r.ok) filled.push({ field: `screening:${q.question.slice(0, 90)}`, value: norm(r.value).slice(0, 120), verify: s.verify });
    else pending.push({ question: q.question, type: q.widget, required: q.required, choices, note: `wanted "${s.value}" (${r.reason})` });
  }

  // 5) "Additional information" is Lever's cover-letter slot, on the forms that have it.
  const comments = page.locator('textarea[name="comments"]').first();
  if (await comments.count()) {
    emit('letter-slot', { present: true, have_letter: !!answers.cover_letter });
    if (answers.cover_letter) {
      await comments.fill(answers.cover_letter).catch(() => {});
      filled.push({ field: 'cover_letter', value: `${(await comments.inputValue().catch(() => '')).length} chars` });
    } else pending.push({ question: 'Additional information (cover letter slot)', type: 'text', required: false, note: 'no letter in answers.json yet' });
  }

  // 6) Consents: tick a required one if the policy is accepted; report the rest, never tick them.
  const consents = page.locator('input[type=checkbox][name^="consent["]');
  for (let i = 0; i < (await consents.count()); i++) {
    const c = consents.nth(i);
    const info = await c.evaluate((e) => ({
      name: e.name,
      required: e.required || !!(e.closest('li.application-question') || e).querySelector('.required'),
      text: ((e.closest('label') || e.parentElement).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
    }));
    if (info.required && accepts(answers.consent)) {
      await c.check({ force: true, timeout: 3000 }).catch(() => {});
      if (await c.isChecked().catch(() => false)) { filled.push({ field: info.name, value: 'checked', verify: info.text }); continue; }
    }
    pending.push({ question: info.text, type: 'checkbox', required: info.required, note: info.required ? 'required consent' : 'optional, your choice; left unticked' });
  }
  if (await page.locator('input[name="pronouns"]').count()) {
    pending.push({ question: 'Pronouns', type: 'checkbox', required: false, note: 'optional, your choice; left blank' });
  }

  // 7) The parser must not have the last word: re-check identity once everything has settled.
  for (const r of await writeIdentity()) if (r.before !== r.want) emit('refilled', { field: r.key, was: r.before });

  // Any other required control still empty (EEO surveys, a new field type), by name.
  const covered = new Set(pending.map((p) => p.question).filter(Boolean));
  const blanks = await page.evaluate(() => {
    const n = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const seen = new Set();
    return Array.from(document.querySelectorAll('form [required]')).filter((e) => {
      const group = /^(radio|checkbox)$/.test(e.type) ? Array.from(document.getElementsByName(e.name)) : null;
      if (group ? group.some((g) => g.checked) : e.value) return false;
      return !seen.has(e.name) && seen.add(e.name);
    }).map((e) => {
      const li = e.closest('li.application-question');
      const l = li && (li.querySelector('.application-label .text') || li.querySelector('.application-label'));
      return n(l && l.textContent).replace(/\s*✱\s*$/, '') || e.name;
    });
  });
  const named = { 'Full name': 'full_name', Email: 'email', Phone: 'phone', 'LinkedIn URL': 'linkedin' };
  for (const b of blanks) {
    if (!covered.has(b) && !pending.some((p) => p.field && p.field === named[b])) pending.push({ question: b, required: true, note: 'required and still empty' });
  }

  await page.waitForTimeout(500);
  const shot = path.join(outDir, 'lever-filled.png');
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});

  if (needsResume) {
    const note = 'Form asks for a RÉSUMÉ but none is prepared. Write output/' + (a.id || '<id>') +
      '/resume.md (condensed from the CV, tailored to the role), render it, then re-run.';
    emit('needs-resume', { label: docLabel, outDir, shot, note, filled, pending });
    writeState({ status: 'needs-resume', url: applyUrl, kind, label: docLabel, filled, pending, shot, note });
  } else {
    emit('filled', { filled, pending, shot, kind, uploadedType, note: 'Review every answer, answer what is pending, then click "Submit application". Nothing is submitted by this script.' });
    writeState({ status: 'filled', url: applyUrl, kind, uploadedType, filled, pending, shot });
  }

  // Keep the browser open for the human to review + submit. Close on CLOSE signal or 45 min.
  if (!dryRun) {
    const closeFile = path.join(outDir, 'CLOSE');
    const deadline = Date.now() + 45 * 60 * 1000;
    while (Date.now() < deadline) {
      if (fs.existsSync(closeFile)) break;
      await page.waitForTimeout(2000);
    }
  }
  await browser.close();
})().catch((e) => { console.error('ERR', e); emit('error', { message: String(e) }); process.exit(1); });
