// Pull dialable leads from the hosted console into the dialing DB.
// Every NEWLY imported lead is marked `contacted` in the console, so the
// scraper's permanent suppression stops it from ever re-exporting elsewhere.
// A registry lead waits in the console until the scraper has had it for the
// registry hold (0049, 14 days unless changed in Settings); every other source
// comes in as soon as it is scraped.
import { ensureAuth, dialableLeads, leadsWithStatus, allLeadsPage, markContacted } from './lib/console.mjs'
import {
  supa, upsertLeads, statesOf, suppressLead, leadIdsBySourceId, logRun, registryHoldDays,
  refreshPlace, saveRefreshPlace,
} from './lib/supa.mjs'
import { holdUntil } from './lib/map.mjs'

// How many console rows go into one upsert. Small enough that the "which of these
// do we already have" lookup stays a short URL, big enough to not be chatty.
const WRITE_BATCH = 200

// A console contact_status that means this number must not be dialed here either,
// and what to call it on the suppression list. The console is the only place some
// of these are ever recorded — the owner marks a wrong number while looking at the
// lead over there — so honouring them is the whole point of the refresh pass.
const SUPPRESS_FOR = { do_not_call: 'dnc', wrong_number: 'wrong_number' }

// How much of the console's list one refresh pass reads. The hosted run has two
// seconds of CPU for everything it does. Reading the whole list came to need more than
// that as the list grew, and no pull finished from 24 October to 4 December 2026. At
// this size a run costs the same however long the list gets; with 107,000 leads the
// whole of it is read about every five and a half hours.
const REFRESH_PAGE = 1000
const REFRESH_PAGES = 5

// A mark the console takes but that never clears on our side would spin the flush
// loop below for ever, and it holds the one-sync-at-a-time flag while it spins, so
// every status write-back behind it would starve. Fifty ids a pass: this is a far
// bigger backlog than any real one, and past it something is wrong.
const MARK_PASSES_MAX = 200

export async function pull() {
  await ensureAuth()
  // First, so that nothing later in the run can stop a do-not-call from landing.
  const excluded = await suppressExcluded()
  const holdDays = await registryHoldDays()
  const now = Date.now()
  let news = 0
  const pulled = new Set()
  const unusable = []
  // When each registry lead left in the console may come in. Leaving it alone is
  // the whole of the hold: it is not marked contacted, so the console keeps
  // offering it, and the first pull after its day takes it like any other lead.
  const waiting = []
  for await (const page of dialableLeads()) {
    const ready = []
    for (const row of page) {
      const due = holdUntil(row, holdDays, now)
      if (due == null) ready.push(row)
      else waiting.push(due)
    }
    const left = page.length - ready.length
    if (!ready.length) {
      console.log(`  looked at ${page.length}: every one a registry lead still in its ${holdDays}-day hold`)
      continue
    }
    const r = await upsertLeads(ready, { markPending: true })
    news += r.changed
    unusable.push(...r.unusable)
    for (const id of r.ids.keys()) pulled.add(id)
    console.log(`  looked at ${r.looked} (new: ${r.imported.length}, changed: ${r.changed}, written: ${r.upserted})`
      + (left ? `; ${left} registry lead(s) left in the console for now` : ''))
  }
  // Before looking at what the console says about older leads, finish telling it
  // about these ones: that mark is what stops the scraper exporting them again.
  const { marked, note: markNote } = await flushContacted()
  if (marked) console.log(`  marked ${marked} as contacted in the console`)

  const back = await refreshImported(pulled)
  const notes = []
  if (excluded.length) notes.push(excludedNote(excluded))
  if (waiting.length) notes.push(holdNote(waiting, holdDays))
  if (unusable.length) notes.push(unusableNote(unusable, 'offered'))
  if (markNote) notes.push(markNote)
  if (back.detail) notes.push(back.detail)
  // The count is what came in, not what was written: the refresh pass below writes
  // every lead it recognises, and an owner watching this number needs to be able to
  // read 0 as "nothing came in".
  return { rows: news + back.written, detail: notes.join(' ') || null }
}

/** Tell the console about every lead still waiting to be marked contacted,
 *  including any that a failed earlier run left behind.
 *  Returns { marked, note } — the note is for the owner when it gave up. */
export async function flushContacted() {
  let n = 0
  for (let pass = 0; ; pass++) {
    if (pass >= MARK_PASSES_MAX) {
      const note = `Stopped marking leads contacted in the console after ${n}:`
        + ' they are not clearing on this side, so the rest waits for the next run.'
        + ' If this keeps happening, something is wrong with the console_mark_pending flag.'
      console.error(`  ${note}`)
      return { marked: n, note }
    }
    // one console request's worth at a time: a failure never leaves already-marked ids flagged
    const { data, error } = await supa.from('leads').select('source_id')
      .eq('console_mark_pending', true).not('source_id', 'is', null).limit(50)
    if (error) throw error
    if (!data?.length) return { marked: n, note: null }
    const ids = data.map((r) => r.source_id)
    await markContacted(ids)
    const { error: upErr } = await supa.from('leads').update({ console_mark_pending: false }).in('source_id', ids)
    if (upErr) throw upErr
    n += ids.length
  }
}

/** The registry leads left in the console this time, and when the first of them
 *  comes in: a pull that brought in fewer leads than the console shows should
 *  say why. */
export function holdNote(dues, days) {
  const next = new Date(Math.min(...dues)).toISOString().slice(0, 16).replace('T', ' ')
  return `${dues.length} registry lead(s) wait in the console until the scraper has had them ${days} days`
    + ` (Settings: "Registry leads held after scraping"); the next comes in after ${next} UTC.`
}

