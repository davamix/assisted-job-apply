// Drive a LinkedIn Easy Apply, filling what the profile can answer, then STOP at the
// review step and wait for human approval (a signal file) before submitting.
//
// The modal DOM is fully obfuscated (hashed classes, no role=dialog), so we work via
// accessible labels/roles and tag the modal root with data-ez-root at runtime to scope
// field enumeration (keeps us away from the page's nav search input).
//
// Usage:
//   node scripts/linkedin/easyapply.js --id <jobId> --answers <answers.json> \
//        --signalDir <dir> [--shotDir <dir>] [--timeoutMs 900000] [--headless]
//
// It runs headed by default (you watch it). It emits `EVENT {json}` lines and writes
// <signalDir>/state.json. When it prints event "ready_for_approval" it polls <signalDir>
// for a file named APPROVE or ABORT. Create APPROVE to submit, ABORT to discard.
const { chromium } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { classifyDocField } = require('../common/classify-doc-field.js');
const { CLOSED_RE } = require('./closed-notice');

function parseArgs(argv) {
  const a = { headless: false, timeoutMs: '900000' };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--headless') a.headless = true;
    else if (k.startsWith('--')) a[k.slice(2)] = argv[++i];
  }
  return a;
}
const emit = (event, extra = {}) => console.log('EVENT ' + JSON.stringify({ event, ...extra }));

