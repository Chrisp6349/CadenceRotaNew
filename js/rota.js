// -----------------------------------------------------------------------
// rota.js
// The merged core: one grid, driven by the department's own theatre
// list, that renders editable (dropdowns) for editors/admins and
// read-only (plain text) for viewers. This replaces the separate
// Rota Manager (edit) and Rota Viewer (read-only) apps.
//
// Allocation keys keep the old flat-key shape so the data model stays
// familiar: "<Day>_<theatreId>_odp1", "<Day>_support1", "<Day>_oncall_odp"
// etc. — but theatreId now comes from the department's own configurable
// theatre list instead of being hardcoded (t1/t2/t4/t5/cath).
// -----------------------------------------------------------------------

import { db, doc, getDoc, setDoc, collection, addDoc, serverTimestamp } from "./firebase-init.js";
import { statusLabel, FLAGGED_STATUSES } from "./healthroster-import.js";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const WEEKENDS = ["Saturday", "Sunday"];

export function mondayOfCurrentWeek() {
  let d = new Date();
  let day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day);
  return d.toISOString().split("T")[0];
}

function suffix(n) {
  if (n % 100 >= 11 && n % 100 <= 13) return n + "th";
  switch (n % 10) { case 1: return n + "st"; case 2: return n + "nd"; case 3: return n + "rd"; default: return n + "th"; }
}

