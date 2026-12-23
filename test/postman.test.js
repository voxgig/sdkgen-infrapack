// The postman target's own suite.
//
// Three layers, from the inside out:
//
//   - UNIT tests drive the built components directly: the YAML writer, and
//     the derivation on hand-built model shapes the vendored definitions do
//     not reach.
//   - GENERATION tests build every vendored definition's model with apidef in
//     a staged consumer and generate through the real pipeline, then hold the
//     collections to the definition: no route lost, none invented.
//   - POSTMAN tests hand the generated files to the Postman CLI: its linter,
//     and its runner against a stand-in built from the definition alone.

const { test, describe, before, after } = require('node:test')
const { ok, strictEqual, deepStrictEqual } = require('node:assert')

const Fs = require('node:fs')
const Os = require('node:os')
const Path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const YAML = require('yaml')
const { Aontu } = require('aontu')

const { stageConsumer, generateInto } = require('@voxgig/sdkgen/testkit')
const { applyFacts } = require('@voxgig/sdkgen')

const {
  PKG, defs, buildApi, apiModel, compileConsumer, MOVED_OPTIONS, MOVED_USER, MOVED_REQUIRED,
} = require('./support')
const { makeMock, resolveRefs } = require('./mock')


const CMP = Path.join(PKG, '.build', 'cmp', 'postman')
const { yaml } = require(Path.join(CMP, 'Yaml_postman.js'))
const { catalogue } = require(Path.join(CMP, 'Catalogue_postman.js'))
const { collectionFiles } = require(Path.join(CMP, 'Collection_postman.js'))


// --- unit -------------------------------------------------------------------

describe('postman: YAML', () => {

  test('every value a collection holds survives a round trip', () => {
    const doc = {
      $kind: 'http-request',
      id: '0123abcd-0000-5000-8000-000000000000',
      plain: 'List planets',
      empty: '',
      url: '{{base}}/api/planet/:planet_id',
      colon: 'a: b',
      hash: 'a #b',
      quote: 'say "hi"',
      keyword: 'true',
      number: '1.0.0',
      digit: 3,
      flag: false,
      nothing: null,
      unicode: 'Domain → Kingdom',
      trailing: 'space ',
      script: 'const a = 1\n\nif (a) {\n  pm.test("x", () => {})\n}',
      tabbed: 'a\n\tb',
      ending: 'line\n',
      leading: '  indented\nnext',
      list: [{ key: 'page', value: '1', disabled: true }, { key: 'x' }],
      words: ['a', 'b c'],
      nested: { 'Content-Type': 'application/json', '3ds_session_id': '', 'a b': 'c' },
      none: [],
      bare: {},
    }

    deepStrictEqual(YAML.parse(yaml(doc)), doc)
  })


  test('a script is written as a literal block, line for line', () => {
    const text = yaml({ code: 'one\n  two\nthree' })
    strictEqual(text, 'code: |-\n  one\n    two\n  three\n')
  })
})


// A model as apidef and sdkgen leave it, cut down to what one test needs,
// with the facts generation computes before any component runs.
function model(entity, opts = {}) {
  return applyFacts({
    name: 'demo',
    const: { name: 'demo', Name: 'Demo' },
    main: {
      kit: {
        info: { title: 'Demo API', servers: [{ url: 'http://localhost:8000' }], auth: false, ...opts.info },
        entity,
        flow: opts.flow || {},
        ...(opts.config ? { config: opts.config } : {}),
        ...(opts.feature ? { feature: opts.feature } : {}),
        ...(opts.option ? { option: opts.option } : {}),
      },
    },
  })
}

