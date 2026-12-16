// Ashby apply adapter. Fills an Ashby public application form
// (jobs.ashbyhq.com/<org>/<jobId>/application) from a per-job answers.json, then STOPS
// before submit and keeps the browser open so the human reviews and clicks
// "Submit Application". It NEVER clicks Submit.
//
// Ashby hosts a lean, no-login React form reached via the LinkedIn "Apply on company
// website" link. Standard fields carry stable `_systemfield_*` ids, which makes identity
// easy, but four things shape this adapter:
//   - THERE ARE TWO input[type=file] ON THE PAGE. The FIRST is Ashby's "Autofill from
//     resume" widget, which parses an upload and rewrites the form's fields; the real
//     slot is the SECOND, `#_systemfield_resume`. Grabbing `input[type=file]` first-match
//     (as some other adapters here do) hits the autofill widget and lets Ashby's parser
//     overwrite everything we filled. Always address the résumé slot BY ID.
//   - Boolean questions render as a Yes/No BUTTON PAIR backed by a hidden, tabindex=-1
//     checkbox, and they are a trap twice over. First, the checkbox is `checked` only for
//     Yes, so `checked === false` means EITHER "answered No" OR "never touched" — it cannot
//     confirm a No; the selected button gains an `_active_<hash>` class, so read THAT.
//     (Same shape as Greenhouse's `.select__single-value`.) Second, the pair is a TOGGLE,
//     not a radio group: clicking the already-active option UNSETS it. A human reviewing the
//     filled form and clicking "Yes" to confirm it thereby clears it, and Submit fails with
//     "Missing entry for required field" — which is exactly how id 182's first submit died.
//     The adapter therefore attaches a verify note telling the human to LOOK, not click.
//   - Custom/screening questions are named/ided with a per-posting UUID, so they are
//     matched by LABEL WORDING from answers.screening[], never by a hardcoded id. Labels
//     carry the stable class `ashby-application-form-question-title`.
//   - Submit is gated by an INVISIBLE reCAPTCHA (a `g-recaptcha-response` textarea), so the
//     anti-automation launch flags are always-on and `--channel msedge` is available.
//
//   node scripts/ashby/apply.js --url <ashby-apply-url> --id <dbId> \
//        --answers output/<id>/answers.json --outDir output/<id> [--dryRun] [--channel msedge]
//
// Emits `EVENT {json}` lines and writes ashby-state.json + ashby-filled.png to --outDir.
const { chromium } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { classifyDocField } = require('../common/classify-doc-field');

const emit = (event, extra = {}) => console.log('EVENT ' + JSON.stringify({ event, ...extra }));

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

// Normalize an Ashby job-page URL to its /application form endpoint. Company-hosted
// embedded boards (e.g. acme.com/careers?ashby_jid=<uuid>) are passed through untouched —
// they render the same form inline, and findFormFrame locates it either way.
function toApplyUrl(url) {
  const u = String(url).trim();
  if (!/jobs\.ashbyhq\.com/i.test(u)) return u;
  const base = u.split('?')[0].replace(/\/+$/, '');
  return /\/application$/.test(base) ? base : base + '/application';
}

// The form is normally top-level on jobs.ashbyhq.com, but an embedded company board serves
// it from an Ashby iframe. Return whichever frame actually holds the form.
async function findFormFrame(page, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const f of page.frames()) {
      if (await f.locator('#_systemfield_name').count().catch(() => 0)) return f;
    }
    await page.waitForTimeout(500);
  }
  return null;
}

async function fillById(frame, id, value) {
  if (!value) return { ok: false, reason: 'no-value' };
  const loc = frame.locator(`#${CSS_escape(id)}`).first();
  if (!(await loc.count())) return { ok: false, reason: 'not-found' };
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await loc.fill(String(value), { timeout: 4000 }).catch(() => {});
  const got = await loc.inputValue().catch(() => '');
  return { ok: !!got, value: got };
}