function isoPlusDays(mondayIso, i) {
  const d = new Date(mondayIso + "T00:00:00");
  d.setDate(d.getDate() + i);
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

// ---- Firestore read/write ------------------------------------------------
export async function loadWeek(deptId, weekStart) {
  const snap = await getDoc(doc(db, "departments", deptId, "weeks", weekStart));
  return snap.exists() ? snap.data() : { data: {}, published: false };
}

// Turns a "<Day>_<suffix>" key into a human-readable field name for the
// audit log — same key-shape knowledge as insights.js's classify(), but
// covering every field (list types, sessions, from-home) since all of
// them matter for an audit trail, not just person placements.
function describeField(day, suffix, theatres) {
  let m = suffix.match(/^(.+)_note$/);
  if (m) return `${describeField(day, m[1], theatres)} note`;
  m = suffix.match(/^(.+)_odp([12])$/);
  if (m) {
    const t = theatres.find(x => x.id === m[1]);
    if (t) return `${day} ${t.name} SODP${m[2]}`;
  }
  m = suffix.match(/^(.+)_anaes$/);
  if (m) {
    if (m[1] === "oncall") return `${day} On call Anaesthetist`;
    if (m[1] === "wl") return `${day} Weekend waiting list Anaesthetist`;
    const t = theatres.find(x => x.id === m[1]);
    if (t) return `${day} ${t.name} Anaesthetist`;
  }
  m = suffix.match(/^(.+)_list$/);
  if (m) {
    if (m[1] === "support") return `${day} Support list type`;
    const t = theatres.find(x => x.id === m[1]);
    if (t) return `${day} ${t.name} list type`;
  }
  if (/^support[123]$/.test(suffix)) return `${day} Support ${suffix.slice(-1)}`;
  if (suffix === "oncall_odp") return `${day} On call SODP`;
  if (suffix === "oncall_extra") return `${day} On call extra`;
  if (suffix === "oncall_home") return `${day} On call — from home`;
  if (suffix === "oncall_odp1" || suffix === "oncall_odp2") return `${day} On call SODP ${suffix.slice(-1)}`;
  if (suffix === "oncall_session1" || suffix === "oncall_session2") return `${day} On call session ${suffix.slice(-1)}`;
  if (suffix === "wl_odp") return `${day} Weekend waiting list SODP`;
  return `${day} ${suffix}`;
}

function formatVal(v) {
  if (v === true) return "Yes";
  if (!v) return "";
  return String(v);
}

// Notes are free text someone types in the moment (see field()'s
// `notable` option below) rather than a name picked from a controlled
// staff list, so unlike every other value in this file they need
// escaping before going into innerHTML — otherwise a stray `<` or `"`
// in a note would break the markup instead of just printing oddly.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Diffs the previous saved version against the new one, field by field,
// for the audit log. Booleans (the from-home checkbox) and strings are
// both handled — anything falsy on either side is treated as "empty".
function diffRota(oldData, newData, theatres) {
  const keys = new Set([...Object.keys(oldData || {}), ...Object.keys(newData || {})]);
  const changes = [];
  keys.forEach(k => {
    const oldV = oldData?.[k], newV = newData?.[k];
    if (formatVal(oldV) === formatVal(newV)) return;
    const m = k.match(/^([A-Za-z]+)_(.+)$/);
    if (!m) return;
    changes.push({ field: describeField(m[1], m[2], theatres), from: formatVal(oldV), to: formatVal(newV) });
  });
  return changes;
}

// `theatres` and `displayName` are only used to build a readable audit
// log entry — omit them (e.g. from older call sites) and saving still
// works, it just skips logging.
export async function saveWeek(deptId, weekStart, data, publish, uid, theatres = [], displayName = "") {
  const ref = doc(db, "departments", deptId, "weeks", weekStart);
  const prevSnap = await getDoc(ref);
  const prevData = prevSnap.exists() ? (prevSnap.data().data || {}) : {};

  await setDoc(ref, {
    data,
    published: !!publish,
    updatedAt: new Date().toISOString(),
    updatedBy: uid
  }, { merge: true });

  if (!theatres.length) return; // no theatre list passed in — can't describe fields, skip logging
  const changes = diffRota(prevData, data, theatres);
  if (!changes.length) return;

  await addDoc(collection(db, "departments", deptId, "auditLog"), {
    weekStart,
    uid,
    displayName,
    action: publish ? "published" : "saved a draft of",
    changeCount: changes.length,
    changes: changes.slice(0, 20),
    truncated: changes.length > 20,
    timestamp: serverTimestamp()
  });
}

// The Atrium identifies consultants by initials (e.g. "PJ"); Cadence's
// own anaesthetist dropdowns use full names. Resolves one against the
// anaesInitials map built from Staff Admin (department.js's
// buildAnaesthetistInitialsMap()) so a CADEX import can select the right
// person automatically instead of just showing raw initials. No match
// found — the initials aren't set up in Staff yet, or it's a locum with
// no Cadence record at all — falls back to the raw initials as-is.
function resolveCadexAnaesthetist(raw, anaesInitials) {
  const resolved = anaesInitials[raw.trim().toUpperCase()];
  return { value: resolved || raw, matched: !!resolved };
}

// A CADEX-imported value not yet reflected in the local field shows as
// a small badge with an Apply button (editors/admins only) — never
// written into `rota` automatically here (applyCadexAuto() above
// handles the automatic case separately), so a stale import can never
// silently overwrite something a person already typed in (see the
// CADEX proposal, guiding principle 9). Once the field already matches
// what The Atrium sent — the common case now that most fields
// auto-apply — there's nothing to look at, so nothing is shown at all;
// a badge on every already-correct field would just be noise.
function cadexBadge(fkey, importedRaw, currentVal, editable, anaesInitials) {
  if (!importedRaw) return "";
  const { value: applyValue, matched } = resolveCadexAnaesthetist(importedRaw, anaesInitials);
  if (applyValue === currentVal) {
    return "";
  }
  const applyBtn = editable
    ? `<button type="button" class="cadex-apply" data-apply-key="${fkey}" data-apply-value="${applyValue}">Apply</button>`
    : "";
  if (!matched) {
    return `<span class="cadex-badge cadex-unmatched" title="No anaesthetist in Staff has the CADEX initials &quot;${importedRaw}&quot; — add them in Administration, or Apply to store the initials as-is">CADEX: ${importedRaw} (no match)${applyBtn}</span>`;
  }
  return `<span class="cadex-badge" title="Imported from The Atrium, not yet applied here">CADEX: ${applyValue}${applyBtn}</span>`;
}

// CICU has no equivalent field in Cadence's own rota — it's purely a
// read-only import from The Atrium, shown alongside on-call info rather
// than tied to any editable box.
function cicuReadout(cicuVal, anaesInitials) {
  if (!cicuVal) return "";
  const { value } = resolveCadexAnaesthetist(cicuVal, anaesInitials);
  return `<span class="cadex-badge cadex-readonly" title="From The Atrium">CICU: ${value}</span>`;
}

// ---- Grid rendering --------------------------------------------------------
// `dept`   = department doc (listOptions, extraOnCall, bankHolidays)
// `theatres` = [{id, name}, ...] in display order
// `staff`  = { odps: [...], anaesthetists: [...] }
// `rota`   = the flat key/value object for the week
// `editable` = true for editor/admin, false for viewer
// `cadex`  = optional CADEX imports, keyed by lowercase day, e.g.
//            { monday: { "Theatre 1": "PJ", "On Call": "NM", "CICU": "VR" }, ... }
//            (see functions/cadex-mapping.js mapAtriumConsultants()) — omit
//            or pass null/undefined when there's no import yet.
// `anaesInitials` = optional { "PJ": "Mr P Jones", ... } map (see
//            department.js's buildAnaesthetistInitialsMap()), used to
//            resolve `cadex`'s raw initials to a full Cadence name.
// `showBooked` = when true, the same-day double-booking check is
//            switched off across every field (see the "Show staff
//            already booked" toggle in rota.html) — for a genuine
//            back-to-back booking, e.g. an AM list in one theatre and
//            a PM list in another. A per-field version of this was
//            tried first but ended up showing on nearly every field
//            any time the day had a reasonable amount of staffing, so
//            it's a single page-level toggle instead.
// SODPs and anaesthetists already placed somewhere that day (any
// theatre, support1-3) — excludes on call and the weekend waiting list,
// same as renderGrid()'s own used() below, which this now also calls,
// so anywhere else offering an ODP/anaesthetist picker for a single
// slot — e.g. the corridor board's own quick theatre-editor — hides the
// same people the full rota grid would, instead of re-deriving the rule
// by hand.
export function usedOdpsAndAnaes(rota, day) {
  let o = [], a = [];
  Object.entries(rota).forEach(([k, v]) => {
    if (!k.startsWith(day + "_") || !v || k.includes("oncall") || k.includes("_list") || k.endsWith("_note")) return;
    k.includes("_anaes") ? a.push(v) : o.push(v);
  });
  return { o, a };
}

export function renderGrid({ weekStart, dept, theatres, staff, rota, editable, onChange, showBooked, cadex, anaesInitials = {}, availability }) {
  function used(day) {
    const { o, a } = usedOdpsAndAnaes(rota, day);
    return { o, a };
  }

  // `notable` adds an optional free-text note (e.g. "A/L AM" on someone
  // working a half-day) — stored as its own `${fkey}_note` key so it
  // never touches the actual selected value. Deliberately NOT a
  // permanently-visible input on every field (an early version tried
  // that and the grid became a wall of boxes) — instead a small icon
  // that's easy to ignore when there's nothing to say, and a one-click
  // prompt() to set/clear it, so adding a note is a single action
  // rather than a box you have to click into, type, then click away
  // from. A viewer/printout just gets the badge, never the icon.
  function field(day, key, list, type, restricted = true, placeholder, cadexTracked = false, hrOnCallTracked = false, notable = false) {
    const fkey = `${day}_${key}`;
    const current = rota[fkey] || "";
    const noteVal = notable ? (rota[`${fkey}_note`] || "") : "";
    if (!editable) {
      const ro = `<span class="ro-field">${current}</span>`;
      return noteVal ? `<div class="field-row">${ro}<span class="slot-note-badge">${escapeHtml(noteVal)}</span></div>` : ro;
    }
    const u = used(day);
    // The blank option shows the role name (e.g. "ODP", "Anaesthetist")
    // instead of being empty, so whoever's filling in the rota can tell
    // what each box is for before they've picked anyone.
    // `data-cadex`/`data-hravail` mark fields applyCadexAuto()/
    // applyAvailabilityAutoOnCall()/attachChangeHandlers() manage — see
    // those functions below for what that means.
       let h = `<select data-key="${fkey}" class="${current ? "" : "is-placeholder"}"${cadexTracked ? ' data-cadex="1"' : ""}${hrOnCallTracked ? ' data-hravail="1"' : ""}><option value="">${placeholder || ""}</option>`;

    [...list].sort().forEach(n => {
      let hide = false, dupe = "";
      if (restricted) {
        const usedElsewhere = (type === "odp" ? u.o.includes(n) : u.a.includes(n)) && n !== current;
        if (usedElsewhere) { if (showBooked) dupe = " — already booked today"; else hide = true; }
      }
      // Flagged from a HealthRoster import (Administration → Staff
      // availability) — still selectable (the import could be stale or
      // wrong), just visibly marked so it's not picked by accident.
      let availTag = "";
      if (type === "odp" || type === "anaes") {
        const status = availability?.[day]?.[n];
        if (FLAGGED_STATUSES.includes(status)) availTag = ` — ${statusLabel(status)}`;
      }
      if (!hide) h += `<option value="${n}" title="${n}"${availTag ? ' style="color:var(--ink-300)"' : ""} ${current === n ? "selected" : ""}>${n}${dupe}${availTag}</option>`;
    });
    // A saved value that isn't in the department's own staff list — most
    // often a name just applied from a CADEX import (see cadexBadge()
    // below), since The Atrium's consultants aren't part of Cadence's
    // own anaesthetist list — would otherwise vanish from the dropdown
    // even though it's still the value actually saved. Keep it visible.
    if (current && !list.includes(current)) {
      h += `<option title="${current}" selected>${current}</option>`;
    }
    h += "</select>";
    if (notable) {
      const noteKey = `${fkey}_note`;
      const btn = noteVal
        ? `<button type="button" class="slot-note-badge slot-note-btn" data-note-key="${noteKey}" title="Click to edit or remove this note">${escapeHtml(noteVal)}</button>`
        : `<button type="button" class="slot-note-add" data-note-key="${noteKey}" title="Add a note">
             <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
           </button>`;
      return `<div class="field-row">${h}${btn}</div>`;
    }
    return h;
  }

  function dayLabel(i) {
    const ds = isoPlusDays(weekStart, i);
    const d = new Date(ds + "T00:00:00");
    let txt = `${["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"][i]} ${suffix(d.getDate())}`;
    if (dept.bankHolidays && dept.bankHolidays[ds]) txt += `<br><span class="bh">BANK HOLIDAY</span>`;
    return txt;
  }

  // Who's NOT flagged (on leave/unavailable) from the HealthRoster
  // import counts as available — same "no reason not to pick them"
  // rule field() already uses for the dropdown flags. Only shown for a
  // day that was actually covered by an import (a day key present in
  // `availability`, even if nobody happened to be flagged that day) —
  // otherwise every SODP would show as "available" by default, which
  // isn't a real fact, just an absence of data.
  function availableSodpsHtml(day) {
    if (!availability || !(day in availability)) return "";
    // A positive match only — someone HealthRoster has no record for
    // that day ("unknown") isn't the same as confirmed working, so
    // they're left off this list even though field() still lets you
    // pick them (absence of data isn't a reason to block a choice).
    const dayData = availability[day];
    const names = [...staff.odps].filter(n => dayData[n] === "available").sort();
    return `<div class="day-available">
      <div class="day-available-label">Available SODPs</div>
      ${names.length ? names.join(", ") : `<span class="day-available-empty">None</span>`}
    </div>`;
  }

  function isToday(i) {
    return isoPlusDays(weekStart, i) === new Date().toISOString().split("T")[0];
  }

  function homeCheckbox(day) {
    const fkey = `${day}_oncall_home`;
    const checked = !!rota[fkey];
    if (!editable) {
      return checked ? `<span class="home-badge">FROM HOME</span>` : "";
    }
    return `<label class="home-check"><input type="checkbox" data-key="${fkey}" data-kind="checkbox" ${checked ? "checked" : ""}> From home</label>`;
  }

  function dayCadex(day) {
    return (cadex && cadex[day.toLowerCase()]) || {};
  }

  function theatreCell(day, theatreId, theatreName) {
    const anaesKey = `${theatreId}_anaes`;
    const fkey = `${day}_${anaesKey}`;
    const imported = dayCadex(day)[theatreName];
    return field(day, `${theatreId}_odp1`, staff.odps, "odp", true, "SODP", false, false, true)
      + field(day, `${theatreId}_odp2`, staff.odps, "odp", true, "SODP", false, false, true)
      + field(day, anaesKey, staff.anaesthetists, "anaes", true, "Anaesthetist", true, false, true)
      + cadexBadge(fkey, imported, rota[fkey], editable, anaesInitials)
      + field(day, `${theatreId}_list`, dept.listOptions || [], "list", false, "List type");
  }

  const theatreCols = theatres.map(t => `<th class="theatre-col">${t.name}</th>`).join("");

  let h = `<table class="rota-table"><tr><th>Day</th>${theatreCols}<th class="support-col">Support</th><th class="oncall-col">On Call</th></tr>`;
  WEEKDAYS.forEach((d, i) => {
    const cells = theatres.map(t => `<td>${theatreCell(d, t.id, t.name)}</td>`).join("");
    const onCallAnaesKey = `${d}_oncall_anaes`;
    h += `<tr${isToday(i) ? " class='today'" : ""}><td class="daycell">${dayLabel(i)}${availableSodpsHtml(d)}</td>${cells}<td>
        ${field(d, "support1", staff.odps, "odp", true, "SODP", false, false, true)}
        ${field(d, "support2", staff.odps, "odp", true, "SODP", false, false, true)}
        ${field(d, "support3", staff.odps, "odp", true, "SODP", false, false, true)}
        <br>${field(d, "support_list", dept.listOptions || [], "list", false, "List type")}
      </td><td>
        ${field(d, "oncall_odp", staff.odps, "odp", false, "SODP", false, true, true)}
        ${homeCheckbox(d)}
        ${field(d, "oncall_extra", dept.extraOnCall || ["", "EXTRA O/C"], "list", false, "Extra on-call")}
        ${field(d, "oncall_anaes", staff.anaesthetists, "anaes", false, "Anaesthetist", true, false, true)}
        ${cadexBadge(onCallAnaesKey, dayCadex(d)["On Call"], rota[onCallAnaesKey], editable, anaesInitials)}
        ${cicuReadout(dayCadex(d)["CICU"], anaesInitials)}
      </td></tr>`;
  });
  h += "</table>";

  let w = `<table class="rota-table weekend-table"><tr><th>Day</th><th>On Call SODP</th><th>On Call Anaesthetist</th><th>Waiting List</th></tr>`;
  WEEKENDS.forEach((d, i) => {
    const onCallAnaesKey = `${d}_oncall_anaes`;
    const wlAnaesKey = `${d}_wl_anaes`;
    w += `<tr${isToday(i + 5) ? " class='today'" : ""}><td class="daycell">${dayLabel(i + 5)}</td>
      <td>${field(d, "oncall_odp1", staff.odps, "odp", false, "SODP", false, true, true)}${field(d, "oncall_session1", ["ALL DAY","AM","PM"], "list", false, "Session")}<br>
          ${field(d, "oncall_odp2", staff.odps, "odp", false, "SODP", false, true, true)}${field(d, "oncall_session2", ["ALL DAY","AM","PM"], "list", false, "Session")}</td>
      <td>${field(d, "oncall_anaes", staff.anaesthetists, "anaes", false, "Anaesthetist", true, false, true)}
        ${cadexBadge(onCallAnaesKey, dayCadex(d)["On Call"], rota[onCallAnaesKey], editable, anaesInitials)}
        ${cicuReadout(dayCadex(d)["CICU"], anaesInitials)}
      </td>
      <td>${field(d, "wl_odp", staff.odps, "odp", false, "SODP", false, false, true)}${field(d, "wl_anaes", staff.anaesthetists, "anaes", false, "Anaesthetist", true, false, true)}
        ${cadexBadge(wlAnaesKey, dayCadex(d)["Waiting List"], rota[wlAnaesKey], editable, anaesInitials)}
      </td>
    </tr>`;
  });
  w += "</table>";

  return { weekdayHtml: h, weekendHtml: w };
}

// ---- Print grid ------------------------------------------------------------
// A dedicated, compact layout for the physical printout — matches the
// department's previous standalone rota app rather than reusing the
// on-screen editable grid's row shape (which needs room for 4 fields
// per theatre plus dropdown chrome that a printed page doesn't). Kept
// entirely separate from renderGrid() rather than adding print-mode
// branches to it, since the two now diverge in more than just
// editable-vs-read-only: anaesthetists print as initials, not full
// names, and the list type always prints when set — rarely picked,
// so worth flagging whenever it is, whether or not the theatre also
// has staff assigned.
//
// `staffList` = the raw staff docs (not the odps/anaesthetists arrays
// `staff` already splits out) — needed here to look up each
// anaesthetist's own `initials` field by their full name, the reverse
// direction from department.js's buildAnaesthetistInitialsMap().
export function renderPrintGrid({ weekStart, dept, theatres, staff, staffList, rota }) {
  const initialsByName = {};
  (staffList || []).forEach(s => {
    if (s.type === "anaesthetist" && s.initials) initialsByName[s.name] = s.initials.trim().toUpperCase();
  });
  function anaesInitials(name) {
    return name ? (initialsByName[name] || name) : "";
  }

  function notePrint(fkey) {
    const v = rota[`${fkey}_note`];
    return v ? `<div class="pr-note">${escapeHtml(v)}</div>` : "";
  }

  function dayLabel(i) {
    const ds = isoPlusDays(weekStart, i);
    const d = new Date(ds + "T00:00:00");
    let txt = `${["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"][i]}<br>${suffix(d.getDate())}`;
    if (dept.bankHolidays && dept.bankHolidays[ds]) txt += `<br><span class="bh">BANK HOLIDAY</span>`;
    return txt;
  }

  // List type always prints when set — it's rarely picked, so on the
  // occasions it is, that's worth flagging alongside the names, not
  // just standing in for them on an otherwise-empty theatre.
  function theatrePrintCell(day, theatreId) {
    const anaesKey = `${day}_${theatreId}_anaes`;
    const anaes = rota[anaesKey];
    const list = rota[`${day}_${theatreId}_list`] || "";
    let h = "";
    [1, 2].forEach(n => {
      const key = `${day}_${theatreId}_odp${n}`;
      if (rota[key]) h += `<div class="pr-name">${rota[key]}</div>${notePrint(key)}`;
    });
    if (anaes) h += `<div class="pr-init">${anaesInitials(anaes)}</div>${notePrint(anaesKey)}`;
    if (list) h += `<div class="pr-list">${list}</div>`;
    return h;
  }

  function supportPrintCell(day) {
    const list = rota[`${day}_support_list`] || "";
    let h = "";
    [1, 2, 3].forEach(n => {
      const key = `${day}_support${n}`;
      if (rota[key]) h += `<div class="pr-name">${rota[key]}</div>${notePrint(key)}`;
    });
    if (list) h += `<div class="pr-list">${list}</div>`;
    return h;
  }

  function oncallPrintCell(day) {
    const odpKey = `${day}_oncall_odp`;
    const anaesKey = `${day}_oncall_anaes`;
    const odp = rota[odpKey] || "";
    const home = !!rota[`${day}_oncall_home`];
    const extra = rota[`${day}_oncall_extra`] || "";
    const anaes = rota[anaesKey] || "";
    let h = odp ? `<div class="pr-name">${odp}${home ? ` <span class="pr-home">HOME</span>` : ""}</div>${notePrint(odpKey)}` : "";
    if (extra) h += `<div class="pr-extra">${extra}</div>`;
    if (anaes) h += `<div class="pr-init">${anaesInitials(anaes)}</div>${notePrint(anaesKey)}`;
    return h;
  }

  const theatreCols = theatres.map(t => `<th>${t.name}</th>`).join("");
  let h = `<table class="rota-table print-rota-table"><tr><th>Day</th>${theatreCols}<th>Support</th><th>On Call</th></tr>`;
  WEEKDAYS.forEach((d, i) => {
    const cells = theatres.map(t => `<td>${theatrePrintCell(d, t.id)}</td>`).join("");
    h += `<tr><td class="daycell">${dayLabel(i)}</td>${cells}<td>${supportPrintCell(d)}</td><td>${oncallPrintCell(d)}</td></tr>`;
  });
  h += "</table>";

  // Weekend on-call SODP can hold two people across the day (e.g. an AM
  // and a PM cover) — each prints on its own line with its session
  // tag, but only when a session other than the default "ALL DAY" was
  // actually picked, so the common single-person-all-day case doesn't
  // print a redundant "ALL DAY" label.
  function weekendOncallOdp(day) {
    const rows = [1, 2].map(n => {
      const key = `${day}_oncall_odp${n}`;
      const name = rota[key];
      if (!name) return "";
      const session = rota[`${day}_oncall_session${n}`] || "";
      return `<div class="pr-name">${name}${session && session !== "ALL DAY" ? ` <span class="pr-extra">${session}</span>` : ""}</div>${notePrint(key)}`;
    }).filter(Boolean);
    return rows.join("");
  }

  function weekendWaitingListCell(day) {
    const odpKey = `${day}_wl_odp`;
    const anaesKey = `${day}_wl_anaes`;
    const odp = rota[odpKey] || "";
    const anaes = rota[anaesKey] || "";
    return `${odp ? `<div class="pr-name">${odp}</div>${notePrint(odpKey)}` : ""}${anaes ? `<div class="pr-init">${anaesInitials(anaes)}</div>${notePrint(anaesKey)}` : ""}`;
  }

  let w = `<table class="rota-table print-rota-table weekend-table"><tr><th>Day</th><th>On Call SODP</th><th>On Call Anaesthetist</th><th>Waiting List</th></tr>`;
  WEEKENDS.forEach((d, i) => {
    const anaesKey = `${d}_oncall_anaes`;
    const anaes = rota[anaesKey] || "";
    w += `<tr><td class="daycell">${dayLabel(i + 5)}</td>
      <td>${weekendOncallOdp(d)}</td>
      <td>${anaes ? `<div class="pr-init">${anaesInitials(anaes)}</div>${notePrint(anaesKey)}` : ""}</td>
      <td>${weekendWaitingListCell(d)}</td>
    </tr>`;
  });
  w += "</table>";

  return { weekdayHtml: h, weekendHtml: w };
}

export function attachChangeHandlers(container, rota, onChange) {
  if (!container) return;
  container.querySelectorAll("select[data-key]").forEach(sel => {
    sel.addEventListener("change", () => {
      rota[sel.dataset.key] = sel.value;
      // A person touching a CADEX-tracked field — including clearing it
      // back to blank — is a deliberate choice. Recording that (rather
      // than leaving the flag unset) is what stops applyCadexAuto() from
      // re-filling it again next time CADEX data refreshes; see that
      // function below for the full flag scheme.
      if (sel.dataset.cadex) rota[`_cadexApplied_${sel.dataset.key}`] = false;
      // Same idea for an on-call SODP field applyAvailabilityAutoOnCall()
      // manages — a manual pick sticks until someone picks something else.
      if (sel.dataset.hravail) rota[`_hrOnCallApplied_${sel.dataset.key}`] = false;
      onChange && onChange();
    });
  });
  container.querySelectorAll("input[type=checkbox][data-key]").forEach(cb => {
    cb.addEventListener("change", () => {
      rota[cb.dataset.key] = cb.checked;
      onChange && onChange();
    });
  });
  // One click, one prompt, done — see field()'s `notable` comment above
  // for why this isn't a permanent input box instead.
  container.querySelectorAll("button[data-note-key]").forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.noteKey;
      const next = window.prompt("Note for this slot (leave blank to remove):", rota[key] || "");
      if (next === null) return; // cancelled — leave it as it was
      rota[key] = next.trim();
      onChange && onChange();
    });
  });
  // CADEX "Apply" buttons — copies an imported value from The Atrium
  // into the local field, same as if someone had picked it themselves,
  // and marks the field CADEX-managed so future imports keep it current
  // automatically until a person picks something else.
  container.querySelectorAll("button[data-apply-key]").forEach(btn => {
    btn.addEventListener("click", () => {
      rota[btn.dataset.applyKey] = btn.dataset.applyValue;
      rota[`_cadexApplied_${btn.dataset.applyKey}`] = true;
      onChange && onChange();
    });
  });
}