const S = '`$STRING`'
const field = (n, t = S, r = true) => ({ n, h: n, t, r })
const param = (n, or, extra = {}) => ({ k: 'param', n, ...(or ? { or } : {}), r: true, t: S, ...extra })
const point = (m, o, s, extra = {}) => ({
  m, o, s: s.map((x) => /^\{/.test(x) ? { var: x.slice(1, -1) } : { lit: x }),
  t: { req: '`reqdata`', res: '`body`' }, ...extra,
})

function requestsOf(cat, entity) {
  return cat.entities.find((e) => e.name === entity).requests
}


describe('postman: derivation', () => {

  test('a renamed path parameter keeps the definition\'s name and binds its entity', () => {
    const cat = catalogue(model({
      domain: {
        name: 'domain', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), name: field('name') },
        op: {
          load: { name: 'load', points: [point('GET', '/domain/{did}', ['domain', '{id}'], {
            g: { params: [param('id')] }, r: { param: { did: 'id' } },
          })] },
        },
      },
      kingdom: {
        name: 'kingdom', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), name: field('name') },
        relations: { ancestors: [['domain']] },
        op: {
          list: { name: 'list', points: [point('GET', '/domain/{id}/kingdom', ['domain', '{domain_id}', 'kingdom'], {
            g: { params: [param('domain_id', 'id')] },
          })] },
        },
      },
    }))

    const [load] = requestsOf(cat, 'domain')
    strictEqual(load.url, '{{base}}/domain/:did')
    deepStrictEqual(load.pathVars.map((v) => [v.key, v.value]), [['did', '{{domain_id}}']])

    const [list] = requestsOf(cat, 'kingdom')
    strictEqual(list.url, '{{base}}/domain/:id/kingdom')
    deepStrictEqual(list.pathVars.map((v) => [v.key, v.value]), [['id', '{{domain_id}}']])
    deepStrictEqual(cat.entities.map((e) => e.name), ['domain', 'kingdom'], 'ancestors first')
  })


  // An ancestor is the entity a path parameter links to: a string in the chain,
  // or a record of kind `param`.
  test('an ancestor is a link by path parameter, a string or a record, and no other kind', () => {
    const REPO = '$.main.kit.entity.repo'
    const LABEL = '$.main.kit.entity.label'
    const PARAM = { kind: 'param', entity: REPO }
    const others = (entity) => [
      { kind: 'segment', entity },
      { kind: 'query', via: 'label_id', entity },
      { kind: 'body', via: 'label_id', entity },
      { kind: 'field', via: 'label_id', entity },
    ]
    const cat = (ancestors) => catalogue(model({
      issue: {
        name: 'issue', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), title: field('title') },
        relations: { ancestors, area: '$.main.kit.area.core' },
        op: {
          list: { name: 'list', points: [point('GET', '/repos/{owner}/{repo}/issues',
            ['repos', '{owner}', '{repo}', 'issues'], {
              g: { params: [param('owner', 'owner'), param('repo', 'repo')] },
            })] },
        },
      },
      label: {
        name: 'label', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), name: field('name') },
        op: { list: { name: 'list', points: [point('GET', '/labels', ['labels'])] } },
      },
      repo: {
        name: 'repo',
        id: { field: 'id', name: 'id', parts: ['owner', 'repo'], sep: '/', from: { owner: 'owner.login', repo: 'name' } },
        fields: { id: field('id'), name: field('name'), owner: field('owner', '`$OBJECT`', false) },
        op: { list: { name: 'list', points: [point('GET', '/repos', ['repos'])] } },
      },
    }))
    const sentence = (c) => YAML.parse(
      collectionFiles(c)['collections/Demo API/Issue/.resources/definition.yaml']).description.split('\n')[0]
    const pathVars = (c) => requestsOf(c, 'issue')[0].pathVars.map((v) => [v.key, v.value])

    const plain = cat([[REPO]])
    deepStrictEqual(plain.entities.map((e) => e.name), ['repo', 'issue', 'label'], 'ancestors first')
    deepStrictEqual(pathVars(plain), [['owner', '{{repo_owner}}'], ['repo', '{{repo_repo}}']])
    ok(sentence(plain).startsWith('The **issue** entity, which belongs to a repo.'), sentence(plain))

    deepStrictEqual(cat([[PARAM]]), plain, 'a `param` record reads unlike its string form')
    const [segment, query, body, fieldLink] = others(LABEL)
    deepStrictEqual(cat([[segment], [query, PARAM, body], [fieldLink]]), plain,
      'links of other kinds beside it changed the catalogue')
    deepStrictEqual(collectionFiles(cat([[segment], [query, PARAM, body], [fieldLink]])), collectionFiles(plain))

    const unlinked = cat(others(REPO).map((link) => [link]))
    deepStrictEqual(unlinked, cat([]), 'a link of another kind made an ancestor')
    deepStrictEqual(unlinked.entities.map((e) => e.name), ['issue', 'label', 'repo'])
    deepStrictEqual(pathVars(unlinked), [['owner', '{{owner}}'], ['repo', '{{repo}}']])
    ok(sentence(unlinked).startsWith('The **issue** entity. '), sentence(unlinked))
  })


  test('a composite key binds each part, and a list reads each from where the record holds it', () => {
    const cat = catalogue(model({
      repo: {
        name: 'repo',
        id: { field: 'id', name: 'id', parts: ['owner', 'repo'], sep: '/', from: { owner: 'owner.login', repo: 'name' } },
        fields: { id: field('id'), name: field('name'), owner: field('owner', '`$OBJECT`', false) },
        op: {
          list: { name: 'list', points: [point('GET', '/repos', ['repos'])] },
          load: { name: 'load', points: [point('GET', '/repos/{owner}/{repo}', ['repos', '{owner}', '{repo}'], {
            g: { params: [param('owner', 'owner'), param('repo', 'repo')] },
          })] },
        },
      },
    }))

    const [list, load] = requestsOf(cat, 'repo')
    deepStrictEqual(load.pathVars.map((v) => [v.key, v.value]),
      [['owner', '{{repo_owner}}'], ['repo', '{{repo_repo}}']])

    const files = collectionFiles(cat)
    const doc = YAML.parse(files['collections/Demo API/Repo/List repos.request.yaml'])
    ok(doc.scripts[0].code.includes('at(rec, "owner.login")'), doc.scripts[0].code)
    ok(doc.scripts[0].code.includes('pm.collectionVariables.set("repo_repo", String(at(rec, "name")))'),
      doc.scripts[0].code)
    strictEqual(list.method, 'GET')
  })


  test('a record keyed by another field is addressed and remembered by that field', () => {
    const cat = catalogue(model({
      account: {
        name: 'account', id: { field: 'id', name: 'id' },
        fields: { id: field('id', '`$NUMBER`', false), username: field('username'), bio: field('bio', S, false) },
        op: {
          list: { name: 'list', points: [point('GET', '/account', ['account'])] },
          load: { name: 'load', points: [point('GET', '/account/{username}', ['account', '{username}'], {
            g: { params: [param('username', 'username')] },
          })] },
        },
      },
    }))

    const [, load] = requestsOf(cat, 'account')
    deepStrictEqual(cat.entities[0].parts, [{ name: 'username', variable: 'account_id', from: 'username' }])
    deepStrictEqual(load.pathVars.map((v) => [v.key, v.value]), [['username', '{{account_id}}']])
  })


  test('an operation reached only by actions has a request per action and none of its own', () => {
    const cat = catalogue(model({
      badge: {
        name: 'badge', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), name: field('name') },
        op: {
          load: { name: 'load', points: [point('GET', '/badge/{id}', ['badge', '{id}'], {
            g: { params: [param('id')] },
          })] },
          update: { name: 'update', points: [point('POST', '/badge/{id}/award', ['badge', '{id}', 'award'], {
            g: { params: [param('id')] }, q: { $action: 'award', exist: ['id'] }, bf: ['to'],
          })] },
        },
      },
    }))

    deepStrictEqual(requestsOf(cat, 'badge').map((r) => r.title), ['Load badge', 'Award badge'])
    deepStrictEqual(requestsOf(cat, 'badge')[1].body, { to: 'example' })
  })


  test('a flow that creates what it cannot remove stays in the collection, listed apart from what is left out', () => {
    const cat = catalogue(model({
      note: {
        name: 'note', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), text: field('text') },
        op: {
          create: { name: 'create', points: [point('POST', '/note', ['note'], { bf: ['text'] })] },
          list: { name: 'list', points: [point('GET', '/note', ['note'])] },
          load: { name: 'load', points: [point('GET', '/note/{id}', ['note', '{id}'], { g: { params: [param('id')] } })] },
        },
      },
      tag: {
        name: 'tag', id: { field: 'id', name: 'id' },
        fields: { id: field('id') },
        op: {
          list: { name: 'list', points: [point('GET', '/tag', ['tag'])] },
        },
      },
    }, { flow: {
      BasicNoteFlow: { name: 'BasicNoteFlow', entity: 'note', step: [
        { o: 'create', i: { ref: 'note_ref01' } }, { o: 'list' }, { o: 'load' }, { o: 'remove' },
      ] },
      BasicTagFlow: { name: 'BasicTagFlow', entity: 'tag', step: [{ o: 'list' }] },
    } }))

    deepStrictEqual(cat.flows.map((f) => [f.name, f.leaves]), [['BasicNoteFlow', true], ['BasicTagFlow', false]])
    deepStrictEqual(cat.flows[0].steps.map((s) => s.op), ['create', 'list', 'load'])
    ok(!cat.notes.some((n) => 'BasicNoteFlow' === n.flow && 'remove' !== n.op), JSON.stringify(cat.notes))

    const files = collectionFiles(cat)
    ok(null != files['collections/Demo API flows/BasicNoteFlow/1. Create note.request.yaml'], Object.keys(files).join('\n'))

    const readme = files['README.md']
    const section = (heading) => {
      const at = readme.indexOf('\n## ' + heading + '\n')
      ok(0 <= at, 'no section ' + heading + ':\n' + readme)
      const rest = readme.slice(at + 1)
      const end = rest.indexOf('\n## ', 1)
      return -1 === end ? rest : rest.slice(0, end)
    }
    ok(/`BasicNoteFlow`/.test(section('These flows create records they cannot remove')), readme)
    ok(!/BasicTagFlow/.test(section('These flows create records they cannot remove')), readme)
    ok(!/BasicNoteFlow`?: the flow creates/.test(readme), readme)
    ok(!/no route to remove/.test(readme), readme)
    ok(/`note` `BasicNoteFlow` `remove`: step left out/.test(section('Not in these collections')), readme)

    const warning = readme.indexOf('Running every flow leaves records behind')
    const only = readme.indexOf('-i "BasicTagFlow"')
    const all = readme.lastIndexOf('postman collection run "postman/collections/Demo API flows" \\\n  --environment')
    ok(0 < warning && warning < only && only < all, readme)
    ok(!/-i "BasicNoteFlow"/.test(readme), readme)
    ok(/creates a note that no request/.test(YAML.parse(
      files['collections/Demo API flows/BasicNoteFlow/.resources/definition.yaml']).description))
  })


  test('an action on two operations names the operation in each request, and an action on one does not', () => {
    const cat = catalogue(model({
      widget: {
        name: 'widget', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), name: field('name') },
        op: {
          list: { name: 'list', points: [
            point('GET', '/widgets', ['widgets']),
            point('GET', '/archived/widgets', ['archived', 'widgets'], { q: { $action: 'archived' } }),
          ] },
          load: { name: 'load', points: [
            point('GET', '/widgets/{widget_id}', ['widgets', '{id}'], { g: { params: [param('id', 'widget_id')] } }),
            point('GET', '/archived/widgets/{widget_id}', ['archived', 'widgets', '{id}'], {
              g: { params: [param('id', 'widget_id')] }, q: { $action: 'archived', exist: ['id'] },
            }),
          ] },
          update: { name: 'update', points: [point('POST', '/widgets/{widget_id}/polish', ['widgets', '{id}', 'polish'], {
            g: { params: [param('id', 'widget_id')] }, q: { $action: 'polish', exist: ['id'] }, bf: [],
          })] },
        },
      },
    }))

    const titles = requestsOf(cat, 'widget').map((r) => r.title)
    deepStrictEqual(titles.slice().sort(),
      ['Archived list widgets', 'Archived load widget', 'List widgets', 'Load widget', 'Polish widget'])
    ok(!titles.some((t) => / \(\d+\)$/.test(t)), titles.join(', '))
    deepStrictEqual(requestsOf(cat, 'widget').filter((r) => 'archived' === r.action).map((r) => [r.title, r.op]),
      [['Archived list widgets', 'list'], ['Archived load widget', 'load']])
    const files = Object.keys(collectionFiles(cat)).filter((p) => p.startsWith('collections/Demo API/Widget/'))
    ok(files.includes('collections/Demo API/Widget/Archived list widgets.request.yaml'), files.join('\n'))
    ok(files.includes('collections/Demo API/Widget/Archived load widget.request.yaml'), files.join('\n'))
  })


  test('a GraphQL route and a body that is not JSON are reported, not guessed at', () => {
    const cat = catalogue(model({
      file: {
        name: 'file', id: { field: 'id', name: 'id' },
        fields: { id: field('id') },
        op: {
          list: { name: 'list', points: [{ k: 'graphql', m: 'POST', o: 'files', s: [], gq: { field: 'files' }, t: {} }] },
          create: { name: 'create', points: [point('POST', '/file', ['file'], {
            rb: { kind: 'raw', media: 'application/octet-stream', binary: true },
          })] },
        },
      },
    }))

    deepStrictEqual(requestsOf(cat, 'file').map((r) => r.title), ['Create file'])
    strictEqual(requestsOf(cat, 'file')[0].body, undefined)
    deepStrictEqual(cat.notes.map((n) => n.op + ': ' + n.note.replace(/`[^`]*`/g, '_')), [
      'list: a GraphQL route (_), which this collection does not hold',
      'create: declares a _ body, which this collection leaves for you to add',
    ])
  })


  test('a required query parameter with no example becomes an input the environment asks for', () => {
    const cat = catalogue(model({
      report: {
        name: 'report', id: { field: 'id', name: 'id' },
        fields: { id: field('id') },
        op: {
          list: { name: 'list', points: [point('GET', '/report', ['report'], {
            g: { query: [
              { k: 'query', n: 'country', r: true, t: S },
              { k: 'query', n: 'page_size', or: 'pageSize', r: false, t: '`$INTEGER`', ex: 20 },
            ] },
          })] },
        },
      },
    }))

    const [list] = requestsOf(cat, 'report')
    strictEqual(list.url, '{{base}}/report?country={{country}}')
    deepStrictEqual(list.query, [
      { key: 'country', value: '{{country}}' },
      { key: 'pageSize', value: '20', disabled: true },
    ])
    const env = YAML.parse(collectionFiles(cat)['environments/demo.environment.yaml'])
    ok(env.values.some((v) => 'country' === v.key && '' === v.value), JSON.stringify(env))
  })


  test('each credential the SDK can send is placed where the SDK places it', () => {
    const cases = [
      [{ security: { in: 'header', name: 'X-Api-Key', prefix: '', type: 'apiKey' } },
        { type: 'apikey', credentials: { key: 'X-Api-Key', value: '{{apikey}}', in: 'header' } }],
      [{ security: { in: 'query', name: 'api_key', type: 'apiKey' } },
        { type: 'apikey', credentials: { key: 'api_key', value: '{{apikey}}', in: 'query' } }],
      [{ security: { in: 'header', name: 'Authorization', prefix: 'Basic', type: 'http' } },
        { type: 'basic', credentials: { username: '{{username}}', password: '{{password}}' } }],
      [{ security: { in: 'header', name: 'Authorization', prefix: 'Bearer', type: 'http' } },
        { type: 'bearer', credentials: { token: '{{token}}' } }],
    ]
    for (const [info, want] of cases) {
      const cat = catalogue(model({
        thing: {
          name: 'thing', id: { field: 'id', name: 'id' }, fields: { id: field('id') },
          op: { list: { name: 'list', points: [point('GET', '/thing', ['thing'])] } },
        },
      }, { info: { auth: undefined, ...info } }))
      const def = YAML.parse(collectionFiles(cat)['collections/Demo API/.resources/definition.yaml'])
      const { id, name, ...got } = def.auth[0]
      deepStrictEqual(got, want, JSON.stringify(info))
    }

    const cookie = catalogue(model({
      thing: {
        name: 'thing', id: { field: 'id', name: 'id' }, fields: { id: field('id') },
        op: { list: { name: 'list', points: [point('GET', '/thing', ['thing'])] } },
      },
    }, { info: { auth: undefined, security: { in: 'cookie', name: 'session', type: 'apiKey' } } }))
    deepStrictEqual(requestsOf(cookie, 'thing')[0].headers, [{ key: 'Cookie', value: 'session={{apikey}}' }])
  })


  test('a scheme that signs each request is left out, and said to be', () => {
    const cat = catalogue(model({
      thing: {
        name: 'thing', id: { field: 'id', name: 'id' }, fields: { id: field('id') },
        op: { list: { name: 'list', points: [point('GET', '/thing', ['thing'])] } },
      },
    }, { info: { auth: undefined, security: { scheme: 'sig', type: 'hmac',
      hmac: { header: 'X-Signature', value: 'HMAC {id}:{signature}', sign: '{method} {path}' } } } }))
    const out = collectionFiles(cat)
    strictEqual(YAML.parse(out['collections/Demo API/.resources/definition.yaml']).auth, undefined)
    deepStrictEqual(YAML.parse(out['environments/demo.environment.yaml']).values.map((v) => v.key), ['base'])
    deepStrictEqual(requestsOf(cat, 'thing')[0].headers ?? [], [])
    ok(out['README.md'].includes('## Not in these collections\n\n' +
      '- the `sig` scheme signs each request with HMAC, which these collections leave for you to add'),
    out['README.md'])
  })


  test('the resolved definition, where it is to hand, supplies the request body', () => {
    const def = {
      paths: {
        '/thing': {
          post: {
            requestBody: { content: { 'application/json': { schema: {
              type: 'object', required: ['kind'],
              properties: {
                id: { type: 'string', readOnly: true },
                kind: { type: 'string', enum: ['rock', 'gas'] },
                size: { type: 'integer', default: 3 },
              },
            } } } },
          },
        },
      },
    }
    const resolved = {
      operation: (m, p) => {
        const op = def.paths[p]?.[String(m).toLowerCase()]
        return null == op ? undefined : { protocol: 'http', requestBody: op.requestBody }
      },
    }
    const ent = {
      thing: {
        name: 'thing', id: { field: 'id', name: 'id' },
        fields: { id: field('id'), kind: field('kind'), size: field('size', '`$INTEGER`', false) },
        op: { create: { name: 'create', points: [point('POST', '/thing', ['thing'], { bf: ['id', 'kind', 'size'] })] } },
      },
    }

    deepStrictEqual(requestsOf(catalogue(model(ent), resolved), 'thing')[0].body, { kind: 'rock', size: 3 })
    deepStrictEqual(requestsOf(catalogue(model(ent)), 'thing')[0].body,
      { id: 'thing-{{$timestamp}}', kind: 'example', size: 1 })
  })
})