// Minimal CSS.escape for ids we build selectors from (Ashby uses UUIDs, which start with a
// digit often enough that a bare #<uuid> selector is invalid).
function CSS_escape(id) {
  return String(id).replace(/^(\d)/, '\\3$1 ').replace(/([^\w-])/g, '\\$1');
}

// Locate a question's control by the wording of its label, then act on it. Ashby question
// ids are per-posting UUIDs, so wording is the only stable key.
//
// The search never leaves the question's own block (`_fieldEntry_`). It used to climb from the
// label until some ancestor held a text control, so a question with none (a radio group)
// climbed to the whole form and resolved to its FIRST text input: Full Name. A radio group is
// returned as its block; everything else as the control itself.
async function findQuestion(frame, labelRe) {
  return frame.evaluateHandle((reSrc) => {
    const re = new RegExp(reSrc, 'i');
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const labels = Array.from(document.querySelectorAll('label, [class*="question-title"]'));
    for (const l of labels) {
      if (!re.test(norm(l.textContent))) continue;
      const entry = l.closest('[class*="_fieldEntry_"], .ashby-application-form-field-entry');
      if (entry) {
        const ctl = entry.querySelector('textarea, input[type=text], input[type=email], input[type=tel], ' +
          'input[type=url], input[type=number], input[role=combobox], div[class*="yesno"], select, input[type=radio]');
        if (!ctl) continue;
        return ctl.type === 'radio' ? entry : ctl;
      }
      // No recognisable block: climb until we reach one that owns an actual control.
      let n = l;
      for (let i = 0; i < 6 && n; i++) {
        n = n.parentElement;
        if (!n) break;
        const ctl = n.querySelector('textarea, input[type=text], input[type=email], div[class*="yesno"], select');
        if (ctl) return ctl;
      }
    }
    return null;
  }, labelRe.source);
}

// Set an Ashby Yes/No question.
//
// ⚠️ The widget is a TOGGLE, not a radio group: clicking the option that is already active
// UNSETS it, returning the question to unanswered. That is the reverse of the instinct a
// reviewing human has — "click Yes to confirm my answer" silently clears it, and Submit then
// fails with "Missing entry for required field" on a question that was correctly filled.
// This cost a failed submit on id 182. Hence the verify note the caller attaches: it tells
// the human to LOOK, not to click.
//
// Verification reads the button's `_active_` class, because the backing checkbox is
// unchecked for both "answered No" and "never answered". (Same shape as Greenhouse's
// `.select__single-value`.) A real ElementHandle click is used over `evaluate(el.click())`
// as the more faithful interaction; both were measured to commit the same React state, so
// this is defensive, not a fix for anything observed.
async function answerYesNo(frame, handle, wanted) {
  const want = /^(yes|si|sí|true)$/i.test(String(wanted)) ? 'Yes' : 'No';
  const buttons = await handle.$$('button');
  let target = null;
  for (const b of buttons) {
    const t = ((await b.innerText().catch(() => '')) || '').trim();
    if (t.toLowerCase() === want.toLowerCase()) { target = b; break; }
  }
  if (!target) return { ok: false, reason: 'button-not-found' };
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await target.click({ timeout: 5000 }).catch(() => {});
  await frame.page().waitForTimeout(500);
  // Verify on the BUTTON's _active_ class: the backing checkbox is unchecked for both
  // "No" and "never answered", so it cannot confirm a No.
  const confirmed = await frame.evaluate((el) => {
    const active = Array.from(el.querySelectorAll('button')).find((b) => /_active_/.test(b.className));
    return active ? (active.innerText || '').trim() : null;
  }, handle);
  return { ok: !!confirmed && confirmed.toLowerCase() === want.toLowerCase(), value: confirmed };
}

// What kind of control findQuestion returned: 'yesno' | 'radio' | 'select' | 'text'.
const widgetOf = (handle) => handle.evaluate((el) => {
  if (/yesno/.test(el.className || '')) return 'yesno';
  if (el.getAttribute('role') === 'combobox') return 'select';
  if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && el.querySelector('input[type=radio]')) return 'radio';
  return 'text';
});