/** The console rows nobody could dial, named so the owner can go and fix them.
 *  Silence here is what let a do-not-call disappear: the row is skipped, and the
 *  number on it keeps being offered to agents. */
function unusableNote(rows, verb) {
  const named = rows.filter((r) => r.id != null).slice(0, 20).map((r) => r.id).join(', ')
  const which = named ? ` (console lead ${named}${rows.length > 20 ? ', and more' : ''})` : ''
  return `The console ${verb} ${rows.length} row(s) with no phone number anyone could dial${which},`
    + ' so nothing here was changed from them.'
    + ' Fix the number in the console and the lead comes in on the next sync.'
}

/** Every lead the console has told us not to call, put on the suppression list here.
 *
 *  Asked for by status, so the whole answer is a page or two and every run gets all of
 *  it. A lead the console marks do-not-call (or wrong number) must not merely be
 *  updated: the number goes on the suppression list, which is what keeps every lead we
 *  hold on that number out of every queue. This is read off the console's own row and
 *  acted on through a lookup by console id, because the row may be one we cannot
 *  otherwise use at all — a lead with no dialable number in the console still has a
 *  number here, and agents are still being handed it. Dropping it is how a do-not-call
 *  went missing. Returns what it actually suppressed. */
export async function suppressExcluded() {
  const told = []
  for (const status of Object.keys(SUPPRESS_FOR)) {
    for await (const page of leadsWithStatus(status)) {
      for (const row of page) {
        const reason = SUPPRESS_FOR[String(row.contact_status ?? '')]
        if (reason) told.push({ id: Number(row.id), reason })
      }
    }
  }
  const ids = await leadIdsBySourceId(told.map((t) => t.id))
  const work = told.filter((t) => ids.has(t.id)).map((t) => ({ ...t, leadId: ids.get(t.id) }))
  if (!work.length) return []

  const states = await statesOf(work.map((w) => w.leadId))
  const done = []
  for (const w of work) {
    // Already dealt with: redoing it every quarter of an hour changes nothing.
    if (['suppressed', 'handoff'].includes(states.get(w.leadId))) continue
    await suppressLead(w.leadId, w.reason)
    console.log(`  console lead ${w.id} is marked ${w.reason}: its number is now suppressed here.`)
    done.push(w)
  }
  return done
}

// How to say each suppression reason to someone reading a run's detail later.
const WORDS_FOR = { dnc: 'do-not-call', wrong_number: 'a wrong number' }

function excludedNote(excluded) {
  const byReason = new Map()
  for (const e of excluded) byReason.set(e.reason, (byReason.get(e.reason) ?? 0) + 1)
  const how = [...byReason].map(([reason, n]) => `${n} as ${WORDS_FOR[reason] ?? reason}`).join(', ')
  return `${excluded.length} lead(s) the console has excluded were suppressed here (${how}).`
}

/** Last pass: what the console changed about leads we already hold.
 *
 *  The pull above cannot see any of it. It asks for dialable leads, the console
 *  counts a lead contacted as not dialable, and importing a lead is exactly what
 *  marks it contacted — so a phone number corrected over there never reaches the
 *  floor, and this dialer goes on calling the old number. The console has no way to
 *  ask for a given set of ids, so this reads its whole list, a few pages a run, and
 *  picks up the next run where this one stopped.
 *
 *  The list is in score order and the scraper keeps changing scores, so a lead can
 *  slip past one read of it. The next one catches it. */
export async function refreshImported(skipIds = new Set()) {
  let offset = await refreshPlace()
  let read = 0, looked = 0, written = 0, refreshed = 0, stored = 0
  const unusable = []
  for (let n = 0; n < REFRESH_PAGES; n++) {
    const { total, leads } = await allLeadsPage(REFRESH_PAGE, offset)
    const page = leads ?? []
    const held = await leadIdsBySourceId(page.map((row) => Number(row.id)))
    // The ones the dialable pull just wrote are already current.
    const ours = page.filter((row) => held.has(Number(row.id)) && !skipIds.has(Number(row.id)))
    for (let i = 0; i < ours.length; i += WRITE_BATCH) {
      const r = await upsertLeads(ours.slice(i, i + WRITE_BATCH), { markPending: false })
      looked += r.looked
      written += r.changed
      stored += r.upserted
      refreshed += r.refreshed
      unusable.push(...r.unusable)
    }
    read += page.length
    offset += page.length
    if (!page.length || offset >= Number(total ?? 0)) offset = 0
    // Saved page by page: a run that is cut off carries on from here, not from the top.
    await saveRefreshPlace(offset)
    if (!offset) break
  }
  console.log(`  read ${read} of the console's leads, ${looked} of them ours:`
    + ` ${written} changed, ${stored} written, ${refreshed} requeued; next from ${offset}`)
  const detail = unusable.length ? unusableNote(unusable, 'lists') : null
  if (detail) console.log(`  ${detail}`)
  return { written, detail }
}

// --marks-only: just retry the console `contacted` marks a failed run left pending
async function marksOnly() {
  await ensureAuth()
  const { marked, note } = await flushContacted()
  return { rows: marked, detail: note }
}

// Run directly under Node (`npm run pull` / `npm run push`); under Deno this
// file is a library and globalThis.process is nobody, so the guard stays false.
const argv1 = globalThis.process?.argv?.[1]
if (argv1 && import.meta.url === `file://${argv1.replace(/\\/g, '/')}`) {
  await import('./lib/client-node.mjs')
  logRun('pull_leads', process.argv[2] === '--marks-only' ? marksOnly : pull)
    .then((n) => { console.log(`pull done: ${n} leads`); process.exit(0) })
    .catch((e) => { console.error(e); process.exit(1) })
}