// label regex -> key in answers; `choice` marks radio (fieldset) Yes/No questions.
// Order matters: more specific patterns first. Selects (dropdown Yes/No, consent) are
// resolved here too and filled via option matching (not `choice`).
const RULES = [
  // Conditional "if YES, provide details" fields — must come BEFORE the conflict rule.
  { re: /if (your|the) answer is yes|please provide the name|si (tu|su) respuesta es s[ií]/i, key: 'conflict_details' },
  // Consent / policy acceptance dropdown.
  { re: /read and accept|i accept|he le[íi]do|acepto|consent|privacy policy|data protection|gdpr|rgpd/i, key: 'consent' },
  // Conflict-of-interest / compliance Yes/No dropdowns.
  { re: /relationship with|conflict of interest|competitor|government official|shareholder|board member|family (member|and)|entity and\/or/i, key: 'conflict' },
  { re: /country code|código.*pa[ií]s|prefijo/i, key: 'phone_country_code' },
  { re: /mobile phone|phone number|tel[eé]fono/i, key: 'phone' },
  { re: /email|correo/i, key: 'email' },
  { re: /first name|nombre(?! completo)/i, key: 'first_name' },
  { re: /last name|apellidos?|surname/i, key: 'last_name' },
  { re: /full( legal)? name|nombre completo/i, key: 'full_name' },
  { re: /linkedin profile|linkedin( |-)?url|perfil de linkedin/i, key: 'linkedin' },
  { re: /^\s*website\s*$|personal website|portfolio|sitio web|página web/i, key: 'website' },
  { re: /\bcity\b|ciudad|localidad/i, key: 'city' },
  // Demographic select some employers make required. Answer only from answers.json (the
  // candidate's own choice); with no `gender` key it stays blank for the human.
  { re: /\bgender\b|g[eé]nero|\bsexo\b/i, key: 'gender' },
  // Threshold Yes/No experience question for the core stack (.NET/C#): phrased as a
  // yes/no ("do you have +5 years of .NET?"), so the numeric years_dotnet won't fit as a
  // radio answer. Must precede the numeric rule below. Handled specially in resolveAnswer:
  // answers Yes when the asked threshold is within the candidate's .NET years, else pauses.
  { re: /(tienes|cuentas con|posees|dispones de|do you have|have you|al menos|at least|m[aá]s de|more than|minimum|m[ií]nimo|\+\s*\d|\d\s*\+).*(experiencia|experience|años|years).*(c#|\.net|dotnet)/i, key: '__dotnet_exp', choice: true },
  // "Years of experience WITH <specific technology>" (e.g. "años ... con Microsoft Azure").
  // Handled specially: answer only from an honest years_by_tech map or core C#/.NET-AI, else
  // leave blank — a tool younger than the candidate's career is not 20 years old. Must precede
  // the generic years rules so it intercepts the "con/with <tech>" phrasing.
  { re: /(a[ñn]os|years)\b[^?.]{0,60}?\b(con|with|en|using|usando)\b\s+[a-z0-9.#]/i, key: '__years_tech' },
  { re: /(years|años).*(c#|\.net|dotnet)/i, key: 'years_dotnet' },
  { re: /python/i, key: 'years_python' },
  { re: /pytorch|tensorflow|keras|scikit/i, key: 'years_pytorch' },
  { re: /ml ?ops/i, key: 'years_mlops' },
  // Whole-word AI/ML/LLM only — avoids matching the "ia" inside Spanish "experiencia".
  { re: /(years|años).*(\bai\b|\bia\b|machine learning|\bml\b|\bllm\b|genai|generative|\brag\b|deep learning)/i, key: 'years_ai' },
  { re: /how many years|cu[aá]ntos años|years of experience|años de experiencia/i, key: 'years_total' },
  { re: /teletrabaj|trabajar? en remoto|trabajo (en )?remoto|work remotely|remotely\?|remote work|work from home|comfortable working remotely/i, key: 'remote_work', choice: true },
  { re: /authoriz|eligible to work|legally|right to work|work permit|work permission|permit to work|autorizad|permiso de trabajo|permiso para trabajar|puedes trabajar|derecho a trabajar/i, key: 'authorized', choice: true },
  { re: /sponsor|visa|patrocin/i, key: 'sponsorship', choice: true },
  // Currency picker that sits beside a salary field (radio or select). Before the salary rule
  // so a legend like "Salary currency" picks a currency, not the salary figure.
  { re: /currency|moneda|divisa/i, key: 'currency' },
  { re: /salary|compensation|expected pay|pretensiones|salarial|remuneraci/i, key: 'salary_target' },
  { re: /notice period|availab|disponibilidad|preaviso/i, key: 'notice' },
  { re: /how did you (hear|find out|learn|know)|d[oó]nde.*conoci|c[oó]mo.*conoci|source of application/i, key: 'hear_about' },
  { re: /english/i, key: 'english_level' },
  { re: /degree|education|estudios|titulaci/i, key: 'education' },
];

function resolveAnswer(label, ans) {
  const L = label.toLowerCase();
  for (const r of RULES) {
    if (r.re.test(L)) {
      if (r.key === 'authorized') {
        if (/united states|u\.s\.|\busa\b|\bus\b/i.test(L)) return { value: ans.authorized_us || 'No', choice: true };
        return { value: ans.authorized_spain || 'Yes', choice: true };
      }
      if (r.key === 'sponsorship') return { value: ans.sponsorship || 'No', choice: true };
      if (r.key === 'remote_work') return { value: ans.remote_ok || 'Yes', choice: true };
      if (r.key === '__years_tech') {
        // Years of experience with a SPECIFIC technology. Answer only from an honest,
        // user-provided years_by_tech map; else fall back to the core C#/.NET or AI numbers we
        // actually hold; otherwise LEAVE BLANK (return null) so the human fills an honest value
        // — never overstate (e.g. ".NET Core" is younger than a 20-year career).
        const map = {};
        for (const [k, val] of Object.entries(ans.years_by_tech || {})) map[String(k).toLowerCase()] = val;
        let bestK = null;
        for (const k of Object.keys(map)) if (k && L.includes(k) && (!bestK || k.length > bestK.length)) bestK = k;
        if (bestK) return { value: String(map[bestK]), choice: false };
        if (/(c#|\.net|dotnet)/i.test(L) && !/core/i.test(L) && ans.years_dotnet) return { value: String(ans.years_dotnet), choice: false };
        if (/(\bai\b|\bia\b|machine learning|\bml\b|\bllm\b|genai|generative|\brag\b|deep learning)/i.test(L) && ans.years_ai) return { value: String(ans.years_ai), choice: false };
        return null;
      }
      if (r.key === '__dotnet_exp') {
        // Parse the asked threshold (e.g. "+5", "at least 3", "más de 5 años"); answer Yes
        // only if it's within the candidate's .NET years, otherwise pause for a human.
        const m = L.match(/(?:\+\s*|m[aá]s de\s*|al menos\s*|at least\s*|more than\s*|minimum\s*|m[ií]nimo\s*)(\d+)/) || L.match(/(\d+)\s*\+?\s*(?:años?|years?)/);
        const need = m ? parseInt(m[1], 10) : 0;
        const have = parseInt(ans.years_dotnet, 10) || 0;
        if (need > have) return null;
        return { value: 'Yes', choice: true };
      }
      const v = ans[r.key];
      if (v !== undefined && v !== null && v !== '') return { value: String(v), choice: !!r.choice };
    }
  }
  return null;
}

// Runs in the page: tag modal root, return current step heading + enumerated fields.
function enumerateInPage() {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  // Modal root = nearest ancestor of a footer action button that also has a heading.
  const footBtn = Array.from(document.querySelectorAll('button')).find((b) =>
    /^(next|continue to next step|review|review your application|submit application|enviar solicitud|revisar|siguiente)$/i.test(
      norm(b.getAttribute('aria-label') || b.textContent)));
  let root = footBtn;
  while (root && !(root.querySelector('h2, h3, [role="heading"]'))) root = root.parentElement;
  root = root || document.querySelector('form') || document.body;
  document.querySelectorAll('[data-ez-root]').forEach((e) => e.removeAttribute('data-ez-root'));
  root.setAttribute('data-ez-root', '1');

  const heading = norm((root.querySelector('h2, h3, [role="heading"]') || {}).textContent);

  const fields = [];
  let idx = 0;
  // Single inputs / selects / textareas with a resolvable label.
  root.querySelectorAll('input, select, textarea').forEach((el) => {
    const type = (el.getAttribute('type') || el.tagName).toLowerCase();
    if (['hidden', 'file', 'search', 'submit', 'button'].includes(type)) return;
    if (el.type === 'radio' || el.type === 'checkbox') return; // handled as choices below
    let label = '';
    const id = el.getAttribute('id');
    if (id) { const l = root.querySelector(`label[for="${CSS.escape(id)}"]`); if (l) label = norm(l.textContent); }
    if (!label) { const l = el.closest('label'); if (l) label = norm(l.textContent); }
    if (!label) label = norm(el.getAttribute('aria-label'));
    el.setAttribute('data-ez-field', String(idx));
    const options = el.tagName === 'SELECT' ? Array.from(el.options).map((o) => norm(o.textContent)) : null;
    fields.push({ i: idx, label, tag: el.tagName.toLowerCase(), type, options, value: norm(el.value), required: el.required || /\*/.test(label) });
    idx++;
  });
  // Choice groups (fieldset + radios).
  const choices = [];
  let gidx = 0;
  root.querySelectorAll('fieldset').forEach((fs) => {
    const radios = Array.from(fs.querySelectorAll('input[type=radio]'));
    if (!radios.length) return;
    fs.setAttribute('data-ez-group', String(gidx));
    // The fieldset text is often just "Yes No"; the real question sits in a preceding
    // sibling. Walk back to the nearest sibling with real text.
    const fsText = norm(fs.innerText);
    let legend = norm((fs.querySelector('legend, [role="heading"]') || {}).textContent);
    if (!legend) legend = norm(fs.getAttribute('aria-label'));
    if (!legend || /^(yes\s*no|no\s*yes|s[ií]\s*no|no\s*s[ií])$/i.test(legend)) {
      let p = fs.previousElementSibling, hops = 0;
      while (p && hops < 4 && norm(p.innerText).length < 6) { p = p.previousElementSibling; hops++; }
      legend = (p && norm(p.innerText)) || fsText;
    }
    const opts = radios.map((r, k) => {
      r.setAttribute('data-ez-choice', gidx + ':' + k);
      let lab = '';
      const id = r.getAttribute('id');
      if (id) { const l = document.querySelector(`label[for="${CSS.escape(id)}"]`); if (l) lab = norm(l.textContent); }
      if (!lab) { const l = r.closest('label'); if (l) lab = norm(l.textContent); }
      return { k, label: lab, value: norm(r.getAttribute('value')), checked: r.checked };
    });
    // If radios expose no label/value, derive option labels from the fieldset tokens ("Yes No").
    if (opts.every((o) => !o.label && !o.value)) {
      const toks = fsText.split(/\s+/).filter(Boolean);
      if (toks.length === opts.length) opts.forEach((o, i) => { o.label = toks[i]; });
    }
    choices.push({ g: gidx, legend, options: opts, answered: opts.some((o) => o.checked) });
    gidx++;
  });

  const footLabel = footBtn ? norm(footBtn.getAttribute('aria-label') || footBtn.textContent) : null;
  return { heading, fields, choices, footLabel };
}

(async () => {
  const a = parseArgs(process.argv);
  if (!a.id || !a.answers || !a.signalDir) {
    console.error(JSON.stringify({ error: 'need --id --answers --signalDir' }));
    process.exit(2);
  }
  const ans = JSON.parse(fs.readFileSync(a.answers, 'utf8'));
  const shotDir = a.shotDir || a.signalDir;
  fs.mkdirSync(a.signalDir, { recursive: true });
  fs.mkdirSync(shotDir, { recursive: true });
  const authFile = a.auth || path.join(__dirname, '..', '..', '.auth', 'linkedin-state.json');
  const writeState = (o) => fs.writeFileSync(path.join(a.signalDir, 'state.json'), JSON.stringify(o, null, 2), 'utf8');

  const browser = await chromium.launch({ headless: !!a.headless });
  const context = await browser.newContext({ storageState: authFile, viewport: { width: 1300, height: 940 } });
  const page = await context.newPage();
  await page.goto(`https://www.linkedin.com/jobs/view/${a.id}/`, { waitUntil: 'load' });
  await page.waitForTimeout(2500);

  // Guard: already applied / closed.
  const guard = await page.evaluate((closedRe) => {
    const t = document.querySelector('main')?.innerText || '';
    // The closed notice is in the job header, which can sit outside <main>: read the body up to
    // the description heading, as job-detail.js does.
    const body = document.body.innerText || '';
    const hIdx = body.search(/About the job|Sobre el empleo|Acerca del (empleo|puesto)|Descripción del empleo/i);
    return { alreadyApplied: /Application submitted|Solicitud enviada/i.test(t), closed: closedRe.test(hIdx > 0 ? body.slice(0, hIdx) : body) };
  }, CLOSED_RE);
  if (guard.closed) { emit('closed'); writeState({ status: 'closed' }); await browser.close(); return; }
  if (guard.alreadyApplied) { emit('already_applied'); writeState({ status: 'already_applied' }); await browser.close(); return; }

  await page.getByRole('button', { name: /easy apply to this job/i }).first().click()
    .catch(async () => { await page.getByRole('button', { name: /^easy apply$/i }).first().click().catch(() => {}); });
  await page.waitForTimeout(2000);

  const filledLog = [];
  let blocked = false;
  let unfilled = [];
  let coverUploaded = false;
  let resumeUploaded = false;
  const MAX_STEPS = 10;
  for (let step = 0; step < MAX_STEPS; step++) {
    const info = await page.evaluate(enumerateInPage);
    // Documents this step needs that we must not improvise: the page is held (no Next) so a
    // position-specific letter / the right document can be prepared and the run repeated.
    const holds = [];

    // Fill single fields.
    for (const f of info.fields) {
      if (!f.label) continue;
      if (f.value && f.type !== 'select') continue; // keep prefilled values
      const r = resolveAnswer(f.label, ans);
      if (!r) continue;
      const loc = page.locator(`[data-ez-field="${f.i}"]`);
      try {
        if (f.tag === 'select') {
          const opts = (f.options || []).filter((o) => o && !/^select an option|^selecciona/i.test(o));
          const v = r.value.toLowerCase();
          const target =
            opts.find((o) => o.toLowerCase() === v) ||
            opts.find((o) => o.toLowerCase().startsWith(v)) ||
            opts.find((o) => o.toLowerCase().includes(v)) ||
            (/^yes$/i.test(r.value) ? opts.find((o) => /^yes|^s[ií]/i.test(o)) : null) ||
            (/^no$/i.test(r.value) ? opts.find((o) => /^no/i.test(o)) : null);
          if (target) { await loc.selectOption({ label: target }); filledLog.push({ label: f.label, value: target }); }
          else { continue; } // unknown option set — leave for human
        } else {
          await loc.fill(r.value);
          filledLog.push({ label: f.label, value: r.value });
        }
      } catch {}
    }
    // Answer choice (radio) questions. Unlabeled/unmatched Yes-No compliance groups
    // default to "No" per the user's standing policy (still shown at the review pause).
    for (const c of info.choices) {
      if (c.answered) continue;
      const r = resolveAnswer(c.legend, ans);
      const lc = (t) => (t || '').toLowerCase();
      const isYes = (t) => /^(yes|s[ií]|true)/.test(lc(t));
      const isNo = (t) => /^(no|false)/.test(lc(t));
      const pick = (want) => {
        const w = lc(want);
        return c.options.find((o) => {
          const t = lc(o.label || o.value);
          if (!t) return false;
          if (/^(yes|s[ií]|true)/.test(w)) return isYes(t);   // Yes matches "Sí"
          if (/^(no|false)/.test(w)) return isNo(t);
          return t.startsWith(w);
        });
      };
      let opt = r ? pick(r.value) : null;
      // Safe fallback: ONLY an unresolved conflict/compliance question defaults to "No".
      // Any other unknown Yes/No is left unanswered (the run pauses for a human).
      if (!opt && !r && /relationship|conflict|competitor|government|shareholder|board member|referred|family/i.test(c.legend || '')) {
        opt = pick('No');
      }
      if (!opt) continue;
      const labelText = (opt.label || opt.value || '').trim();
      let clicked = false;
      // Primary: click the visible option label within the group (drives React state reliably).
      if (labelText) {
        const esc = labelText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        try {
          await page.locator(`[data-ez-group="${c.g}"]`).getByText(new RegExp(`^\\s*${esc}\\s*$`, 'i')).first().click({ timeout: 2500 });
          clicked = true;
        } catch {}
      }
      // Fallback: native in-page click on the hidden radio input.
      if (!clicked) {
        try {
          await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (el) { el.click(); el.dispatchEvent(new Event('change', { bubbles: true })); }
          }, `[data-ez-choice="${c.g}:${opt.k}"]`);
          clicked = true;
        } catch {}
      }
      if (clicked) filledLog.push({ q: (c.legend || '[unlabeled]').slice(0, 70), value: labelText });
    }
    // Cover letter textarea. Every letter is written for THIS position. LinkedIn pre-fills the
    // box with the letter from your LAST Easy Apply (addressed to that other company), so a
    // prefilled value is never kept: it is replaced by answers.cover_letter. With no letter
    // supplied, the prefill is cleared and the step is HELD (needs_cover_letter), even when
    // the slot is optional, so a position-specific letter gets written and the run repeated.
    let letterSlot = false;
    for (const f of info.fields) {
      if (f.tag !== 'textarea' || !/cover|letter|carta|motivaci/i.test(f.label || '')) continue;
      letterSlot = true;
      const loc = page.locator(`[data-ez-field="${f.i}"]`);
      try {
        if (ans.cover_letter) {
          // f.value is whitespace-normalized by enumerateInPage, so compare normalized.
          if (f.value && f.value === ans.cover_letter.replace(/\s+/g, ' ').trim()) continue;
          if (f.value) emit('stale_letter_replaced', { step, label: f.label, preview: f.value.slice(0, 80) });
          await loc.fill(ans.cover_letter);
          filledLog.push({ label: f.label, value: '[cover letter]' });
        } else {
          if (f.value) {
            emit('stale_letter_cleared', { step, label: f.label, preview: f.value.slice(0, 80) });
            await loc.fill('');
            filledLog.push({ label: f.label, value: '[cleared stale prefill]' });
          }
          emit('needs_cover_letter', { step, label: f.label, kind: 'text' });
          holds.push(`${f.label} (write one for this position)`);
        }
      } catch {}
    }
    // Other free-text message boxes ("additional information", "message") only when empty.
    if (ans.cover_letter) {
      for (const f of info.fields) {
        if (f.tag === 'textarea' && !f.value && !/cover|letter|carta|motivaci/i.test(f.label || '') && /message|additional/i.test(f.label || '')) {
          try { await page.locator(`[data-ez-field="${f.i}"]`).fill(ans.cover_letter); filledLog.push({ label: f.label, value: '[cover letter]' }); } catch {}
        }
      }
    }

    // Document upload — Résumé vs CV. LinkedIn's attach button is hard-coded to the English
    // "Upload resume" regardless of the posting's language, so it is NOT a reliable signal of
    // what the employer wants: a Spanish form asks for a "Currículum*" (a CV) through that same
    // English button. The authoritative signal is the required-field *label* — the text marked
    // mandatory with '*'. We read that label (preferring the '*'-marked one), classify it, and
    // only fall back to the button's own text if no labelled field names a document. So
    // "Currículum" / "CV" → attach the default CV; only a genuine "Resume/Résumé" forces a
    // résumé. See scripts/common/classify-doc-field.js and the CV-vs-Résumé flow.
    let docKind = 'unknown', wantResume = false, docAsk = null;
    if (!resumeUploaded) {
      const doc = await page.evaluate(() => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const root = document.querySelector('[data-ez-root]') || document.querySelector('form') || document.body;
        const DOC_WORD = /(curr[ií]cul(?:um|o)(?:\s+vitae)?|curriculum\s+vitae|\bcv\b|\br[eé]sum[eé])/i;
        // Is there a document upload control on this step at all (any language)?
        const upCtl = [...root.querySelectorAll('button, label')].find((b) => {
          const t = norm(b.getAttribute('aria-label') || b.textContent);
          return /(upload|attach|select|subir|adjuntar|cargar)/i.test(t) &&
                 (DOC_WORD.test(t) || /\b(document|file|archivo|fichero)\b/i.test(t));
        });
        // The employer's real ask: a short text element naming a document. The one marked
        // required with '*' is the field the form is actually asking for, so it wins over the
        // fixed English button text.
        const labelled = [...root.querySelectorAll('p, label, legend, span, h2, h3, h4, [role="heading"]')]
          .map((el) => norm(el.textContent))
          .filter((t) => t && t.length < 60 && DOC_WORD.test(t));
        let label = labelled.find((t) => /\*/.test(t)) || labelled[0] ||
                    (upCtl ? norm(upCtl.getAttribute('aria-label') || upCtl.textContent) : '');
        label = label.replace(/\s*\*+\s*$/, '').trim();   // strip the required marker
        return { present: !!upCtl || !!label, label, hasUpload: !!upCtl };
      });
      if (doc.present) {
        docAsk = doc;
        docKind = classifyDocField(doc.label);
        emit('doc_field', { step, label: doc.label, kind: docKind });
        // Attach a résumé ONLY when the field's own label is classified as a résumé. A CV /
        // Currículum ask — or an ambiguous label we couldn't classify — defaults to the CV,
        // the safe, complete document.
        wantResume = docKind === 'resume';
        if (wantResume && ans.resume_upload && doc.hasUpload) {
          const upBtn = page.getByRole('button', {
            name: /upload (resume|cv|your resume|curriculum)|subir (cv|curr[ií]culum)|adjuntar (cv|curr[ií]culum|resume)/i,
          }).first();
          try {
            const [chooser] = await Promise.all([
              page.waitForEvent('filechooser', { timeout: 5000 }),
              upBtn.click(),
            ]);
            await chooser.setFiles(path.resolve(ans.resume_upload));
            await page.waitForTimeout(2000);
            resumeUploaded = true;
            filledLog.push({ label: 'Résumé (uploaded)', value: path.basename(ans.resume_upload) });
          } catch {}
        } else if (wantResume && !ans.resume_upload) {
          // A résumé is asked for but none is prepared. HOLD the step: LinkedIn auto-selects
          // the most recently used file, so advancing would send whatever that is (the CV).
          emit('needs_resume', { step, label: doc.label });
        }
        if (wantResume && !resumeUploaded) holds.push(`${doc.label} (attach a résumé for this position)`);
      }
    }

    // Ensure the intended CV is the selected document when the field is a CV ask (or we
    // did not upload a résumé). LinkedIn auto-selects the most recently uploaded file,
    // which may be a doc left over from a prior application.
    // The CV radio's state: 'checked', 'unchecked' (tagged data-ez-cv), or 'missing'.
    const cvRadioState = (hint) => page.evaluate((h) => {
      const re = new RegExp(h, 'i');
      const radios = [...document.querySelectorAll('input[type=radio]')];
      for (const r of radios) {
        let node = r, txt = '';
        for (let i = 0; i < 5 && node; i++) { txt = (node.innerText || '').replace(/\s+/g, ' '); if (re.test(txt)) break; node = node.parentElement; }
        if (re.test(txt)) { if (!r.checked) { r.setAttribute('data-ez-cv', '1'); return 'unchecked'; } return 'checked'; }
      }
      return 'missing';
    }, hint);
    let cvState = 'missing';
    if (ans.cv_filename_hint && !resumeUploaded && !wantResume) {
      try {
        cvState = await cvRadioState(ans.cv_filename_hint);
        if (cvState === 'unchecked') {
          const cvLoc = page.getByText(new RegExp(ans.cv_filename_hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')).first();
          const ok = await cvLoc.click({ timeout: 2000 }).then(() => true).catch(() => false);
          if (!ok) await page.evaluate(() => { const el = document.querySelector('[data-ez-cv]'); if (el) { el.click(); el.dispatchEvent(new Event('change', { bubbles: true })); } });
          cvState = await cvRadioState(ans.cv_filename_hint);
          if (cvState === 'checked') filledLog.push({ label: 'Resume (CV) selected', value: ans.cv_filename_hint });
        }
      } catch {}
    }
    // A CV ask (or an unclassifiable one) on a step with a document picker: HOLD unless the CV
    // is confirmed selected, so a file left over from another application (e.g. a résumé
    // tailored for a different posting) is never sent in its place.
    if (docAsk && docAsk.hasUpload && !wantResume && cvState !== 'checked') {
      emit('needs_cv', { step, label: docAsk.label, hint: ans.cv_filename_hint || null });
      holds.push(`${docAsk.label || 'Document'} (select the CV)`);
    }

    // Upload a cover-letter file if this page offers it (optional slot). No letter prepared and
    // no letter textarea on this step either -> HOLD, same as the textarea case.
    const coverBtn = page.getByRole('button', { name: /upload cover letter|adjuntar (la )?carta|subir carta/i }).first();
    if (!coverUploaded && !ans.cover_letter_pdf && !letterSlot && await coverBtn.isVisible({ timeout: 800 }).catch(() => false)) {
      emit('needs_cover_letter', { step, label: 'Cover letter', kind: 'file' });
      holds.push('Cover letter upload (write one for this position)');
    }
    if (ans.cover_letter_pdf && !coverUploaded) {
      const btn = coverBtn;
      if (await btn.isVisible({ timeout: 800 }).catch(() => false)) {
        try {
          const [chooser] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: 5000 }),
            btn.click(),
          ]);
          await chooser.setFiles(path.resolve(ans.cover_letter_pdf));
          await page.waitForTimeout(1500);
          coverUploaded = true;
          filledLog.push({ label: 'Cover letter (file)', value: path.basename(ans.cover_letter_pdf) });
        } catch {}
      }
    }

    const shot = path.join(shotDir, `step-${step}.png`);
    await page.screenshot({ path: shot }).catch(() => {});
    emit('step', { step, heading: info.heading, foot: info.footLabel, fields: info.fields.map((f) => ({ label: f.label, tag: f.tag, options: f.options })), choices: info.choices.map((c) => ({ legend: c.legend, options: c.options.map((o) => o.label) })), shot });

    const isFinal = info.footLabel && /submit application|enviar solicitud/i.test(info.footLabel);
    // The review page only summarises earlier choices (no fields, no radios) yet still names
    // the document ("Currículum"), so document holds there would be false alarms.
    const isSummary = isFinal && !info.fields.length && !info.choices.length;

    // A held document stops the run on THIS page (before Next), like a blocked required field.
    if (holds.length && !isSummary) {
      blocked = true;
      unfilled = holds;
      const shotH = path.join(shotDir, `blocked-${step}.png`);
      await page.screenshot({ path: shotH }).catch(() => {});
      emit('needs_input', { step, heading: info.heading, shot: shotH, unfilled: holds });
      break;
    }

    if (isFinal) break;

    // Advance.
    // Signature of the current page's content (headings + footer + field/choice labels).
    // Comparing field SETS avoids the false "blocked" when consecutive pages share the
    // same heading and "Next" button (e.g. contact page -> resume page).
    const sig = (x) => JSON.stringify([x.heading, x.footLabel, x.fields.map((f) => f.label), x.choices.map((c) => c.legend)]);
    const before = sig(info);
    await page.getByRole('button', { name: /^(next|continue to next step|review|review your application|siguiente|revisar)$/i }).first().click().catch(() => {});
    await page.waitForTimeout(1600);
    const afterInfo = await page.evaluate(enumerateInPage);
    const after = sig(afterInfo);
    if (after === before) {
      // Blocked: a required field we couldn't confidently fill remains. Hand to human.
      blocked = true;
      unfilled = await page.evaluate(() => {
        const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
        const root = document.querySelector('[data-ez-root]') || document.body;
        const out = [];
        root.querySelectorAll('input, select, textarea').forEach((el) => {
          const type = (el.getAttribute('type') || el.tagName).toLowerCase();
          if (['hidden', 'file', 'search', 'submit', 'button', 'radio'].includes(type)) return;
          const empty = el.tagName === 'SELECT' ? (!el.value || /select an option|selecciona/i.test(el.options[el.selectedIndex]?.text || '')) : !el.value;
          const req = el.required || (el.getAttribute('aria-required') === 'true');
          if (empty && req) {
            let label = '';
            const id = el.getAttribute('id');
            if (id) { const l = root.querySelector(`label[for="${CSS.escape(id)}"]`); if (l) label = norm(l.textContent); }
            if (!label) { const l = el.closest('label'); if (l) label = norm(l.textContent); }
            if (label) out.push(label);
          }
        });
        return [...new Set(out)];
      });
      const shot2 = path.join(shotDir, `blocked-${step}.png`);
      await page.screenshot({ path: shot2 }).catch(() => {});
      emit('needs_input', { step, heading: info.heading, shot: shot2, unfilled });
      break;
    }
  }

  // On the review screen, uncheck "Follow <company> to stay up to date with their page"
  // (user preference: never auto-follow). Only act when it is actually checked.
  try {
    const f = await page.evaluate(() => {
      const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const cb = [...document.querySelectorAll('input[type=checkbox]')].find((c) => {
        let n = c, t = '';
        for (let i = 0; i < 4 && n; i++) { t = norm(n.innerText); if (/follow .*(stay up to date|their page|page)/i.test(t)) break; n = n.parentElement; }
        return /follow .*(stay up to date|their page|page)/i.test(t);
      });
      if (!cb) return { found: false };
      cb.setAttribute('data-ez-follow', '1');
      const id = cb.getAttribute('id');
      let lab = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
      if (!lab) lab = cb.closest('label');
      if (lab) lab.setAttribute('data-ez-follow-label', '1');
      return { found: true, checked: cb.checked, hasLabel: !!lab };
    });
    if (f.found && f.checked) {
      let done = false;
      if (f.hasLabel) done = await page.locator('[data-ez-follow-label]').click({ timeout: 2000 }).then(() => true).catch(() => false);
      if (!done) await page.locator('[data-ez-follow]').click({ force: true, timeout: 2000 }).catch(() => {});
      const still = await page.evaluate(() => { const el = document.querySelector('[data-ez-follow]'); return el ? el.checked : false; });
      if (still) await page.evaluate(() => { const el = document.querySelector('[data-ez-follow]'); if (el) { el.click(); el.dispatchEvent(new Event('change', { bubbles: true })); } });
      filledLog.push({ label: 'Follow company', value: 'unchecked' });
    }
  } catch {}

  // Review / approval gate (single source of truth — reflects whether we're blocked).
  const reviewShot = path.join(shotDir, 'review.png');
  await page.screenshot({ path: reviewShot }).catch(() => {});
  const status = blocked ? 'needs_input' : 'ready_for_approval';
  emit(status, { filled: filledLog, unfilled, shot: reviewShot, signalDir: a.signalDir });
  writeState({ status, filled: filledLog, unfilled, shot: reviewShot });

  const approveFile = path.join(a.signalDir, 'APPROVE');
  const abortFile = path.join(a.signalDir, 'ABORT');
  const deadline = Date.now() + (parseInt(a.timeoutMs, 10) || 900000);
  let decision = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(approveFile)) { decision = 'approve'; break; }
    if (fs.existsSync(abortFile)) { decision = 'abort'; break; }
    await page.waitForTimeout(2000);
  }

  if (decision === 'approve') {
    // Advance through any remaining Next/Review steps (you may have completed fields
    // during the pause), then submit — only if a real Submit button is reached.
    let submitted = false;
    for (let i = 0; i < 8 && !submitted; i++) {
      const submitBtn = page.getByRole('button', { name: /submit application|enviar solicitud/i }).first();
      if (await submitBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await submitBtn.click().catch(() => {});
        submitted = true;
        break;
      }
      const nextBtn = page.getByRole('button', { name: /^(next|continue to next step|review|review your application|siguiente|revisar)$/i }).first();
      if (await nextBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await nextBtn.click().catch(() => {});
        await page.waitForTimeout(1200);
      } else {
        break; // stuck on a validation block — do not force
      }
    }
    await page.waitForTimeout(3000);
    const done = await page.evaluate(() => /application sent|was sent to|solicitud enviada|application submitted|you'?ve applied|hemos enviado/i.test(document.body.innerText || ''));
    const confShot = path.join(shotDir, 'confirmation.png');
    await page.screenshot({ path: confShot }).catch(() => {});
    if (submitted) {
      emit('applied', { confirmed: done, shot: confShot });
      writeState({ status: 'applied', confirmed: done, filled: filledLog, shot: confShot });
    } else {
      emit('submit_failed', { note: 'Could not reach Submit — a required field is still empty on the form.', shot: confShot });
      writeState({ status: 'submit_failed', filled: filledLog, shot: confShot });
    }
  } else if (decision === 'abort') {
    await page.getByRole('button', { name: /dismiss/i }).first().click().catch(() => {});
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: /discard/i }).first().click().catch(() => {});
    emit('aborted');
    writeState({ status: 'aborted', filled: filledLog });
  } else {
    emit('timeout');
    writeState({ status: 'timeout', filled: filledLog });
  }
  await browser.close();
})().catch((err) => { console.error('ERROR:', err); emit('error', { message: String(err) }); process.exit(1); });