// Real radio group ("Yes"/"No", "LinkedIn"/"Indeed"…). Unlike the Yes/No button pair it is NOT
// a toggle: re-clicking the chosen option is harmless. The option must match the whole label.
async function answerRadio(frame, entry, wanted) {
  const id = await entry.evaluate((el, w) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const hit = Array.from(el.querySelectorAll('input[type=radio]')).find((r) => {
      const l = r.id && el.querySelector(`label[for="${r.id}"]`);
      return l && norm(l.textContent) === norm(w);
    });
    return hit ? hit.id : null;
  }, String(wanted));
  if (!id) return { ok: false, reason: 'option-not-found' };
  await frame.locator(`label[for="${id}"]`).first().click({ timeout: 5000 }).catch(() => {});
  const ok = await frame.locator(`[id="${id}"]`).first().isChecked().catch(() => false);
  return { ok, value: ok ? String(wanted) : null };
}

// Autocomplete over a fixed list. Typed text alone is not an answer: an option must be clicked.
async function answerSelect(frame, el, wanted) {
  const want = String(wanted);
  await el.click({ timeout: 5000 }).catch(() => {});
  await el.fill(want).catch(() => {});
  const exact = new RegExp(`^\\s*${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
  const option = frame.locator('[role=option]').filter({ hasText: exact }).first();
  if (!(await option.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false))) {
    await el.fill('').catch(() => {});
    await frame.page().keyboard.press('Escape').catch(() => {});
    return { ok: false, reason: 'option-not-found' };
  }
  await option.click({ timeout: 4000 }).catch(() => {});
  await frame.page().waitForTimeout(300);
  const value = await el.inputValue().catch(() => '');
  return { ok: exact.test(value), value };
}

// Required questions that still have no answer, with their choices, so nothing is left for the
// human to discover through a failed Submit.
const unansweredRequired = (frame) => frame.evaluate(() => {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  document.querySelectorAll('[class*="question-title"][class*="_required_"]').forEach((l) => {
    const entry = l.closest('[class*="_fieldEntry_"], .ashby-application-form-field-entry');
    if (!entry || entry.querySelector('input[type=file]')) return; // the document slot reports itself
    const text = entry.querySelector('textarea, input[type=text], input[type=email], input[type=tel], ' +
      'input[type=url], input[type=number], input[role=combobox], select');
    const radios = Array.from(entry.querySelectorAll('input[type=radio]'));
    const boxes = Array.from(entry.querySelectorAll('input[type=checkbox]:not([tabindex="-1"])'));
    const yesno = entry.querySelector('div[class*="yesno"]');
    let answered, choices;
    if (yesno) { answered = !!yesno.querySelector('button[class*="_active_"]'); choices = ['Yes', 'No']; }
    else if (text) answered = !!text.value;
    else if (radios.length) answered = radios.some((r) => r.checked);
    else if (boxes.length) answered = boxes.some((b) => b.checked);
    else return;
    if (!text && radios.length) choices = radios.map((r) => norm((entry.querySelector(`label[for="${r.id}"]`) || {}).textContent));
    if (!answered) out.push({ label: norm(l.textContent), choices });
  });
  return out;
});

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
  fs.mkdirSync(outDir, { recursive: true });
  const writeState = (o) => fs.writeFileSync(path.join(outDir, 'ashby-state.json'), JSON.stringify(o, null, 2), 'utf8');
  const filled = [];
  const pending = [];

  const applyUrl = toApplyUrl(a.url);
  const dryRun = !!a.dryRun;
  // Submit is gated by an invisible reCAPTCHA, which scores the browser. Ship the
  // anti-automation tells stripped always-on; --channel msedge drives real Edge if the
  // human's Submit click is ever challenged.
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
  await page.goto(applyUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);

  const frame = await findFormFrame(page);
  if (!frame) {
    emit('form-not-found', { url: applyUrl });
    writeState({ status: 'form-not-found', url: applyUrl });
    await browser.close();
    process.exit(4);
  }
  emit('form-found', { url: applyUrl, frame: frame === page.mainFrame() ? 'main' : frame.url() });

  // 1) Identity. Ashby uses a single "Full Name" field, not first/last.
  for (const [id, value, key] of [
    ['_systemfield_name', answers.full_name, 'full_name'],
    ['_systemfield_email', answers.email, 'email'],
  ]) {
    const r = await fillById(frame, id, value);
    if (r.ok) filled.push({ field: key, value: r.value });
    else { emit('fill-skip', { field: key, reason: r.reason }); pending.push({ field: key, note: `enter ${key} by hand` }); }
  }

  // Phone in international form (some tenants ask for the country code in the help text only).
  const phone = answers.phone && !/^\+/.test(answers.phone)
    ? `${answers.phone_country_code || ''}${String(answers.phone).replace(/\s+/g, '')}` : answers.phone;

  // Optional standard fields Ashby sometimes renders; fill only if present.
  for (const [id, value, key] of [
    ['_systemfield_phone', phone, 'phone'],
    ['_systemfield_linkedin', (answers.links || {}).linkedin, 'linkedin'],
    ['_systemfield_github', (answers.links || {}).github, 'github'],
    ['_systemfield_website', (answers.links || {}).website, 'website'],
  ]) {
    if (!value) continue;
    if (!(await frame.locator(`#${CSS_escape(id)}`).count())) continue;
    const r = await fillById(frame, id, value);
    if (r.ok) filled.push({ field: key, value: r.value });
  }

  // A tenant's own phone question has a UUID id, not _systemfield_phone: find it by its type.
  if (phone && !filled.some((f) => f.field === 'phone')) {
    const tel = frame.locator('input[type=tel]').first();
    if (await tel.count()) {
      await tel.fill(phone, { timeout: 4000 }).catch(() => {});
      const got = await tel.inputValue().catch(() => '');
      if (got) filled.push({ field: 'phone', value: got });
    }
  }

  // 2) Résumé / CV upload — ADDRESS BY ID. The first input[type=file] on the page is the
  //    "Autofill from resume" widget, whose parser would overwrite the fields above.
  const resumeInput = frame.locator('#_systemfield_resume').first();
  const docLabel = await frame.evaluate(() => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const l = document.querySelector('label[for="_systemfield_resume"]');
    return l ? norm(l.textContent).replace(/\*/g, '').trim() : '';
  });
  const kind = classifyDocField(docLabel); // 'cv' | 'resume' | 'unknown'
  emit('doc-field', { present: !!(await resumeInput.count()), label: docLabel, kind });

  const resumePdf = path.join(outDir, 'resume.pdf');
  const hasResume = fs.existsSync(resumePdf);
  let uploadPath = answers.resume_upload || answers.cv_upload || '';
  let uploadedType = answers.resume_doc_type || 'cv';
  let needsResume = false;
  if (kind === 'resume') {
    // answers.resume_upload keeps the recruiter-facing file name (Resume_First_Last-X.pdf).
    const named = answers.resume_doc_type === 'resume' && answers.resume_upload &&
      fs.existsSync(path.resolve(answers.resume_upload));
    if (named) uploadPath = answers.resume_upload;
    else if (hasResume) { uploadPath = resumePdf; uploadedType = 'resume'; }
    else { needsResume = true; uploadPath = ''; }
  }
  if ((await resumeInput.count()) && uploadPath) {
    const abs = path.resolve(uploadPath);
    if (fs.existsSync(abs)) {
      try {
        await resumeInput.setInputFiles(abs);
        await page.waitForTimeout(2000);
        filled.push({ field: 'resume', value: path.basename(abs), kind, uploadedType });
        emit('uploaded', { file: path.basename(abs), kind, uploadedType });
      } catch (e) { emit('upload-error', { message: String(e).slice(0, 160) }); }
    } else {
      emit('upload-missing', { path: uploadPath });
      pending.push({ field: 'resume', note: `file missing: ${uploadPath}` });
    }
  }

  // 3) Screening questions, matched by label wording. The widget is detected from the page
  //    (button pair, radio group, dropdown, text). `value: null` marks a question that is the
  //    human's to answer; it is reported in step 5 with the entry's `verify` note.
  for (const q of (answers.screening || [])) {
    if (!q.label_contains || q.value === null || q.value === undefined) continue;
    const re = new RegExp(q.label_contains, 'i');
    const handle = await findQuestion(frame, re);
    const el = handle.asElement();
    if (!el) {
      emit('screening', { label_contains: q.label_contains, ok: false, reason: 'not-found' });
      pending.push({ field: `screening:${q.label_contains}`, note: `answer by hand: ${String(q.value).slice(0, 80)}` });
      continue;
    }
    await el.scrollIntoViewIfNeeded().catch(() => {});
    let r;
    const widget = await widgetOf(el);
    if (widget === 'yesno') {
      r = await answerYesNo(frame, el, q.value);
    } else if (widget === 'radio') {
      r = await answerRadio(frame, el, q.value);
    } else if (widget === 'select') {
      r = await answerSelect(frame, el, q.value);
    } else {
      await el.fill(String(q.value), { timeout: 5000 }).catch(() => {});
      const got = await el.inputValue().catch(() => '');
      r = { ok: !!got, value: got };
    }
    emit('screening', { label_contains: q.label_contains, type: widget, ok: r.ok, reason: r.reason });
    if (r.ok) {
      // The Yes/No pair is a toggle (see answerYesNo), so a reviewing human who clicks the
      // selected option to confirm it silently clears the answer. Say so explicitly.
      const verify = widget === 'yesno'
        ? (q.verify ? q.verify + ' ' : '') +
          `DO NOT CLICK "${r.value}" TO CONFIRM IT — this widget is a toggle and re-clicking the ` +
          'active option unsets it, which makes Submit fail with "Missing entry for required field". ' +
          'Just check it is highlighted; only click if it is not.'
        : q.verify;
      filled.push({ field: `screening:${q.label_contains}`, value: String(r.value).slice(0, 120), verify });
    } else pending.push({ field: `screening:${q.label_contains}`, note: `answer by hand: ${String(q.value).slice(0, 80)}` });
  }

  // 4) Any consent checkbox Ashby renders for this tenant (none on every form).
  if (answers.consent === true || /^(yes|accept|si|sí)$/i.test(String(answers.consent || ''))) {
    const boxes = frame.locator('input[type=checkbox]:not([tabindex="-1"])');
    const n = await boxes.count();
    for (let i = 0; i < n; i++) {
      const c = boxes.nth(i);
      await c.check({ force: true, timeout: 3000 }).catch(() => {});
      if (await c.isChecked().catch(() => false)) filled.push({ field: `consent[${i}]`, value: 'checked' });
      else pending.push({ field: `consent[${i}]`, note: 'tick the consent box by hand' });
    }
  }

  // 5) Whatever required question is still blank goes to the human, with its choices.
  for (const u of await unansweredRequired(frame)) {
    const q = (answers.screening || []).find((s) => s.label_contains && new RegExp(s.label_contains, 'i').test(u.label));
    if (q && pending.some((x) => x.field === `screening:${q.label_contains}`)) continue;
    pending.push({ field: u.label, choices: u.choices, note: (q && q.verify) || 'required, left for you' });
  }

  await page.waitForTimeout(600);
  const shot = path.join(outDir, 'ashby-filled.png');
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});

  if (needsResume) {
    const note = 'Form asks for a RÉSUMÉ but none authored yet. Write output/' + (a.id || '<id>') +
      '/resume.md (condensed from the CV, tailored to the role), render it to resume.pdf, then re-run.';
    emit('needs-resume', { label: docLabel, outDir, shot, note });
    writeState({ status: 'needs-resume', kind, label: docLabel, filled, pending, shot, note });
  } else {
    emit('filled', { filled, pending, shot, kind, uploadedType, note: 'Review every answer, then click "Submit Application". Nothing is submitted by this script.' });
    writeState({ status: 'filled', kind, uploadedType, filled, pending, shot });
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
})().catch(e => { console.error('ERR', e); emit('error', { message: String(e) }); process.exit(1); });