describe('postman: request bodies', () => {

  const resolvedOf = (paths) => ({
    operation: (m, p) => {
      const op = paths[p]?.[String(m).toLowerCase()]
      return null == op ? undefined : { protocol: 'http', requestBody: op.requestBody }
    },
  })

  const thing = (op, extra = {}) => ({
    thing: {
      name: 'thing', id: { field: 'id', name: 'id' },
      fields: { id: field('id'), kind: field('kind') },
      op, ...extra,
    },
  })

  const flow = {
    BasicThingFlow: { name: 'BasicThingFlow', entity: 'thing', step: [{ o: 'create', i: { ref: 'thing_ref01' } }] },
  }


  test('a definition\'s own example is copied, so neither a flow nor a binding changes it', () => {
    const example = { id: 'e1', kind: 'rock' }
    const resolved = resolvedOf({
      '/thing': { post: { requestBody: { content: { 'application/json': { schema: { type: 'object', example } } } } } },
    })
    const cat = catalogue(model(thing({
      create: { name: 'create', points: [point('POST', '/thing', ['thing'], { bf: ['id', 'kind'] })] },
    }), { flow }), resolved)

    deepStrictEqual(requestsOf(cat, 'thing')[0].body, { id: 'thing-{{$timestamp}}', kind: 'rock' })
    deepStrictEqual(cat.flows[0].steps[0].body, { id: '{{thing_ref01}}', kind: 'rock' })
    deepStrictEqual(example, { id: 'e1', kind: 'rock' })
  })


  test('an operation the definition gives no body sends none', () => {
    const resolved = resolvedOf({ '/thing/{id}/revoke': { post: {} } })
    const cat = catalogue(model(thing({
      create: { name: 'create', points: [point('POST', '/thing/{id}/revoke', ['thing', '{id}', 'revoke'], {
        g: { params: [param('id')] }, q: { $action: 'revoke', exist: ['id'] },
      })] },
    })), resolved)

    strictEqual(requestsOf(cat, 'thing')[0].body, undefined)
    const doc = YAML.parse(collectionFiles(cat)['collections/Demo API/Thing/Revoke thing.request.yaml'])
    strictEqual(doc.body, undefined)
    strictEqual(doc.headers['Content-Type'], undefined)
  })


  test('a variable standing for a number is sent as a number', () => {
    const I = '`$INTEGER`'
    const cat = catalogue(model({
      parent: {
        name: 'parent', id: { field: 'id', name: 'id' }, fields: { id: field('id', I) },
        op: { load: { name: 'load', points: [point('GET', '/parent/{id}', ['parent', '{id}'], { g: { params: [param('id')] } })] } },
      },
      child: {
        name: 'child', id: { field: 'id', name: 'id' },
        fields: { id: field('id', I), parent_id: field('parent_id', I), name: field('name') },
        op: { create: { name: 'create', points: [point('POST', '/child', ['child'], { bf: ['id', 'parent_id', 'name'] })] } },
      },
    }, { flow: { BasicChildFlow: { name: 'BasicChildFlow', entity: 'child', step: [{ o: 'create', i: { ref: 'child_ref01' } }] } } }))

    const files = collectionFiles(cat)
    const ref = YAML.parse(files['collections/Demo API/Child/Create child.request.yaml']).body.content
    ok(ref.includes('"parent_id": {{parent_id}}'), ref)
    ok(ref.includes('"id": {{$timestamp}}'), ref)
    ok(ref.includes('"name": "example"'), ref)

    const step = YAML.parse(files['collections/Demo API flows/BasicChildFlow/1. Create child.request.yaml'])
    ok(step.body.content.includes('"id": {{child_ref01}}'), step.body.content)
    ok(step.scripts[0].code.includes('pm.variables.set("child_ref01", String(Math.floor(Date.now() / 1000)))'),
      step.scripts[0].code)
  })
})