// Auto-fills CADEX-imported anaesthetist data into fields nobody has
// deliberately set, every time this runs (so newly-synced data appears
// as soon as the rota re-renders, not just on page load) — but never
// into a field a person has explicitly chosen a value for (including
// deliberately clearing one), and never an unmatched CADEX code (raw
// initials with no Staff Admin match stay a manual decision always).
//
// Only ever mutates the in-memory `rota` object passed in — nothing
// reaches Firestore until the editor saves, exactly like any other
// field they'd filled in by hand.
//
// Flag scheme, per field key `fkey` (e.g. "Monday_theatre-1_anaes"):
// rota[`_cadexApplied_${fkey}`] is `true` once CADEX has set it
// (kept current on every future sync), `false` once a person has
// touched it (never auto-filled again), or absent if nobody's ever
// touched it (safe to auto-fill the first time a match arrives). The
// leading underscore keeps these out of renderGrid's used()/diffRota's
// key parsing — both only recognise keys starting with a day name.
export function applyCadexAuto(rota, cadex, theatres, anaesInitials) {
  if (!cadex) return;

  function tryApply(fkey, importedRaw) {
    if (!importedRaw) return;
    const resolved = anaesInitials[importedRaw.trim().toUpperCase()];
    if (!resolved) return;
    const flagKey = `_cadexApplied_${fkey}`;
    if (rota[flagKey] === false) return; // a person owns this field now
    rota[fkey] = resolved;
    rota[flagKey] = true;
  }

  WEEKDAYS.forEach(day => {
    const dayData = cadex[day.toLowerCase()] || {};
    theatres.forEach(t => {
      if (t.name in dayData) tryApply(`${day}_${t.id}_anaes`, dayData[t.name]);
    });
    tryApply(`${day}_oncall_anaes`, dayData["On Call"]);
  });
  WEEKENDS.forEach(day => {
    const dayData = cadex[day.toLowerCase()] || {};
    tryApply(`${day}_oncall_anaes`, dayData["On Call"]);
    tryApply(`${day}_wl_anaes`, dayData["Waiting List"]);
  });
}

