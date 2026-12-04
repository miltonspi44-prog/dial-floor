// pull() end to end against a stand-in console (fetch) and a stand-in dialing DB:
// which console leads come in, which are marked contacted, and which wait (0049).
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.CONSOLE_URL = 'https://console.test'
process.env.CONSOLE_PASSWORD = 'not-a-real-password'
const { initSupa } = await import('../lib/supa.mjs')
const { pull } = await import('../pull-leads.mjs')

const DAY = 86_400_000
const stamp = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace('T', ' ').slice(0, 19)
const row = (id, source, daysAgo) => ({
  id, name: `Business ${id}`, phone: `(512) 555-${String(1000 + id)}`, phone_type: 'mobile', addr_state: 'TX',
  website_type: 'none', source, first_seen: stamp(daysAgo * DAY), extras: {},
})

/** The console's api.php, answering from `dialable`; records what was marked contacted. */
function fakeConsole(dialable, marked, all = null) {
  return async (url, init = {}) => {
    const u = new URL(url)
    const action = u.searchParams.get('action')
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } })
    if (action === 'me') return json({ authed: true })
    if (action === 'contacted') {
      const ids = JSON.parse(init.body).ids
      marked.push(...ids)
      for (const id of ids) { const i = dialable.findIndex((r) => r.id === id); if (i >= 0) dialable.splice(i, 1) }
      return json({ ok: true, n: ids.length })
    }
    if (action === 'leads') {
      const limit = Number(u.searchParams.get('limit')), offset = Number(u.searchParams.get('offset'))
      const status = u.searchParams.get('status')
      // the refresh pass asks for every lead; without `all` the dialable list stands in for it
      let list = u.searchParams.get('dialable') ? dialable : (all ?? dialable)
      if (status) list = list.filter((r) => (r.contact_status ?? 'new') === status)
      return json({ total: list.length, leads: list.slice(offset, offset + limit) })
    }
    return json({ ok: true })
  }
}

/** Just enough of the dialing DB: leads (by console id), the registry hold setting, nothing suppressed. */
function fakeDb(hold) {
  const leads = new Map()   // source_id -> row
  const settings = new Map(hold == null ? [] : [['pull_hold_registry_days', hold]])
  const suppressed = []
  const requeued = []
  let nextId = 1
  const builder = (table) => {
    const q = { table, calls: [] }
    const run = () => {
      const has = (m) => q.calls.find(([name]) => name === m)
      if (table === 'app_settings') {
        if (has('upsert')) { const r = has('upsert')[1][0]; settings.set(r.key, r.value); return { data: null, error: null } }
        const key = has('eq')[1][1]
        return { data: settings.has(key) ? { value: settings.get(key) } : null, error: null }
      }
      if (table === 'suppression' && has('insert')) { suppressed.push(has('insert')[1][0]); return { data: null, error: null } }
      if (table !== 'leads') return { data: [], error: null }
      if (has('upsert')) {
        const out = has('upsert')[1][0].map((r) => {
          const prev = leads.get(r.source_id)
          const saved = { ...prev, ...r, id: prev?.id ?? nextId++ }
          leads.set(r.source_id, saved)
          return { id: saved.id, source_id: saved.source_id }
        })
        return { data: out, error: null }
      }
      if (has('update')) {
        const ids = has('in')[1][1]
        for (const id of ids) Object.assign(leads.get(id), has('update')[1][0])
        return { data: null, error: null }
      }
      let rows = [...leads.values()]
      if (has('in')) rows = rows.filter((r) => has('in')[1][1].includes(r.source_id))
      if (has('eq')) rows = rows.filter((r) => r[has('eq')[1][0]] === has('eq')[1][1])
      if (has('gt')) rows = rows.filter((r) => r.source_id > has('gt')[1][1]).sort((a, b) => a.source_id - b.source_id)
      if (has('limit')) rows = rows.slice(0, has('limit')[1][0])
      if (has('single')) return { data: rows[0] ?? null, error: null }
      return { data: rows, error: null }
    }
    const self = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'then') return (res, rej) => Promise.resolve(run()).then(res, rej)
        return (...args) => { q.calls.push([prop, args]); return self }
      },
    })
    return self
  }
  const rpc = (_name, args) => { requeued.push(args.p_lead_id); return Promise.resolve({ data: null, error: null }) }
  return { leads, settings, suppressed, requeued, client: { from: builder, rpc } }
}