// --- generation from the vendored definitions --------------------------------

const POSTMAN_CLI = Path.join(PKG, 'node_modules', 'postman-cli', 'bin', 'postman.js')

// Run the Postman CLI from `cwd`. Resolves to its exit code and its output.
function postman(args, cwd) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [POSTMAN_CLI, ...args],
      { cwd, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => done({ code, out: out.replace(/\u001b\[[0-9;]*m/g, '') }))
  })
}

const cli = Fs.existsSync(POSTMAN_CLI) &&
  0 === spawnSync(process.execPath, [POSTMAN_CLI, '--version'], { encoding: 'utf8' }).status
const noCli = cli ? false : 'the Postman CLI is not installed: `npm install` adds it as a devDependency'


describe('postman: from the vendored definitions', { concurrency: true }, () => {

  let consumer
  const apis = {}

  before(async () => {
    consumer = stageConsumer({ recordLog: true })
    await consumer.addPackage(PKG)
    compileConsumer(consumer)

    for (const def of defs()) {
      await buildApi(consumer, def)
      const model = apiModel(consumer, def.api, "main: kit: target: 'seneca-provider': active: false")
      consumer.log.lines.length = 0
      const { files, leaks } = await generateInto(consumer, { model })
      const again = await generateInto(consumer, { model: apiModel(consumer, def.api,
        "main: kit: target: 'seneca-provider': active: false") })

      const out = {}
      for (const [p, text] of Object.entries(files)) {
        if (p.startsWith('postman/')) out[p.slice('postman/'.length)] = text
      }
      const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'postman-' + def.api + '-'))
      for (const [p, text] of Object.entries(out)) {
        Fs.mkdirSync(Path.dirname(Path.join(dir, 'postman', p)), { recursive: true })
        Fs.writeFileSync(Path.join(dir, 'postman', p), text)
      }

      apis[def.api] = {
        def, model, files: out, leaks, dir,
        again: Object.fromEntries(Object.entries(again.files).filter(([p]) => p.startsWith('postman/'))
          .map(([p, t]) => [p.slice('postman/'.length), t])),
        spec: resolveRefs(YAML.parse(Fs.readFileSync(def.path, 'utf8'))),
      }
    }
  })

  after(() => {
    for (const api of Object.values(apis)) Fs.rmSync(api.dir, { recursive: true, force: true })
    if (null != consumer) consumer.cleanup()
  })


  for (const def of defs()) {
    describe(def.api, { concurrency: 1 }, () => {

      test('generates, with no placeholder left and the same bytes every time', () => {
        const { files, leaks, again } = apis[def.api]
        ok(0 < Object.keys(files).length, 'nothing generated under postman/')
        deepStrictEqual(leaks.filter((l) => l.startsWith('postman/')), [])
        deepStrictEqual(again, files)
      })


      test('every file is the YAML Postman reads, of the kind its name says', () => {
        for (const [p, text] of Object.entries(apis[def.api].files)) {
          ok(!/\bundefined\b|\bNaN\b|\[object Object\]/.test(text),
            p + ' holds a value that was never set: ' +
            (text.match(/.*(\bundefined\b|\bNaN\b|\[object Object\]).*/) || [''])[0])
          if (p.endsWith('.md')) continue
          const doc = YAML.parse(text)
          if (p.endsWith('.request.yaml')) strictEqual(doc.$kind, 'http-request', p)
          else if (p.endsWith('definition.yaml')) strictEqual(doc.$kind, 'collection', p)
          else if (p.endsWith('.environment.yaml')) ok(Array.isArray(doc.values), p)
          else ok(false, 'a file Postman does not read: ' + p)
        }
      })


      // Every request is a route the definition declares, under the name the
      // definition gives each parameter, and every route the model turned
      // into an entity operation is a request.
      test('the reference collection is the model\'s routes, no more and no fewer', () => {
        const { files, model, spec } = apis[def.api]
        const title = model.main.kit.info.title
        const got = Object.entries(files)
          .filter(([p]) => p.startsWith('collections/' + title + '/') && p.endsWith('.request.yaml'))
          .map(([, text]) => YAML.parse(text))
          .map((doc) => doc.method + ' ' + doc.url.replace(/^\{\{base\}\}/, '').replace(/\?.*$/, '')
            .replace(/:([A-Za-z0-9_-]+)/g, '{$1}'))
          .sort()

        const declared = []
        for (const [path, item] of Object.entries(spec.paths)) {
          for (const m of ['get', 'put', 'post', 'patch', 'delete']) {
            if (null != item[m]) declared.push(m.toUpperCase() + ' ' + path)
          }
        }
        for (const route of got) ok(declared.includes(route), 'not a route of the definition: ' + route)

        const modelled = []
        for (const ent of Object.values(model.main.kit.entity)) {
          if (false === ent.active) continue
          for (const op of Object.values(ent.op || {})) {
            if (false === op.active) continue
            for (const pt of op.points || []) {
              if (false !== pt.a && 'graphql' !== pt.k) modelled.push(String(pt.m).toUpperCase() + ' ' + pt.o)
            }
          }
        }
        deepStrictEqual(got, modelled.sort())
      })


      test('each active flow is a folder of its steps', () => {
        const { files, model } = apis[def.api]
        const title = model.main.kit.info.title
        const folders = new Set(Object.keys(files)
          .filter((p) => p.startsWith('collections/' + title + ' flows/') && p.endsWith('.request.yaml'))
          .map((p) => p.split('/')[2]))
        const flows = Object.values(model.main.kit.flow || {}).filter((f) => false !== f.active).map((f) => f.name)
        ok(0 < folders.size, 'no flow folder')
        for (const folder of folders) ok(flows.includes(folder), 'not a flow of the model: ' + folder)
      })


      describe('in Postman', () => {

        const inputs = (api, extra = {}) => {
          const { files, model } = apis[api]
          const title = model.main.kit.info.title
          const env = YAML.parse(files[Object.keys(files).find((p) => p.endsWith('.environment.yaml'))])
          const flows = YAML.parse(files['collections/' + title + ' flows/.resources/definition.yaml'])
          const out = {}
          for (const { key, value } of env.values) {
            if ('' === value) out[key] = 'apikey' === key ? 'key-1' : 'year' === key ? '2026' : key + '-1'
          }
          for (const [key, value] of Object.entries(flows.variables)) {
            if ('' === value) out[key] = key.replace(/_id$/, '') + '-seed'
          }
          return { ...out, ...extra }
        }

        async function run(api, collection, vars, args = []) {
          const { def, dir, model } = apis[api]
          const declared = Object.keys(model.main.kit.info.servers?.[0]?.variables || {})
          const server = Object.fromEntries(Object.entries(vars).filter(([k]) => declared.includes(k)))
          const mock = makeMock(def.path, { server })
          const port = await mock.start()
          try {
            const base = 'http://127.0.0.1:' + port + mock.prefix
            const argv = ['collection', 'run', collection, '--env-var', 'base=' + base, ...args]
            for (const [k, v] of Object.entries(vars)) argv.push('--env-var', k + '=' + v)
            const res = await postman(argv, dir)
            return { ...res, seen: mock.seen }
          }
          finally {
            await mock.stop()
          }
        }

        const refused = (seen) => seen.filter((s) => 300 <= s.status)
          .map((s) => s.method + ' ' + s.url + ' -> ' + s.status + ' ' + s.error)


        test('the Postman linter finds nothing in either collection or the environment',
          { skip: noCli }, async () => {
            const { files, dir } = apis[def.api]
            const collections = [...new Set(Object.keys(files).filter((p) => p.startsWith('collections/'))
              .map((p) => p.split('/')[1]))]
            const [env, ...linted] = await Promise.all([
              postman(['environment', 'lint', 'postman/environments'], dir),
              ...collections.map((c) => postman(['collection', 'lint', 'postman/collections/' + c], dir)),
            ])
            strictEqual(env.code, 0, env.out)
            linted.forEach((res, i) => {
              strictEqual(res.code, 0, collections[i] + ':\n' + res.out)
              ok(/No issues found/.test(res.out), collections[i] + ':\n' + res.out)
            })
          })


        test('every flow runs green against the definition, given its inputs', { skip: noCli }, async () => {
          const { model } = apis[def.api]
          const res = await run(def.api, 'postman/collections/' + model.main.kit.info.title + ' flows', inputs(def.api))
          deepStrictEqual(refused(res.seen), [])
          strictEqual(res.code, 0, res.out.slice(-3000))
          ok(0 < res.seen.length, 'no request reached the server')
        })


        test('without the records it needs, a strict run fails on the blocked steps and sends none of them',
          { skip: noCli }, async () => {
            const { model, files } = apis[def.api]
            const title = model.main.kit.info.title
            const records = Object.entries(YAML.parse(
              files['collections/' + title + ' flows/.resources/definition.yaml']).variables)
              .filter(([, v]) => '' === v).map(([k]) => k)
            const given = inputs(def.api)
            for (const k of records) delete given[k]

            const res = await run(def.api, 'postman/collections/' + title + ' flows', given)
            deepStrictEqual(refused(res.seen), [])
            if (0 === records.length) {
              strictEqual(res.code, 0, res.out.slice(-2000))
              return
            }
            strictEqual(res.code, 1, res.out.slice(-2000))
            const failures = res.out.split('\n').filter((l) => /^\s*\d+\.\s+(Error|AssertionError)/.test(l))
            ok(0 < failures.length, res.out.slice(-2000))
            for (const f of failures) ok(/blocked: /.test(f), 'not a blocked step: ' + f)
          })


        test('getonly sends nothing but GET requests', { skip: noCli }, async () => {
          const { model } = apis[def.api]
          const res = await run(def.api, 'postman/collections/' + model.main.kit.info.title + ' flows',
            inputs(def.api, { getonly: 'true', access_token: 'token-1' }))
          deepStrictEqual(refused(res.seen), [])
          deepStrictEqual([...new Set(res.seen.map((s) => s.method))], ['GET'])
          strictEqual(res.code, 0, res.out.slice(-2000))
        })


        test('every reference request is one the definition accepts', { skip: noCli }, async () => {
          const { model, files } = apis[def.api]
          const title = model.main.kit.info.title
          const folders = [...new Set(Object.keys(files)
            .filter((p) => p.startsWith('collections/' + title + '/') && p.endsWith('.request.yaml'))
            .map((p) => p.split('/')[2]))]

          // The stand-in seeds each collection with `<segment>-seed`, so a
          // variable a route binds after a collection's segment names that
          // record, whatever the entity is called.
          const seeds = (folder) => {
            const out = {}
            for (const [p, text] of Object.entries(files)) {
              if (!p.startsWith('collections/' + title + '/' + folder + '/') || !p.endsWith('.request.yaml')) continue
              const doc = YAML.parse(text)
              const segs = doc.url.replace(/^\{\{base\}\}/, '').replace(/\?.*$/, '').split('/')
              for (const pv of doc.pathVariables || []) {
                const at = segs.indexOf(':' + pv.key)
                const ref = /^\{\{([A-Za-z0-9_-]+)\}\}$/.exec(String(pv.value))
                const lit = 0 < at ? segs[at - 1] : ''
                if (null != ref && '' !== lit && !lit.startsWith(':') && null == out[ref[1]]) {
                  out[ref[1]] = lit + '-seed'
                }
              }
            }
            return out
          }

          const runs = await Promise.all(folders.map((folder) => {
            const own = folder.toLowerCase() + '_id'
            const vars = { ...inputs(def.api), ...seeds(folder) }
            const remembers = Object.keys(files).some((p) =>
              p.startsWith('collections/' + title + '/' + folder + '/') && /\/(List|Create) /.test(p))
            if (remembers) delete vars[own]
            else vars[own] ??= folder.toLowerCase() + '-seed'
            return run(def.api, 'postman/collections/' + title, vars, ['-i', folder])
          }))
          runs.forEach((res, i) => {
            deepStrictEqual(refused(res.seen), [], folders[i])
            strictEqual(res.code, 0, folders[i] + ':\n' + res.out.slice(-2000))
            ok(0 < res.seen.length, folders[i] + ': no request reached the server')
          })
        })
      })
    })
  }
})