// Same idea as applyCadexAuto() above, but for the on-call SODP
// slot(s), sourced from a HealthRoster import instead of CADEX —
// oncallSODPs (see js/healthroster-import.js's buildWeeklyDocs()) is
// whoever's flagged OC/WEOC that day, in whatever order HealthRoster
// listed them. Weekdays have one slot; weekends have two, so the
// second name (if any) goes in the second slot. Flag scheme mirrors
// CADEX's exactly: `_hrOnCallApplied_${fkey}` is true once applied,
// false once a person's picked something else (never auto-filled
// again), absent if nobody's touched it yet.
export function applyAvailabilityAutoOnCall(rota, availability) {
  if (!availability) return;

  function tryApply(fkey, name) {
    if (!name) return;
    const flagKey = `_hrOnCallApplied_${fkey}`;
    if (rota[flagKey] === false) return; // a person owns this field now
    if (rota[fkey] === name) return;
    rota[fkey] = name;
    rota[flagKey] = true;
  }

  WEEKDAYS.forEach(day => {
    const names = availability[day]?.oncallSODPs || [];
    tryApply(`${day}_oncall_odp`, names[0]);
  });
  WEEKENDS.forEach(day => {
    const names = availability[day]?.oncallSODPs || [];
    tryApply(`${day}_oncall_odp1`, names[0]);
    tryApply(`${day}_oncall_odp2`, names[1]);
  });
}

export { WEEKDAYS, WEEKENDS, resolveCadexAnaesthetist };