test('0049: registry leads under the hold stay in the console; old ones and every other source come in and are marked', async () => {
  const dialable = [
    row(1, 'registry', 3),     // 3 days scraped: waits
    row(2, 'registry', 13.9),  // nearly there: waits
    row(3, 'registry', 14.1),  // past the hold: comes in
    row(4, 'yelp', 0.01),      // minutes old: comes in, as now
    row(5, 'angi', 1),
    row(6, 'thumbtack', 2),
    row(7, 'gmaps', 0.5),
  ]
  const marked = []
  const db = fakeDb(null)   // nobody has set it: 14 days
  globalThis.fetch = fakeConsole(dialable, marked)
  initSupa(db.client)

  const r = await pull()

  assert.deepEqual([...db.leads.keys()].sort((a, b) => a - b), [3, 4, 5, 6, 7], 'everything but the young registry leads came in')
  assert.deepEqual(marked.sort((a, b) => a - b), [3, 4, 5, 6, 7], 'and only those were marked contacted in the console')
  assert.deepEqual(dialable.map((x) => x.id).sort(), [1, 2], 'the young registry leads are still on offer in the console')
  assert.match(r.detail, /2 registry lead\(s\) wait in the console until the scraper has had them 14 days/)
  assert.equal(r.rows, 5, 'the count is what came in')

  // two weeks on, the next pull takes them like any other lead
  for (const x of dialable) x.first_seen = stamp(15 * DAY)
  const r2 = await pull()
  assert.deepEqual([...db.leads.keys()].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(marked.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7])
  assert.doesNotMatch(r2.detail ?? '', /wait in the console/)
})

test('0049: the hold is the setting; 0 switches it off', async () => {
  for (const [hold, want] of [[0, [1, 2, 3]], [2, [2, 3]], [30, [3]]]) {
    const dialable = [row(1, 'registry', 1), row(2, 'registry', 20), row(3, 'yelp', 0)]
    const marked = []
    const db = fakeDb(hold)
    globalThis.fetch = fakeConsole(dialable, marked)
    initSupa(db.client)
    await pull()
    assert.deepEqual([...db.leads.keys()].sort((a, b) => a - b), want, `a hold of ${hold} days`)
  }
})

/** A lead this dialer already holds. */
const hold = (db, r) => db.leads.set(r.id, {
  id: 10_000 + r.id, source_id: r.id, name: r.name, phone_norm: r.phone.replace(/\D/g, ''), console_mark_pending: false,
})

test('a do-not-call or wrong number marked in the console is suppressed here; other leads are left alone', async () => {
  const all = [1, 2, 3, 4].map((id) => ({ ...row(id, 'gmaps', 60), contact_status: 'contacted' }))
  all[0].contact_status = 'do_not_call'
  all[1].contact_status = 'wrong_number'
  all[3].contact_status = 'do_not_call'   // never imported here
  const db = fakeDb(null)
  for (const r of all.slice(0, 3)) hold(db, r)
  globalThis.fetch = fakeConsole([], [], all)
  initSupa(db.client)

  const r = await pull()

  assert.deepEqual(db.suppressed.map((s) => [s.phone_norm, s.reason]), [['5125551001', 'dnc'], ['5125551002', 'wrong_number']])
  assert.match(r.detail, /2 lead\(s\) the console has excluded were suppressed here \(1 as do-not-call, 1 as a wrong number\)/)
})

test('a console that ignores the status filter does not get everything suppressed', async () => {
  const all = [1, 2].map((id) => ({ ...row(id, 'gmaps', 60), contact_status: 'contacted' }))
  const db = fakeDb(null)
  for (const r of all) hold(db, r)
  const real = fakeConsole([], [], all)
  globalThis.fetch = (url, init) => real(String(url).replace(/status=[a-z_]+&/, ''), init)
  initSupa(db.client)
  await pull()
  assert.deepEqual(db.suppressed, [])
})

test('the refresh reads a few pages a run, carries on where it stopped, and starts over at the end', async () => {
  const all = Array.from({ length: 7_300 }, (_, i) => ({ ...row(i + 1, 'gmaps', 60), phone: '(512) 555-1000', contact_status: 'contacted' }))
  const db = fakeDb(null)
  hold(db, all[10]); hold(db, all[7_000])
  all[10].phone = '(512) 555-7777'      // corrected in the console: on the first run's pages
  all[7_000].phone = '(512) 555-8888'   // and this one is only on the second run's
  globalThis.fetch = fakeConsole([], [], all)
  initSupa(db.client)

  await pull()
  assert.equal(db.settings.get('pull_refresh_at'), 5_000)
  assert.equal(db.leads.get(11).phone_norm, '5125557777')
  assert.equal(db.leads.get(7_001).phone_norm, '5125551000')
  assert.equal(db.leads.size, 2, 'the refresh never brings in a lead we do not hold')

  await pull()
  assert.equal(db.settings.get('pull_refresh_at'), 0, 'the end of the list: the next run starts again')
  assert.equal(db.leads.get(7_001).phone_norm, '5125558888')
})