// --- the credential and the token exchange ----------------------------------

describe('postman: credentials', () => {

  const BEARER = { in: 'header', name: 'Authorization', prefix: 'Bearer', type: 'http' }
  const EXCHANGE = { method: 'POST', path: 'oauth/token', response: 'access_token' }
  const thing = {
    thing: {
      name: 'thing', id: { field: 'id', name: 'id' }, fields: { id: field('id') },
      op: { list: { name: 'list', points: [point('GET', '/thing', ['thing'])] } },
    },
  }
  const secrets = (exchange) => ({ secrets: { name: 'secrets', active: true, config: { options: { exchange } } } })
  const withExchange = (on, exchange = EXCHANGE, extra = {}, option = undefined) => model(thing, {
    info: { auth: undefined, security: { ...BEARER, exchange } },
    feature: secrets({ active: on, grant: 'refresh_token', path: 'auth/token', request: 'refresh_token', ...extra }),
    option,
  })

  // A token endpoint as the issue's definition declares it: a form, with a
  // required grant_type that takes a refresh token.
  const tokenDef = (content) => ({
    operation: (m, p) => 'POST' === m && '/oauth/token' === p ?
      { protocol: 'http', requestBody: { content } } : undefined,
  })
  const FORM_TOKEN = tokenDef({
    'application/x-www-form-urlencoded': { schema: {
      type: 'object', required: ['grant_type'],
      properties: {
        grant_type: { type: 'string', enum: ['authorization_code', 'refresh_token'] },
        code: { type: 'string' },
        refresh_token: { type: 'string' },
      },
    } },
  })

  const files = (cat) => collectionFiles(cat)
  const definition = (cat) => YAML.parse(files(cat)['collections/Demo API/.resources/definition.yaml'])
  const envKeys = (cat) => YAML.parse(files(cat)['environments/demo.environment.yaml']).values.map((v) => v.key)
  const flows = (cat) => YAML.parse(files(cat)['collections/Demo API flows/.resources/definition.yaml'])
  const flowCat = (m, resolved) => {
    m.main.kit.flow = { BasicThingFlow: { name: 'BasicThingFlow', entity: 'thing', step: [{ o: 'list' }] } }
    return catalogue(m, resolved)
  }


  test('with the exchange off, the key itself is sent as the scheme declares and nothing is traded', () => {
    const cat = flowCat(withExchange(false), FORM_TOKEN)
    const { id, name, ...auth } = definition(cat).auth[0]
    deepStrictEqual(auth, { type: 'bearer', credentials: { token: '{{token}}' } })
    strictEqual(definition(cat).scripts, undefined)
    strictEqual(flows(cat).scripts, undefined)
    deepStrictEqual(envKeys(cat), ['base', 'token'])
    const readme = files(cat)['README.md']
    ok(readme.includes('The credential a run needs is `token`, which each request sends as the bearer token.'), readme)
    ok(!/access_token|refresh_token/.test(readme), readme)
    ok(readme.includes('--env-var token=...'), readme)

    const absent = flowCat(model(thing, { info: { auth: undefined, security: { ...BEARER, exchange: EXCHANGE } } }))
    strictEqual(definition(absent).scripts, undefined, 'an exchange without the secrets feature ran')
    deepStrictEqual(envKeys(absent), ['base', 'token'])
  })


  test('with the exchange on, the token endpoint is sent the media type and fields it declares', () => {
    const cat = flowCat(withExchange(true), FORM_TOKEN)
    const { id, name, ...auth } = definition(cat).auth[0]
    deepStrictEqual(auth, { type: 'bearer', credentials: { token: '{{access_token}}' } })

    for (const doc of [definition(cat), flows(cat)]) {
      const code = doc.scripts[0].code
      ok(code.includes('url: pm.variables.replaceIn("{{base}}/oauth/token")'), code)
      ok(code.includes('header: { "Content-Type": "application/x-www-form-urlencoded" }'), code)
      ok(code.includes('body: { mode: "urlencoded", urlencoded: [{ key: "grant_type", value: "refresh_token" }, ' +
        '{ key: "refresh_token", value: pm.variables.get("refresh") }] }'), code)
      ok(code.includes('if (!given("access_token") && given("refresh")'), code)
      ok(!code.includes('"token"') && !code.includes('"refresh_token")') && !code.includes('application/json'), code)
    }
    deepStrictEqual(envKeys(cat), ['base', 'refresh'])
    const readme = files(cat)['README.md']
    ok(readme.includes('The credential a run needs is `refresh`. Once a run, the collections\n' +
      'trade it at `POST {{base}}/oauth/token`, sending `application/x-www-form-urlencoded`,'), readme)
    ok(readme.includes('--env-var refresh=...'), readme)
    ok(!/`token`|`refresh_token`/.test(readme), readme)
    ok(!/--env-var (token|refresh_token)=/.test(readme), readme)

    const json = flowCat(withExchange(true), tokenDef({
      'application/json': { schema: { type: 'object', required: ['refresh_token'], properties: { refresh_token: { type: 'string' } } } },
    }))
    ok(definition(json).scripts[0].code.includes('header: { "Content-Type": "application/json" },\n' +
      '    body: { mode: "raw", raw: JSON.stringify({ "refresh_token": pm.variables.get("refresh") }) }'),
    definition(json).scripts[0].code)
  })


  test('the client-credentials grant sends a form and the client\'s own id and secret', () => {
    const cat = flowCat(withExchange(true, { ...EXCHANGE, grant: 'client_credentials', scope: 'things:read' }))
    const code = definition(cat).scripts[0].code
    ok(code.includes('"Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + ' +
      'btoa(form(pm.variables.get("client.id")) + ":" + form(pm.variables.get("client.secret")))'), code)
    ok(code.includes('urlencoded: [{ key: "grant_type", value: "client_credentials" }, { key: "scope", value: "things:read" }]'), code)
    deepStrictEqual(envKeys(cat), ['base', 'client.id', 'client.secret'])
    const readme = files(cat)['README.md']
    ok(readme.includes('The credentials a run needs are `client.id` and `client.secret`.'), readme)
    ok(readme.includes('--env-var client.id=... \\\n  --env-var client.secret=...'), readme)
    ok(!/client_id|client_secret/.test(readme + code), readme + code)

    const scoped = flowCat(model(thing, {
      info: { auth: undefined, security: { ...BEARER, exchange: { ...EXCHANGE, grant: 'client_credentials' } } },
      feature: secrets({ active: true }),
      option: { 'client.scope': { default: 'things:write' } },
    }))
    ok(definition(scoped).scripts[0].code.includes('{ key: "scope", value: "things:write" }'),
      'the scope the client option gives is not asked for')
  })


  // A hand-built model carries no option records of its own, so each record
  // here gives the default sdkgen's base model would.
  test('the exchange\'s variables are named at the paths the model gives its options', () => {
    const moved = {
      'client.id': { path: 'oauth.client', default: '' },
      'client.secret': { path: 'oauth.secret', default: '' },
      refresh: { path: 'oauth.refresh', default: '' },
    }

    const refresh = flowCat(withExchange(true, EXCHANGE, {}, moved), FORM_TOKEN)
    for (const doc of [definition(refresh), flows(refresh)]) {
      const code = doc.scripts[0].code
      ok(code.includes('{ key: "refresh_token", value: pm.variables.get("oauth.refresh") }'), code)
      ok(code.includes('if (!given("access_token") && given("oauth.refresh")'), code)
    }
    deepStrictEqual(envKeys(refresh), ['base', 'oauth.refresh'])
    const readme = files(refresh)['README.md']
    ok(readme.includes('The credential a run needs is `oauth.refresh`.'), readme)
    ok(readme.includes('--env-var oauth.refresh=...'), readme)

    const client = flowCat(withExchange(true, { ...EXCHANGE, grant: 'client_credentials' }, {}, moved))
    const code = definition(client).scripts[0].code
    ok(code.includes('btoa(form(pm.variables.get("oauth.client")) + ":" + form(pm.variables.get("oauth.secret")))'), code)
    ok(code.includes('if (!given("access_token") && given("oauth.client") && given("oauth.secret")'), code)
    deepStrictEqual(envKeys(client), ['base', 'oauth.client', 'oauth.secret'])
    ok(files(client)['README.md'].includes('The credentials a run needs are `oauth.client` and `oauth.secret`.'),
      files(client)['README.md'])

    const retired = flowCat(withExchange(true, EXCHANGE, {}, {
      refresh: { active: false, reason: 'not in this SDK', default: '' },
    }), FORM_TOKEN)
    deepStrictEqual(envKeys(retired), ['base', 'refresh'], 'a retired option is not named after itself')
  })


  test('where the model does not carry what the token endpoint takes, no exchange is written and a token is asked for', () => {
    const cases = [
      [undefined, 'the definition at hand does not declare what its token endpoint takes'],
      [tokenDef({ 'application/x-www-form-urlencoded': { schema: { type: 'object', required: ['grant_type'],
        properties: { grant_type: { enum: ['authorization_code'] }, refresh_token: {} } } } }),
      'its token endpoint takes no `grant_type` of `refresh_token`'],
      [tokenDef({ 'application/json': { schema: { type: 'object', required: ['refresh_token', 'client_id'],
        properties: { refresh_token: {}, client_id: {} } } } }),
      'its token endpoint requires `client_id`, which the model gives no value for'],
    ]
    for (const [resolved, why] of cases) {
      const cat = flowCat(withExchange(true), resolved)
      strictEqual(definition(cat).scripts, undefined, why)
      strictEqual(flows(cat).scripts, undefined, why)
      const { id, name, ...auth } = definition(cat).auth[0]
      deepStrictEqual(auth, { type: 'bearer', credentials: { token: '{{access_token}}' } })
      deepStrictEqual(envKeys(cat), ['base', 'access_token'])
      const readme = files(cat)['README.md']
      ok(readme.includes('The credential a run needs is `access_token`, which each request sends as the bearer token.'), readme)
      ok(readme.includes(why), readme)
      ok(readme.includes('Buy a token at `POST {{base}}/oauth/token` and give it as `access_token`.'), readme)
    }
  })


  test('in Postman, the exchange buys the token the requests then send', { skip: noCli }, async () => {
    const Http = require('node:http')
    const seen = []
    const server = Http.createServer((req, res) => {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, type: req.headers['content-type'] ?? '',
          authorization: req.headers.authorization ?? '', body })
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify('/oauth/token' === req.url ? { access_token: 'tok-1' } : [{ id: 't1' }]))
      })
    })
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    const base = 'http://127.0.0.1:' + server.address().port
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'postman-exchange-'))
    try {
      const runs = [
        [flowCat(withExchange(true), FORM_TOKEN), ['refresh=r 1']],
        [flowCat(withExchange(true, { ...EXCHANGE, grant: 'client_credentials' })), ['client.id=c!1', 'client.secret=s 2']],
        [flowCat(withExchange(false), FORM_TOKEN), ['token=key-1']],
      ]
      const got = []
      for (const [i, [cat, vars]] of runs.entries()) {
        const root = Path.join(dir, String(i))
        for (const [p, text] of Object.entries(collectionFiles(cat))) {
          Fs.mkdirSync(Path.dirname(Path.join(root, p)), { recursive: true })
          Fs.writeFileSync(Path.join(root, p), text)
        }
        seen.length = 0
        const res = await postman(['collection', 'run', 'collections/Demo API', '--env-var', 'base=' + base,
          ...vars.flatMap((v) => ['--env-var', v])], root)
        strictEqual(res.code, 0, res.out.slice(-2000))
        got.push(seen.map((s) => [s.method, s.url, s.type, s.authorization, s.body]))
      }
      deepStrictEqual(got, [
        [['POST', '/oauth/token', 'application/x-www-form-urlencoded', '', 'grant_type=refresh_token&refresh_token=r%201'],
          ['GET', '/thing', '', 'Bearer tok-1', '']],
        [['POST', '/oauth/token', 'application/x-www-form-urlencoded',
          'Basic ' + Buffer.from('c%211:s+2').toString('base64'), 'grant_type=client_credentials'],
        ['GET', '/thing', '', 'Bearer tok-1', '']],
        [['GET', '/thing', '', 'Bearer key-1', '']],
      ])
    }
    finally {
      server.close()
      Fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})


// --- options a model moves ----------------------------------------------------

describe('postman: options a model moves', () => {

  const API = `
main: kit: info: {
  title: 'Demo', version: '1.0.0', auth: true
  security: { type: 'http', in: 'header', name: 'Authorization', prefix: 'Basic' }
  servers: [ { url: 'http://localhost:8901' } ]
}
main: kit: config: headers: { 'content-type': 'application/json' }
main: kit: entity: thing: {
  alias: field: {}
  name: "thing"
  id: { field: "id", name: "id" }
  field: { id: { name: "id", kind: "field", type: "\`$STRING\`", required: true } }
  fields: { "id": { h: 'Id', n: "id", r: true, t: "\`$STRING\`" } }
  op: list: { name: "list", points: [ {
    g: {}, m: "GET", o: "/thing", s: [{ lit: "thing" }]
    t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
}
main: kit: flow: BasicThingFlow: {
  entity: "thing", kind: "basic", name: "BasicThingFlow", step: [ { o: "list" } ]
}
main: kit: target: 'seneca-provider': active: false
`

  let consumer
  let dir
  let files
  let unread

  before(async () => {
    consumer = stageConsumer({ recordLog: true })
    await consumer.addPackage(PKG)
    compileConsumer(consumer)

    const src = ['@"@voxgig/apidef/model/apidef.aontu"', '@"@voxgig/sdkgen/model/sdkgen.aontu"',
      '@"target/target-index.aontu"', '@"feature/feature-index.aontu"', "name: 'demo'",
      API, MOVED_OPTIONS, MOVED_USER, MOVED_REQUIRED].join('\n')
    const path = Path.join(consumer.sdk, 'model', 'moved-test.aontu')
    Fs.writeFileSync(path, src)
    const errs = []
    const model = new Aontu().generate(src, { path, errs })
    deepStrictEqual(errs.map((e) => e.msg), [])

    consumer.log.lines.length = 0
    files = {}
    for (const [p, text] of Object.entries((await generateInto(consumer, { model })).files)) {
      if (p.startsWith('postman/')) files[p.slice('postman/'.length)] = text
    }
    unread = consumer.log.lines.filter((l) => 'option-unread' === l.point)

    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'postman-moved-'))
    for (const [p, text] of Object.entries(files)) {
      Fs.mkdirSync(Path.dirname(Path.join(dir, p)), { recursive: true })
      Fs.writeFileSync(Path.join(dir, p), text)
    }
  })

  after(() => {
    if (null != dir) Fs.rmSync(dir, { recursive: true, force: true })
    if (null != consumer) consumer.cleanup()
  })


  test('the server and each credential are named at the paths the model gives them', () => {
    deepStrictEqual(unread.flatMap((l) => l.targets ?? []), [])

    const env = YAML.parse(files['environments/demo.environment.yaml'])
    deepStrictEqual(env.values.map((v) => v.key), ['endpoint.base', 'login.user', 'login.pass'])
    strictEqual(env.values[0].value, 'http://localhost:8901')

    const definition = YAML.parse(files['collections/Demo/.resources/definition.yaml'])
    strictEqual(definition.variables['endpoint.base'], 'http://localhost:8901')
    const { id, name, ...auth } = definition.auth[0]
    deepStrictEqual(auth, { type: 'basic',
      credentials: { username: '{{login.user}}', password: '{{login.pass}}' } })

    const requests = Object.entries(files).filter(([p]) => p.endsWith('.request.yaml'))
    ok(0 < requests.length, 'no request generated')
    for (const [p, text] of requests) {
      ok(YAML.parse(text).url.startsWith('{{endpoint.base}}/'), p + ': ' + YAML.parse(text).url)
    }

    const readme = files['README.md']
    ok(readme.includes('The credential a run needs is `login.user`, which each request sends as ' +
      'the user name of HTTP Basic, with `login.pass` as its password where the API asks for one.'),
    readme)
    ok(readme.includes('--env-var login.user=... \\\n  --env-var login.pass=...'), readme)

    for (const [p, text] of Object.entries(files)) {
      ok(!/\{\{(base|apikey|secret|username|password)\}\}|`(base|apikey|secret|username|password)`|^\s*- key: (base|apikey|secret|username|password)$/m.test(text),
        p + ' names an option where it was')
    }
  })


  test('in Postman, the variables at those paths lint clean and reach the server with the credential',
    { skip: noCli }, async () => {
      const lint = await Promise.all([
        postman(['environment', 'lint', 'environments'], dir),
        postman(['collection', 'lint', 'collections/Demo'], dir),
        postman(['collection', 'lint', 'collections/Demo flows'], dir),
      ])
      lint.forEach((res, i) => {
        strictEqual(res.code, 0, res.out)
        ok(0 === i || /No issues found/.test(res.out), res.out)
      })

      const seen = []
      const server = require('node:http').createServer((req, res) => {
        seen.push([req.method, req.url, req.headers.authorization ?? ''])
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify([{ id: 't1' }]))
      })
      await new Promise((done) => server.listen(0, '127.0.0.1', done))
      try {
        const res = await postman(['collection', 'run', 'collections/Demo flows',
          '--environment', 'environments/demo.environment.yaml',
          '--env-var', 'endpoint.base=http://127.0.0.1:' + server.address().port,
          '--env-var', 'login.user=key-1', '--env-var', 'login.pass=sec-1'], dir)
        strictEqual(res.code, 0, res.out.slice(-2000))
        deepStrictEqual(seen, [['GET', '/thing', 'Basic ' + Buffer.from('key-1:sec-1').toString('base64')]])
      }
      finally {
        server.close()
      }
    })
})
