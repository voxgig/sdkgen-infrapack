// The Seneca provider target's own suite.
//
// These tests used to live in sdkgen's `recordkey.test.ts`,
// `seedrecord.test.ts`, `generate.test.ts` and `external.test.ts`. They moved
// here with the target, which is the point of migrating: the target's
// coverage travels with the target, and sdkgen's closed guard suites shrink
// by exactly the target that left them.
//
// Two kinds of test live here, and they load the components differently on
// purpose:
//
//   - GENERATION tests run on `@voxgig/sdkgen/testkit`, so the pipeline under
//     test is the real one — `package add` installs this package into a
//     staged consumer, the consumer's components are compiled the way its own
//     build compiles them, and generation runs from `.sdk`.
//   - UNIT tests on an exported helper load the built component and
//     call the function directly. That is how they were written in sdkgen and
//     it is still the right shape: the cases below are hand-built model
//     fragments from real APIs, and driving them through a whole generation
//     would test the fragment's plumbing rather than the function.

const { test, describe, before, after } = require('node:test')
const { ok, strictEqual, deepStrictEqual, rejects } = require('node:assert')

const Fs = require('node:fs')
const Path = require('node:path')
const Os = require('node:os')
const { execFileSync, spawnSync } = require('node:child_process')

const { Aontu } = require('aontu')
const { Script } = require('node:vm')

const { stageConsumer, generateInto } = require('@voxgig/sdkgen/testkit')
const { entityOps } = require('@voxgig/sdkgen')

const { defs, buildApi, apiModel, MOVED_OPTIONS, MOVED_USER, MOVED_REQUIRED } = require('./support')


const PKG = Path.resolve(__dirname, '..')
const CMP = Path.join(PKG, '.build', 'cmp', 'seneca-provider')


// Load a built component and hand back its exports.
//
// `@voxgig/sdkgen` is shimmed to the resolved package rather than left to
// Node: the component requires it by bare name, which is right for a consumer
// (it has the dependency) and resolvable here only because this package
// devDepends on it. Shimming keeps the two readings the same one. A sibling
// module that is not shimmed loads from the component's own folder.
function loadComponent(file, extraShims = {}) {
  const path = Path.join(CMP, file.replace(/\.ts$/, '.js'))
  const js = Fs.readFileSync(path, 'utf8')

  const shims = { '@voxgig/sdkgen': require('@voxgig/sdkgen'), ...extraShims }
  const req = (p) => (p in shims ? shims[p] :
    require(p.startsWith('.') ? Path.join(Path.dirname(path), p) : p))

  const mod = { exports: {} }
  const fn = new Function(
    'exports', 'require', 'module', '__dirname', '__filename', js)
  fn(mod.exports, req, mod, Path.dirname(path), path)
  return mod.exports
}


// The API this target is generated from. Small, but carrying the shapes that
// have historically broken provider generation: an entity with a full CRUD
// set and an id binding, a required and an optional field, and a load op with
// a real path param.
const API = `
main: kit: info: { title: 'Demo', version: '1.0.0', auth: false }
main: kit: config: headers: { 'content-type': 'application/json' }

main: kit: entity: planet: {
  alias: field: {}
  name: "planet"
  id: { field: "id", name: "id" }
  field: {
    id:     { name: "id",     kind: "field", type: "\`$STRING\`", required: true }
    title:  { name: "title",  kind: "field", type: "\`$STRING\`", required: true }
    radius: { name: "radius", kind: "field", type: "\`$NUMBER\`" }
  }
  fields: {
    "id": { h: 'Id', n: "id",     r: true,  t: "\`$STRING\`" }
    "radius": { h: 'Radius', n: "radius", r: false, t: "\`$NUMBER\`" }
    "title": { h: 'Title', n: "title",  r: true,  t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/planet", s: [{ lit: "planet" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" }
      ] }
      m: "GET", o: "/planet/{id}", s: [{ lit: "planet" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: { name: "create", points: [ {
      g: { body: [ { k: "body", n: "title", r: true, t: "\`$STRING\`" } ] }
      m: "POST", o: "/planet", s: [{ lit: "planet" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" } ]
        body: [ { k: "body", n: "title", r: false, t: "\`$STRING\`" } ]
      }
      m: "PATCH", o: "/planet/{id}", s: [{ lit: "planet" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" }
      ] }
      m: "DELETE", o: "/planet/{id}", s: [{ lit: "planet" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicPlanetFlow: {
  entity: "planet", kind: "basic", name: "BasicPlanetFlow"
  step: [
    { o: "create", i: { ref: "planet_ref01" } }
    { o: "list" }
    { o: "update", i: {
        ref: "planet_ref01", srcdatavar: "planet_ref01_data",
        suffix: "_up0", textfield: "title" } }
    { o: "load", i: {
        ref: "planet_ref01", srcdatavar: "planet_ref01_data", suffix: "_dt0" } }
    { o: "remove", i: { ref: "planet_ref01", suffix: "_rm0" } }
  ]
}
`


// A second entity whose name leads with a digit — what apidef produces for a
// resource like `/3ds-sessions`.
const DIGIT_ENTITY = `
main: kit: entity: '3ds_session': {
  alias: field: {}
  name: "3ds_session"
  id: { field: "id", name: "id" }
  field: {
    id: { name: "id", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: { "id": { h: 'Id', n: "id", r: true, t: "\`$STRING\`" } }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/3ds-session", s: [{ lit: "3ds-session" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "s01" }
      ] }
      m: "GET", o: "/3ds-session/{id}", s: [{ lit: "3ds-session" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: Basic3dsSessionFlow: {
  entity: "3ds_session", kind: "basic", name: "Basic3dsSessionFlow"
  step: [
    { o: "list" }
    { o: "load", i: {
        ref: "3ds_session_ref01", srcdatavar: "3ds_session_ref01_data", suffix: "_dt0" } }
  ]
}
`


// AN ENTITY WITH CUSTOM ACTIONS, mirroring github-sdk's real `pull`.
//
// `update` carries the canonical PATCH plus a `merge` ACTION point — apidef's
// shape for GitHub's `PUT /repos/{owner}/{repo}/pulls/{n}/merge`, the case
// this whole mechanism exists for. `create` carries a second action, so
// `save$` has to route by the op that owns the action rather than assuming
// `update`: `upload_image` on an entity carrying an id is still a create.
const ACTION_ENTITY = `
main: kit: entity: pull: {
  alias: field: {}
  name: "pull"
  id: { field: "id", name: "id" }
  field: {
    id:    { name: "id",    kind: "field", type: "\`$STRING\`", required: true }
    title: { name: "title", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "id": { h: 'Id', n: "id",    r: true, t: "\`$STRING\`" }
    "title": { h: 'Title', n: "title", r: true, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/pull", s: [{ lit: "pull" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" }
      ] }
      m: "GET", o: "/pull/{id}", s: [{ lit: "pull" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: {
      name: "create"
      points: [
        {
          g: { body: [ { k: "body", n: "title", r: true, t: "\`$STRING\`" } ] }
          m: "POST", o: "/pull", s: [{ lit: "pull" }]
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
        {
          g: {
            params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" } ]
            body: [ { k: "body", n: "image", r: false, t: "\`$STRING\`" } ]
          }
          m: "POST", o: "/pull/{id}/image"
          s: [{ lit: "pull" }, { var: "id" }, { lit: "image" }]
          q: { '$action': "upload_image", exist: [ "id" ] }
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
      ]
    }
    update: {
      name: "update"
      points: [
        {
          g: {
            params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" } ]
            body: [ { k: "body", n: "title", r: false, t: "\`$STRING\`" } ]
          }
          m: "PATCH", o: "/pull/{id}", s: [{ lit: "pull" }, { var: "id" }]
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
        {
          g: {
            params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" } ]
            body: [ { k: "body", n: "commit_title", r: false, t: "\`$STRING\`" } ]
          }
          m: "PUT", o: "/pull/{id}/merge"
          s: [{ lit: "pull" }, { var: "id" }, { lit: "merge" }]
          q: { '$action': "merge", exist: [ "id" ] }
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
      ]
    }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" }
      ] }
      m: "DELETE", o: "/pull/{id}", s: [{ lit: "pull" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicPullFlow: {
  entity: "pull", kind: "basic", name: "BasicPullFlow"
  step: [
    { o: "create", i: { ref: "pull_ref01" } }
    { o: "list" }
    { o: "update", i: {
        ref: "pull_ref01", srcdatavar: "pull_ref01_data",
        suffix: "_up0", textfield: "title" } }
    { o: "load", i: {
        ref: "pull_ref01", srcdatavar: "pull_ref01_data", suffix: "_dt0" } }
    { o: "remove", i: { ref: "pull_ref01", suffix: "_rm0" } }
  ]
}
`


// AN ENTITY WHOSE ONLY WRITE OP IS AN ACTION. Its `update` has a single
// point and that point is an action route — the entity has no plain update
// at all. It must still generate a `save$`: dropping the entity, or the cmd,
// leaves the action unreachable, which is the state this change is fixing.
const ACTION_ONLY_ENTITY = `
main: kit: entity: badge: {
  alias: field: {}
  name: "badge"
  id: { field: "id", name: "id" }
  field: {
    id: { name: "id", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: { "id": { h: 'Id', n: "id", r: true, t: "\`$STRING\`" } }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/badge", s: [{ lit: "badge" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "b01" } ]
        body: [ { k: "body", n: "reason", r: false, t: "\`$STRING\`" } ]
      }
      m: "POST", o: "/badge/{id}/award"
      s: [{ lit: "badge" }, { var: "id" }, { lit: "award" }]
      q: { '$action': "award", exist: [ "id" ] }
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: {
        params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "b01" } ]
      }
      m: "POST", o: "/badge/{id}/retire"
      s: [{ lit: "badge" }, { var: "id" }, { lit: "retire" }]
      q: { '$action': "retire", exist: [ "id" ] }
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicBadgeFlow: {
  entity: "badge", kind: "basic", name: "BasicBadgeFlow"
  step: [ { o: "list" } ]
}
`


// AN ENTITY WHOSE ACTION ROUTE IS SHALLOWER THAN ITS CANONICAL ONE.
//
// Zoom's shape: the canonical update is `/user/{user_id}/meeting/{id}` and
// needs the parent, while the `status` action hangs off `/meeting/{id}` and
// does not. The guards are computed from the CANONICAL points (opParams drops
// action points), so a guard emitted ahead of the action branch demands a key
// the action's own route has no segment for.
//
// `remove` carries an action too, whose response is the action's own — an
// archive record, not the deleted meeting.
const PARENT_ACTION_ENTITY = `
main: kit: entity: meeting: {
  alias: field: {}
  name: "meeting"
  id: { field: "id", name: "id" }
  field: {
    id:    { name: "id",    kind: "field", type: "\`$STRING\`", required: true }
    topic: { name: "topic", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "id": { h: 'Id', n: "id",    r: true, t: "\`$STRING\`" }
    "topic": { h: 'Topic', n: "topic", r: true, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: { params: [
        { k: "param", n: "user_id", or: "user_id", r: true, t: "\`$STRING\`", ex: "u01" }
      ] }
      m: "GET", o: "/user/{user_id}/meeting"
      s: [{ lit: "user" }, { var: "user_id" }, { lit: "meeting" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "user_id", or: "user_id", r: true, t: "\`$STRING\`", ex: "u01" }
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "m01" }
      ] }
      m: "GET", o: "/user/{user_id}/meeting/{id}"
      s: [{ lit: "user" }, { var: "user_id" }, { lit: "meeting" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: {
      name: "update"
      points: [
        {
          g: {
            params: [
              { k: "param", n: "user_id", or: "user_id", r: true, t: "\`$STRING\`", ex: "u01" }
              { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "m01" }
            ]
            body: [ { k: "body", n: "topic", r: false, t: "\`$STRING\`" } ]
          }
          m: "PATCH", o: "/user/{user_id}/meeting/{id}"
          s: [{ lit: "user" }, { var: "user_id" }, { lit: "meeting" }, { var: "id" }]
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
        {
          g: {
            params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "m01" } ]
            body: [ { k: "body", n: "state", r: false, t: "\`$STRING\`" } ]
          }
          m: "PUT", o: "/meeting/{id}/status"
          s: [{ lit: "meeting" }, { var: "id" }, { lit: "status" }]
          q: { '$action': "status", exist: [ "id" ] }
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
      ]
    }
    remove: {
      name: "remove"
      points: [
        {
          g: { params: [
            { k: "param", n: "user_id", or: "user_id", r: true, t: "\`$STRING\`", ex: "u01" }
            { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "m01" }
          ] }
          m: "DELETE", o: "/user/{user_id}/meeting/{id}"
          s: [{ lit: "user" }, { var: "user_id" }, { lit: "meeting" }, { var: "id" }]
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
        {
          g: { params: [
            { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "m01" }
          ] }
          m: "POST", o: "/meeting/{id}/archive"
          s: [{ lit: "meeting" }, { var: "id" }, { lit: "archive" }]
          q: { '$action': "archive", exist: [ "id" ] }
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
      ]
    }
  }
}

main: kit: flow: BasicMeetingFlow: {
  entity: "meeting", kind: "basic", name: "BasicMeetingFlow"
  step: [ { o: "list" } ]
}
`


// AN ENTITY WITH A SAVE ACTION, A MUTABLE FIELD AND NO `load` CMD, whose only
// update point is the action. Nothing here can perform a plain id-bearing
// save, and nothing can load a record to mutate — so a generated test that
// does both fails in a package whose supported action works perfectly.
const NO_LOAD_ENTITY = `
main: kit: entity: alert: {
  alias: field: {}
  name: "alert"
  id: { field: "id", name: "id" }
  field: {
    id:   { name: "id",   kind: "field", type: "\`$STRING\`", required: true }
    note: { name: "note", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "id": { h: 'Id', n: "id",   r: true, t: "\`$STRING\`" }
    "note": { h: 'Note', n: "note", r: true, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/alert", s: [{ lit: "alert" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "a01" } ]
        body: [ { k: "body", n: "note", r: false, t: "\`$STRING\`" } ]
      }
      m: "POST", o: "/alert/{id}/ack"
      s: [{ lit: "alert" }, { var: "id" }, { lit: "ack" }]
      q: { '$action': "ack", exist: [ "id" ] }
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicAlertFlow: {
  entity: "alert", kind: "basic", name: "BasicAlertFlow"
  step: [ { o: "list" } ]
}
`


// A SINGLETON: a load whose route names no record, and a field that is a
// number or null — brontie's balance, in miniature.
const SINGLETON_ENTITY = `
main: kit: entity: balance: {
  alias: field: {}
  name: "balance"
  field: {
    alertAt: { name: "alertAt", kind: "field", type: "\`$NUMBER\`", required: true }
    amount:  { name: "amount",  kind: "field", type: "\`$NUMBER\`", required: true }
  }
  fields: {
    "alertAt": { h: 'Alert At', n: "alertAt", r: true,
      t: [ "\`$ONE\`", [ "\`$NUMBER\`", "\`$NULL\`" ] ] }
    "amount": { h: 'Amount', n: "amount", r: true, t: "\`$NUMBER\`" }
  }
  op: {
    load: { name: "load", points: [ {
      g: {}, m: "GET", o: "/balance", s: [{ lit: "balance" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicBalanceFlow: {
  entity: "balance", kind: "basic", name: "BasicBalanceFlow"
  step: [ { o: "load" } ]
}
`


// CREATE-ONLY, with no id in the model: brontie's voucher.
const CREATE_ONLY_ENTITY = `
main: kit: entity: voucher: {
  alias: field: {}
  name: "voucher"
  field: {
    product: { name: "product", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "product": { h: 'Product', n: "product", r: true, t: "\`$STRING\`" }
  }
  op: {
    create: { name: "create", points: [ {
      g: { body: [ { k: "body", n: "product", r: true, t: "\`$STRING\`" } ] }
      m: "POST", o: "/voucher", s: [{ lit: "voucher" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicVoucherFlow: {
  entity: "voucher", kind: "basic", name: "BasicVoucherFlow"
  step: [ { o: "create", i: { ref: "voucher_ref01" } } ]
}
`


// AN ENTITY THE API KEYS BY `username`, NOT `id` — github's user, in
// miniature. Its response carries an `id` of its own, unrelated to the key,
// and an `owner` OBJECT under a name a path parameter could also take.
const ACCOUNT_ENTITY = `
main: kit: entity: account: {
  alias: field: {}
  name: "account"
  id: { field: "id", name: "id" }
  field: {
    id:       { name: "id",       kind: "field", type: "\`$NUMBER\`" }
    username: { name: "username", kind: "field", type: "\`$STRING\`", required: true }
    owner:    { name: "owner",    kind: "field", type: "\`$OBJECT\`" }
    bio:      { name: "bio",      kind: "field", type: "\`$STRING\`" }
  }
  fields: {
    "id":       { h: 'Id', n: "id",       r: false, t: "\`$NUMBER\`" }
    "username": { h: 'Username', n: "username", r: true,  t: "\`$STRING\`" }
    "owner":    { h: 'Owner', n: "owner",    r: false, t: "\`$OBJECT\`" }
    "bio":      { h: 'Bio', n: "bio",      r: false, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/account", s: [{ lit: "account" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "username", or: "username", r: true, t: "\`$STRING\`", ex: "u01" }
      ] }
      m: "GET", o: "/account/{username}", s: [{ lit: "account" }, { var: "username" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: { name: "create", points: [ {
      g: { body: [
        { k: "body", n: "username", r: true, t: "\`$STRING\`" }
        { k: "body", n: "bio", r: false, t: "\`$STRING\`" }
      ] }
      m: "POST", o: "/account", s: [{ lit: "account" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [ { k: "param", n: "username", or: "username", r: true, t: "\`$STRING\`", ex: "u01" } ]
        body: [ { k: "body", n: "bio", r: false, t: "\`$STRING\`" } ]
      }
      m: "PATCH", o: "/account/{username}", s: [{ lit: "account" }, { var: "username" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "username", or: "username", r: true, t: "\`$STRING\`", ex: "u01" }
      ] }
      m: "DELETE", o: "/account/{username}", s: [{ lit: "account" }, { var: "username" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicAccountFlow: {
  entity: "account", kind: "basic", name: "BasicAccountFlow"
  step: [ { o: "list" } ]
}
`


// A COMPOSITE KEY, as apidef derives for github's repo: two path parameters
// address one record, and the response carries them elsewhere — the owner
// inside an object, the repo under \`name\`.
const REPO_ENTITY = `
main: kit: entity: repo: {
  alias: field: {}
  name: "repo"
  id: { field: "id", name: "id", parts: ["owner", "repo"], sep: "/", from: { owner: "owner.login", repo: "name" } }
  field: {
    id:          { name: "id",          kind: "field", type: "\`$STRING\`" }
    name:        { name: "name",        kind: "field", type: "\`$STRING\`", required: true }
    owner:       { name: "owner",       kind: "field", type: "\`$OBJECT\`" }
    description: { name: "description", kind: "field", type: "\`$STRING\`" }
  }
  fields: {
    "id":          { h: 'Id', n: "id",          r: false, t: "\`$STRING\`" }
    "name":        { h: 'Name', n: "name",        r: true,  t: "\`$STRING\`" }
    "owner":       { h: 'Owner', n: "owner",       r: false, t: "\`$OBJECT\`" }
    "description": { h: 'Description', n: "description", r: false, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/repos", s: [{ lit: "repos" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "owner", or: "owner", r: true, t: "\`$STRING\`", ex: "o01" }
        { k: "param", n: "repo", or: "repo", r: true, t: "\`$STRING\`", ex: "r01" }
      ] }
      m: "GET", o: "/repos/{owner}/{repo}", s: [{ lit: "repos" }, { var: "owner" }, { var: "repo" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: { name: "create", points: [ {
      g: { body: [
        { k: "body", n: "name", r: true, t: "\`$STRING\`" }
        { k: "body", n: "description", r: false, t: "\`$STRING\`" }
      ] }
      m: "POST", o: "/user/repos", s: [{ lit: "user" }, { lit: "repos" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [
          { k: "param", n: "owner", or: "owner", r: true, t: "\`$STRING\`", ex: "o01" }
          { k: "param", n: "repo", or: "repo", r: true, t: "\`$STRING\`", ex: "r01" }
        ]
        body: [ { k: "body", n: "description", r: false, t: "\`$STRING\`" } ]
      }
      m: "PATCH", o: "/repos/{owner}/{repo}", s: [{ lit: "repos" }, { var: "owner" }, { var: "repo" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "owner", or: "owner", r: true, t: "\`$STRING\`", ex: "o01" }
        { k: "param", n: "repo", or: "repo", r: true, t: "\`$STRING\`", ex: "r01" }
      ] }
      m: "DELETE", o: "/repos/{owner}/{repo}", s: [{ lit: "repos" }, { var: "owner" }, { var: "repo" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicRepoFlow: {
  entity: "repo", kind: "basic", name: "BasicRepoFlow"
  step: [ { o: "list" } ]
}
`


// A PARENT PARAMETER THAT IS NOT A JAVASCRIPT IDENTIFIER. Entity names are
// canonized; parameter names are not, so a hyphen reaches the model. The
// entity also has create and remove but NO update, so a round-trip that
// saved a loaded record again would create twice.
const LEDGER_ENTITY = `
main: kit: entity: ledger: {
  alias: field: {}
  name: "ledger"
  id: { field: "id", name: "id" }
  field: {
    id:   { name: "id",   kind: "field", type: "\`$STRING\`", required: true }
    memo: { name: "memo", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "id":   { h: 'Id', n: "id",   r: true, t: "\`$STRING\`" }
    "memo": { h: 'Memo', n: "memo", r: true, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: { params: [
        { k: "param", n: "account-id", or: "account-id", r: true, t: "\`$STRING\`", ex: "a01" }
      ] }
      m: "GET", o: "/account/{account-id}/ledger"
      s: [{ lit: "account" }, { var: "account-id" }, { lit: "ledger" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "account-id", or: "account-id", r: true, t: "\`$STRING\`", ex: "a01" }
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "l01" }
      ] }
      m: "GET", o: "/account/{account-id}/ledger/{id}"
      s: [{ lit: "account" }, { var: "account-id" }, { lit: "ledger" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: { name: "create", points: [ {
      g: {
        params: [ { k: "param", n: "account-id", or: "account-id", r: true, t: "\`$STRING\`", ex: "a01" } ]
        body: [ { k: "body", n: "memo", r: true, t: "\`$STRING\`" } ]
      }
      m: "POST", o: "/account/{account-id}/ledger"
      s: [{ lit: "account" }, { var: "account-id" }, { lit: "ledger" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "account-id", or: "account-id", r: true, t: "\`$STRING\`", ex: "a01" }
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "l01" }
      ] }
      m: "DELETE", o: "/account/{account-id}/ledger/{id}"
      s: [{ lit: "account" }, { var: "account-id" }, { lit: "ledger" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicLedgerFlow: {
  entity: "ledger", kind: "basic", name: "BasicLedgerFlow"
  step: [ { o: "list" } ]
}
`


// UPDATE AND REMOVE, BUT NO CREATE: a round-trip has nothing of its own to
// write, so none can be generated.
const SETTING_ENTITY = `
main: kit: entity: setting: {
  alias: field: {}
  name: "setting"
  id: { field: "id", name: "id" }
  field: {
    id:    { name: "id",    kind: "field", type: "\`$STRING\`", required: true }
    value: { name: "value", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "id":    { h: 'Id', n: "id",    r: true, t: "\`$STRING\`" }
    "value": { h: 'Value', n: "value", r: true, t: "\`$STRING\`" }
  }
  op: {
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "s01" }
      ] }
      m: "GET", o: "/setting/{id}", s: [{ lit: "setting" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "s01" } ]
        body: [ { k: "body", n: "value", r: false, t: "\`$STRING\`" } ]
      }
      m: "PUT", o: "/setting/{id}", s: [{ lit: "setting" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "s01" }
      ] }
      m: "DELETE", o: "/setting/{id}", s: [{ lit: "setting" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicSettingFlow: {
  entity: "setting", kind: "basic", name: "BasicSettingFlow"
  step: [ { o: "load", i: {
    ref: "setting_ref01", srcdatavar: "setting_ref01_data", suffix: "_dt0" } } ]
}
`


// CREATE NEEDS A PARENT THE UPDATE DOES NOT: a project is created inside an
// org and addressed by its own id from then on. The guard for \`org\` belongs
// to the create branch alone.
const PROJECT_ENTITY = `
main: kit: entity: project: {
  alias: field: {}
  name: "project"
  id: { field: "id", name: "id" }
  field: {
    id:    { name: "id",    kind: "field", type: "\`$STRING\`", required: true }
    title: { name: "title", kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "id":    { h: 'Id', n: "id",    r: true, t: "\`$STRING\`" }
    "title": { h: 'Title', n: "title", r: true, t: "\`$STRING\`" }
  }
  op: {
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" }
      ] }
      m: "GET", o: "/project/{id}", s: [{ lit: "project" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: { name: "create", points: [ {
      g: {
        params: [ { k: "param", n: "org", or: "org", r: true, t: "\`$STRING\`", ex: "o01" } ]
        body: [ { k: "body", n: "title", r: true, t: "\`$STRING\`" } ]
      }
      m: "POST", o: "/org/{org}/project", s: [{ lit: "org" }, { var: "org" }, { lit: "project" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [ { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" } ]
        body: [ { k: "body", n: "title", r: false, t: "\`$STRING\`" } ]
      }
      m: "PATCH", o: "/project/{id}", s: [{ lit: "project" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "id", or: "id", r: true, t: "\`$STRING\`", ex: "p01" }
      ] }
      m: "DELETE", o: "/project/{id}", s: [{ lit: "project" }, { var: "id" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicProjectFlow: {
  entity: "project", kind: "basic", name: "BasicProjectFlow"
  step: [ { o: "load", i: {
    ref: "project_ref01", srcdatavar: "project_ref01_data", suffix: "_dt0" } } ]
}
`


// A COMPOSITE KEY WITH AN ACTION ON A READ CMD. Two path parameters address
// one record and a third route — `/latest` — is folded into `load` as an
// action, so the action has to be handed the same two parameters the canonical
// read is, rather than the joined id under the terminal parameter's name.
const MIRROR_ENTITY = `
main: kit: entity: mirror: {
  alias: field: {}
  name: "mirror"
  id: { field: "id", name: "id", parts: ["owner", "slug"], sep: "/", from: { owner: "owner", slug: "slug" } }
  field: {
    id:    { name: "id",    kind: "field", type: "\`$STRING\`" }
    owner: { name: "owner", kind: "field", type: "\`$STRING\`", required: true }
    slug:  { name: "slug",  kind: "field", type: "\`$STRING\`", required: true }
    note:  { name: "note",  kind: "field", type: "\`$STRING\`" }
  }
  fields: {
    "id":    { h: 'Id', n: "id",    r: false, t: "\`$STRING\`" }
    "owner": { h: 'Owner', n: "owner", r: true,  t: "\`$STRING\`" }
    "slug":  { h: 'Slug', n: "slug",  r: true,  t: "\`$STRING\`" }
    "note":  { h: 'Note', n: "note",  r: false, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: {}, m: "GET", o: "/mirror", s: [{ lit: "mirror" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: {
      name: "load"
      points: [
        {
          g: { params: [
            { k: "param", n: "owner", or: "owner", r: true, t: "\`$STRING\`", ex: "o01" }
            { k: "param", n: "slug", or: "slug", r: true, t: "\`$STRING\`", ex: "s01" }
          ] }
          m: "GET", o: "/mirror/{owner}/{slug}"
          s: [{ lit: "mirror" }, { var: "owner" }, { var: "slug" }]
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
        {
          g: { params: [
            { k: "param", n: "owner", or: "owner", r: true, t: "\`$STRING\`", ex: "o01" }
            { k: "param", n: "slug", or: "slug", r: true, t: "\`$STRING\`", ex: "s01" }
          ] }
          m: "GET", o: "/mirror/{owner}/{slug}/latest"
          s: [{ lit: "mirror" }, { var: "owner" }, { var: "slug" }, { lit: "latest" }]
          q: { '$action': "latest", exist: [ "owner", "slug" ] }
          t: { req: "\`reqdata\`", res: "\`body\`" }
        }
      ]
    }
  }
}

main: kit: flow: BasicMirrorFlow: {
  entity: "mirror", kind: "basic", name: "BasicMirrorFlow"
  step: [ { o: "list" } ]
}
`


// A KEY NAMED LIKE THE PROVIDER'S OWN BOOKKEEPING. The provider parks an
// unrelated API `id` under `<provider>_id`, so in a provider called `demo` the
// name `demo_id` is taken — and this entity, nested under `/demo/{demo_id}/`
// and keyed by `slug`, already has a required parent key of exactly that name.
// Named `emblem` rather than `badge` only so it does not collide with the
// action-only fixture above.
const EMBLEM_ENTITY = `
main: kit: entity: emblem: {
  alias: field: {}
  name: "emblem"
  id: { field: "id", name: "id" }
  field: {
    demo_id: { name: "demo_id", kind: "field", type: "\`$STRING\`", required: true }
    slug:    { name: "slug",    kind: "field", type: "\`$STRING\`", required: true }
    label:   { name: "label",   kind: "field", type: "\`$STRING\`", required: true }
  }
  fields: {
    "demo_id": { h: 'Demo', n: "demo_id", r: true, t: "\`$STRING\`" }
    "slug":    { h: 'Slug', n: "slug",    r: true, t: "\`$STRING\`" }
    "label":   { h: 'Label', n: "label",  r: true, t: "\`$STRING\`" }
  }
  op: {
    list: { name: "list", points: [ {
      g: { params: [
        { k: "param", n: "demo_id", or: "demo_id", r: true, t: "\`$STRING\`", ex: "d01" }
      ] }
      m: "GET", o: "/demo/{demo_id}/emblem"
      s: [{ lit: "demo" }, { var: "demo_id" }, { lit: "emblem" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    load: { name: "load", points: [ {
      g: { params: [
        { k: "param", n: "demo_id", or: "demo_id", r: true, t: "\`$STRING\`", ex: "d01" }
        { k: "param", n: "slug", or: "slug", r: true, t: "\`$STRING\`", ex: "s01" }
      ] }
      m: "GET", o: "/demo/{demo_id}/emblem/{slug}"
      s: [{ lit: "demo" }, { var: "demo_id" }, { lit: "emblem" }, { var: "slug" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    create: { name: "create", points: [ {
      g: {
        params: [ { k: "param", n: "demo_id", or: "demo_id", r: true, t: "\`$STRING\`", ex: "d01" } ]
        body: [
          { k: "body", n: "slug", r: true, t: "\`$STRING\`" }
          { k: "body", n: "label", r: true, t: "\`$STRING\`" }
        ]
      }
      m: "POST", o: "/demo/{demo_id}/emblem"
      s: [{ lit: "demo" }, { var: "demo_id" }, { lit: "emblem" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    update: { name: "update", points: [ {
      g: {
        params: [
          { k: "param", n: "demo_id", or: "demo_id", r: true, t: "\`$STRING\`", ex: "d01" }
          { k: "param", n: "slug", or: "slug", r: true, t: "\`$STRING\`", ex: "s01" }
        ]
        body: [ { k: "body", n: "label", r: false, t: "\`$STRING\`" } ]
      }
      m: "PATCH", o: "/demo/{demo_id}/emblem/{slug}"
      s: [{ lit: "demo" }, { var: "demo_id" }, { lit: "emblem" }, { var: "slug" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
    remove: { name: "remove", points: [ {
      g: { params: [
        { k: "param", n: "demo_id", or: "demo_id", r: true, t: "\`$STRING\`", ex: "d01" }
        { k: "param", n: "slug", or: "slug", r: true, t: "\`$STRING\`", ex: "s01" }
      ] }
      m: "DELETE", o: "/demo/{demo_id}/emblem/{slug}"
      s: [{ lit: "demo" }, { var: "demo_id" }, { lit: "emblem" }, { var: "slug" }]
      t: { req: "\`reqdata\`", res: "\`body\`" } } ] }
  }
}

main: kit: flow: BasicEmblemFlow: {
  entity: "emblem", kind: "basic", name: "BasicEmblemFlow"
  step: [ { o: "list" } ]
}
`


// The generated TypeScript SDK, compiled and loaded, so a provider can be
// driven against the SDK's own offline mock transport rather than a stand-in.
// The SDK has no runtime dependencies; only the type roots are borrowed.
// The caller owns `dir` once it has one, and removes it in an `after`. Until
// then this does: a throw on the way — a compile error, a missing entry
// module — otherwise leaves the checkout behind with nobody holding its path,
// as compileProvider's own finally already prevented.
function compileSdk(files, Name = 'Demo') {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'infrapack-sdk-'))
  let sdk = null
  try {
    for (const [p, content] of Object.entries(files)) {
      if (p.startsWith('ts/src/')) {
        const dest = Path.join(dir, p.slice('ts/'.length))
        Fs.mkdirSync(Path.dirname(dest), { recursive: true })
        Fs.writeFileSync(dest, content)
      }
    }
    execFileSync(process.execPath, [
      Path.join(PKG, 'node_modules', 'typescript', 'bin', 'tsc'),
      '-p', Path.join(dir, 'src', 'tsconfig.json'),
      '--typeRoots', Path.join(PKG, 'node_modules', '@types'),
      '--noCheck', '--sourceMap', 'false',
    ], { cwd: PKG, stdio: 'inherit' })
    sdk = { dir, module: require(Path.join(dir, 'dist', Name + 'SDK.js')) }
  }
  finally {
    if (null == sdk) {
      Fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  return sdk
}


// Generated providers exist only during the test; compile them via npm too.
function compileProvider(src) {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'infrapack-provider-'))
  try {
    const input = Path.join(dir, 'provider.cts')
    Fs.writeFileSync(input, src)
    execFileSync(process.execPath, [process.env.npm_execpath,
      'run', 'build:provider-test', '--', '--outDir', dir, input,
    ], { cwd: PKG, stdio: 'inherit' })
    return Fs.readFileSync(Path.join(dir, 'provider.cjs'), 'utf8')
  }
  finally {
    Fs.rmSync(dir, { recursive: true, force: true })
  }
}


// Load a GENERATED provider and hand back the entity cmd map it builds.
//
// The provider is a plain module: it requires its own package.json and the
// SDK, calls `this.export('provider/entityBuilder')`, and hands that builder
// the map of `entity.<name>.cmd.<cmd>.action` functions. Shimming those three
// things is enough to call one of those functions directly, with a recording
// SDK in `this.shared.sdk` — no Seneca, no SDK, no server, and the code under
// test is the emitted source rather than a paraphrase of it.
function loadProvider(files, name, sdkModule) {
  const path = Object.keys(files).find((p) => p.endsWith(`src/${name}.ts`))
  ok(null != path, 'no provider source generated:\n  ' +
    Object.keys(files).join('\n  '))

  const js = compileProvider(String(files[path]))

  const stub = { version: '0.0.0' }
  const req = (p) => p.endsWith('package.json') ? stub :
    null != sdkModule ? sdkModule : new Proxy({}, {
      get: () => class Stub { },
    })

  const mod = { exports: {} }
  new Function('exports', 'require', 'module', js)(mod.exports, req, mod)

  const plugin = mod.exports.default || mod.exports

  let entity = null
  const seneca = {
    export: () => (_self, spec) => { entity = spec.entity },
    message: () => { },
    prepare: () => { },
    shared: {},
  }

  plugin.call(seneca, { sdk: {} })
  ok(null != entity, 'the provider registered no entity map')

  return entity
}


// A recording stand-in for the SDK: every call is captured as
// [accessor, op, argument], and nothing else happens. `respond` shapes the
// answer, for a test about what the provider does with a response.
function recordingSdk(calls, respond) {
  return new Proxy({}, {
    get: (_t, acc) => () => new Proxy({}, {
      get: (_t2, op) => async (arg) => {
        calls.push([String(acc), String(op), arg])
        const data = null != respond ? respond(String(acc), String(op), arg) : { id: 'r0' }
        // `list` resolves to a list of SDK entities, everything else to one.
        return 'list' === String(op) ?
          [{ data: () => data }] : { data: () => data }
      },
    }),
  })
}


// Drive one generated cmd action.
function drive(entity, entname, cmd, msg, calls, respond) {
  const self = { shared: { sdk: recordingSdk(calls, respond) } }
  return entity[entname].cmd[cmd].action.call(self, (d) => d, msg)
}


// The `msg` seneca-entity hands a save: the entity, and `data$(false)` as the
// record's own fields. `action$` is deliberately NOT in there — seneca-entity
// excludes every trailing-`$` field from data$(false), which is why the
// provider reads it off the message and the entity instead.
function saveMsg(data, extra) {
  return { q: {}, ent: { data$: () => ({ ...data }) }, ...(extra || {}) }
}


function consumerModel(sdk, extra, api = API, name = 'demo') {
  const src = [
    '@"@voxgig/apidef/model/apidef.aontu"',
    '@"@voxgig/sdkgen/model/sdkgen.aontu"',
    '@"target/target-index.aontu"',
    '@"feature/feature-index.aontu"',
    'name: ' + JSON.stringify(name),
    api,
    extra || '',
  ].join('\n')

  const path = Path.join(sdk, 'model', 'generate-test.aontu')
  Fs.writeFileSync(path, src)

  const errs = []
  const model = new Aontu().generate(src, { path, errs })
  strictEqual(errs.length, 0,
    'model did not compile: ' + errs.map((e) => e.msg).join(' | '))

  return model
}


describe('seneca-provider target, from its package', () => {

  let consumer

  // IT NEEDS `ts`. This is a consumer target: Main throws without the target
  // it wraps, so the staged consumer installs the bundled `ts` alongside this
  // package. That is the dependency direction the migration made explicit —
  // package -> bundled, which is the safe one — and there is no manifest
  // field that states it, so this `before` block is where it is visible.
  before(async () => {
    consumer = stageConsumer({ recordLog: true })
    await consumer.add('target', consumer.bundledRef('target', 'ts'))
    await consumer.addPackage(PKG)
    const config = Path.join(consumer.root, 'tsconfig.json')
    const outdir = Path.join(consumer.sdk, 'dist', 'cmp')
    Fs.copyFileSync(Path.join(PKG, 'tsconfig.json'), config)
    execFileSync(process.execPath, [process.env.npm_execpath,
      'run', 'build', '--', '--project', config, '--outDir', outdir,
    ], { cwd: PKG, stdio: 'inherit' })
    Fs.cpSync(Path.join(consumer.sdk, 'src', 'cmp'), outdir, {
      recursive: true,
      filter: (path) => !path.endsWith('.ts') && Path.basename(path) !== 'fragment',
    })
  })

  after(() => {
    if (null != consumer) consumer.cleanup()
  })


  // DOES THE INSTALLED TEST KIT SUPPORT OUT-OF-TREE GENERATION?
  //
  // `generateInto`'s `outside` option — declaring the destinations an
  // `output: path` target writes to — is newer than the published sdkgen this
  // package depends on. Without it the kit treats any path outside the
  // consumer root as a bug and throws, which is the right default and exactly
  // what an out-of-tree target trips.
  //
  // Probed rather than version-compared: a result carrying an `outside` map is
  // a kit that has the feature, whatever it calls itself. The two tests below
  // SKIP when it is absent and start running the moment sdkgen ships it — a
  // visible skip, never a silent pass, which is this project's own rule for a
  // capability the environment lacks.
  let outsideSupported = false

  before(async () => {
    const probe = await generateInto(consumer, { model: consumerModel(consumer.sdk) })
    outsideSupported = undefined !== probe.outside
  })


  test('generating it takes no language from sdkgen\'s frozen tables', async () => {
    const { legacyUses } = require('@voxgig/sdkgen/dist/legacy/language.js')
    legacyUses()
    await generateInto(consumer, { model: consumerModel(consumer.sdk) })
    deepStrictEqual(legacyUses(), [],
      'a target here passed a language\'s name to an sdkgen helper, or supplies no ' +
      '.sdk/src/cmp/<target>/Language_<target>.ts')
  })


  test('package add installs the target', () => {
    const files = consumer.files()

    ok(files.includes('model/target/seneca-provider.aontu'), 'no target model')
    ok(files.some((f) => f.startsWith('src/cmp/seneca-provider/')),
      'no components')
    ok(files.some((f) => f.startsWith('tm/seneca-provider/')), 'no templates')
  })


  // The placeholder scan sdkgen's `generate.test.ts` runs over the bundled
  // consumer targets. It is that suite's only content guard, and this target
  // leaving means it has to be run here instead — a Copy or Fragment added
  // without `...ctx$.stdrep` would otherwise ship a package naming itself
  // "ProjectName" at runtime with every suite green.
  test('it generates a provider, with no placeholder left in it', async () => {
    const { files, leaks } = await generateInto(consumer,
      { model: consumerModel(consumer.sdk) })

    const mine = Object.keys(files).filter((p) => p.startsWith('seneca-provider/'))
    ok(0 < mine.length,
      'nothing generated:\n  ' + Object.keys(files).join('\n  '))

    deepStrictEqual(leaks.filter((l) => l.startsWith('seneca-provider/')), [],
      'a placeholder survived into the generated provider')
  })


  // THE PROVIDER'S .gitignore IS GENERATED, NOT TEMPLATED — and it has to be.
  //
  // It used to come from `tm/seneca-provider/.gitignore`, which meant it
  // reached only people working from a checkout: npm never publishes a file
  // by that name, whatever `files` says, so everyone who installed from the
  // registry generated a provider repo with no ignore file at all.
  //
  // `.jostraca/` is the line that matters most: jostraca drops its meta log
  // and a full duplicate of the last generated output into the provider repo
  // on every run, so without it the first regeneration leaves hundreds of
  // untracked files behind.
  test('the gitignore is generated, not copied', async () => {
    const { files } = await generateInto(consumer,
      { model: consumerModel(consumer.sdk) })

    const ignore = files['seneca-provider/.gitignore']
    ok(null != ignore, 'no .gitignore generated:\n  ' +
      Object.keys(files).filter((p) => p.startsWith('seneca-provider/'))
        .join('\n  '))

    const lines = String(ignore).split('\n').map((l) => l.trim())
      .filter((l) => '' !== l && !l.startsWith('#'))

    for (const needed of ['node_modules/', '.jostraca/', '*.tsbuildinfo']) {
      ok(lines.includes(needed),
        'the provider .gitignore stopped ignoring ' + needed)
    }
  })


  // OUT OF TREE, which is this target's defining mode.
  //
  // The provider is not a folder of the SDK repo: it is a separate npm
  // package with its own repo, reached through `output: path`. sdkgen's
  // `external.test.ts` owns the MECHANISM — placement, partition, refusal —
  // for every target; what belongs here is that THIS target is generated
  // correctly through it, because that is the only mode a real project uses
  // it in.
  const OUT = '../acme-provider'

  test('it generates into its own repo, not into the SDK repo', async (t) => {
    if (!outsideSupported) {
      return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
        + 'support, so out-of-tree generation cannot be expressed here')
    }

    const { files, outside, leaks } = await generateInto(consumer, {
      model: consumerModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
      outside: [OUT],
    })

    const provider = outside[OUT]

    // The destination IS the package: its manifest sits at the root, not
    // under a `seneca-provider/` subfolder.
    ok(null != provider['package.json'],
      'no package.json at the output root — generated:\n  ' +
      Object.keys(provider).join('\n  '))

    // ...and nothing of it stayed behind in the SDK repo.
    const strays = Object.keys(files).filter((p) => p.startsWith('seneca-provider/'))
    deepStrictEqual(strays, [],
      'the provider ALSO generated into the SDK repo')

    // The `ts` SDK still generates in-tree — the external partition must not
    // take the rest of the project with it.
    ok(Object.keys(files).some((p) => p.startsWith('ts/')),
      'the SDK stopped generating when the provider went out of tree')

    // SCOPED TO THE PROVIDER. The staged consumer also generates `ts`, whose
    // `src/feature/test/AGENTS.md` carries a known-benign `ProjectName`
    // mention that sdkgen pins in its own suite; asserting the whole list
    // empty here would be this package making a claim about another target.
    deepStrictEqual(leaks.filter((l) => l.startsWith(OUT + '/')), [],
      'a placeholder survived into the generated provider')
  })


  // EVERY ACTION IN A GENERATED WORKFLOW IS PINNED TO A SHA.
  //
  // An organisation can REQUIRE it (`sha_pinning_required`), and a workflow
  // naming a tag then fails to START: no jobs, no logs, just
  // `startup_failure` on every push. The senecajs org has that policy on, so
  // the generated build workflow never ran once in the repository it was
  // generated for — weeks of red marks that said nothing about the code.
  test('generated workflows pin every action to a SHA', async (t) => {
    if (!outsideSupported) {
      return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
        + 'support, so out-of-tree generation cannot be expressed here')
    }

    const { outside } = await generateInto(consumer, {
      model: consumerModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
      outside: [OUT],
    })

    const workflows = Object.keys(outside[OUT])
      .filter((p) => p.startsWith('.github/workflows/'))

    ok(0 < workflows.length, 'no workflows were generated')

    for (const wf of workflows) {
      for (const line of outside[OUT][wf].split('\n')) {
        const m = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line)
        if (null == m) {
          continue
        }
        ok(/@[0-9a-f]{40}$/.test(m[1]),
          wf + ' names an action by tag, which cannot start under a '
          + 'sha-pinning policy: ' + m[1])
      }
    }
  })


  // A provider generated into another repository has no `.sdk` of its own
  // there, so a trust script beside it could only fail.
  test('a provider generated into another repository gets no trust script', async (t) => {
    if (!outsideSupported) {
      return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
        + 'support, so out-of-tree generation cannot be expressed here')
    }

    const { files, outside } = await generateInto(consumer, {
      model: consumerModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
      outside: [OUT],
    })

    ok(null != outside[OUT]['.github/workflows/publish.yml'], 'no publish workflow was generated')
    strictEqual(outside[OUT]['.sdk/admin/setup-npm-trust.sh'], undefined)
    const claims = Object.entries(files)
      .filter(([p, s]) => p.endsWith('setup-npm-trust.sh') && s.includes('=publish.yml'))
    deepStrictEqual(claims.map(([p]) => p), [], 'an SDK trust script registers the provider workflow')
  })


  // THE PUBLISH CREDENTIAL NEVER SHARES A JOB WITH PROJECT CODE.
  //
  // Trusted publishing mints a credential for any job granted
  // `id-token: write`, and a dependency lifecycle script can ask the runner
  // for it. A job that both installs dependencies and holds that permission
  // can therefore be made to publish as this package before its own gates
  // finish — so the install lives in a job with no id-token, and the
  // credential in a job that installs nothing.
  test('the publish job installs nothing and runs no project code', async (t) => {
    if (!outsideSupported) {
      return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
        + 'support, so out-of-tree generation cannot be expressed here')
    }

    const { outside } = await generateInto(consumer, {
      model: consumerModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
      outside: [OUT],
    })

    const wf = outside[OUT]['.github/workflows/publish.yml']
    ok(null != wf, 'no publish workflow was generated')

    // Split the file at each top-level job key, so each job's steps are
    // attributed to the job that actually holds them.
    const jobs = {}
    let current = null
    for (const line of wf.split('\n')) {
      const m = /^  ([a-z][a-z0-9_-]*):\s*$/.exec(line)
      if (null != m) {
        current = m[1]
        jobs[current] = []
        continue
      }
      if (null != current) {
        jobs[current].push(line)
      }
    }

    const credentialed = Object.keys(jobs)
      .filter((j) => jobs[j].some((l) => /id-token:\s*write/.test(l)))

    ok(0 < credentialed.length,
      'no job requests id-token: write — trusted publishing cannot work')

    for (const job of credentialed) {
      const body = jobs[job].join('\n')

      // `npm install -g npm@latest` is npm itself, not a project dependency:
      // no package.json is consulted for it.
      const installs = /run:\s*npm (install|ci)(?!\s+-g)/.test(body)
      ok(!installs,
        'job "' + job + '" holds the publish credential AND installs '
        + 'project dependencies')

      ok(!/npm (run build|test)\b/.test(body),
        'job "' + job + '" holds the publish credential AND runs project code')
    }
  })


  // HOW THE PROVIDER DEPENDS ON THE SDK IT WRAPS.
  //
  // The default is the published package, pinned. That is wrong whenever the
  // SDK is not on a registry: the dependency 404s and the provider cannot be
  // installed, built, tested or released at all. @seneca/github-provider sat
  // in exactly that state, so the git-tag form is not a convenience.
  describe('the sdk dependency', () => {

    const manifestDep = async (t, overlay) => {
      if (!outsideSupported) {
        return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
          + 'support, so out-of-tree generation cannot be expressed here')
      }

      const { files, outside } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'\n"
          + overlay),
        outside: [OUT],
      })

      const pkg = JSON.parse(outside[OUT]['package.json'])
      const sdkpkg = Object.keys(pkg.dependencies)
        .find((n) => !n.startsWith('@seneca/'))
      const tspkg = JSON.parse(files['ts/package.json']).name

      return { pkg, sdkpkg, tspkg, spec: pkg.dependencies[sdkpkg] }
    }


    test('defaults to the published package, pinned', async (t) => {
      const got = await manifestDep(t, '')
      if (null == got) return

      ok(/^\^\d+\.\d+\.\d+/.test(got.spec),
        'default dependency is not a pinned version: ' + got.spec)
      strictEqual(got.sdkpkg, got.tspkg,
        'the provider depends on a package other than the one the ts target names')
    })


    test('a git kind points at the tag, in the SDK\'s own repo', async (t) => {
      const got = await manifestDep(t,
        "main: kit: target: 'seneca-provider': sdk: dep: {\n"
        + "  kind: 'git'\n"
        + "  ref: 'v9.9.9'\n"
        + "}")
      if (null == got) return

      ok(got.spec.startsWith('github:'),
        'not a github dependency: ' + got.spec)

      ok(got.spec.endsWith('#v9.9.9'),
        'the ref did not reach the dependency: ' + got.spec)

      // NO `::path:` SUBDIRECTORY, EVER. npm's spec parser accepts it and
      // reports a gitSubdir, so it reads as supported — and the INSTALLER
      // ignores it, cloning the repo and opening package.json at the root.
      // That was measured on linux, macOS and Windows: ENOENT on all three.
      // An SDK in a subdirectory uses `kind: 'release'` instead.
      ok(!got.spec.includes('::path:'),
        'the dependency carries a subdirectory npm will ignore: ' + got.spec)
    })


    // THE FORM THAT WORKS FOR THIS TOOLCHAIN'S OWN LAYOUT. sdkgen generates
    // the SDK into `ts/`, which no git dependency can reach; a release asset
    // is `npm pack` output attached to the tag, and npm installs an https
    // tarball without looking at the repository layout at all.
    test('a release kind points at the tag\'s asset', async (t) => {
      const got = await manifestDep(t,
        "main: kit: target: 'seneca-provider': sdk: dep: {\n"
        + "  kind: 'release'\n"
        + "  ref: 'v9.9.9'\n"
        + "}")
      if (null == got) return

      ok(got.spec.startsWith('https://github.com/'),
        'not an https tarball: ' + got.spec)
      ok(got.spec.includes('/releases/download/v9.9.9/'),
        'the ref did not reach the asset path: ' + got.spec)
      ok(got.spec.endsWith('.tgz'),
        'not a tarball: ' + got.spec)
    })


    // NPM RESOLVES A GIT DEPENDENCY AGAINST THE REPOSITORY ROOT, and sdkgen
    // generates the SDK into `ts/`. A project whose SDK package is therefore
    // unreachable by `github:owner/repo#ref` states the whole value instead,
    // and it must survive verbatim — composing it would defeat the point.
    test('an explicit spec is emitted verbatim', async (t) => {
      const url = 'https://github.com/acme/sdk/releases/download/v1/sdk-1.tgz'
      const got = await manifestDep(t,
        "main: kit: target: 'seneca-provider': sdk: dep: spec: '" + url + "'")
      if (null == got) return

      strictEqual(got.spec, url)
    })


    // A git dependency with no ref follows the default branch, so an install
    // today and an install tomorrow can differ. Refusing is the whole reason
    // the ref is not optional.
    test('a git kind with no ref is refused, by name', async (t) => {
      if (!outsideSupported) {
        return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
          + 'support, so out-of-tree generation cannot be expressed here')
      }

      let err = null
      try {
        await generateInto(consumer, {
          model: consumerModel(consumer.sdk,
            "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'\n"
            + "main: kit: target: 'seneca-provider': sdk: dep: kind: 'git'"),
          outside: [OUT],
        })
      }
      catch (e) {
        err = e
      }

      ok(null != err, 'a git dependency with no ref generated anyway')
      ok(/ref/.test(String(err.message)),
        'the refusal does not name the missing ref: ' + err.message)
    })

  })


  // THE SDK SOURCE IS NAMED BY A PIN, NOT BY A PATH ON SOMEONE'S DISK.
  //
  // `output: sdkrel` is the walk back from this repo to the SDK repo through
  // the filesystem, and it used to be committed here — into the docs, the
  // live-test instructions and the develop-locally recipe. That made
  // generated content depend on one machine's directory layout:
  // voxgig-solardemo-sdk committed '../../voxgig-sdk/voxgig-solardemo-sdk',
  // where `voxgig-sdk` is a workspace directory on one laptop and no part of
  // any model. A second developer with both repos under a differently named
  // parent regenerated a diff in tracked files and read instructions that
  // were wrong on one of the two machines.
  //
  // It also made the repo ungenerable from anywhere else: the same model
  // produces a different provider depending on where the SDK happens to sit,
  // so two layouts could never both satisfy `check-generate`.
  //
  // sdkgen's `external.test.ts` still owns the MECHANISM — derivation, the
  // warning, a declared value replacing both. What lives here is that the
  // value no longer reaches generated content at all.
  describe('the SDK pin', () => {

    // The inversion of the test this replaces. Declared as loudly as
    // possible — an explicit `output: sdkrel` — and still absent from every
    // generated file.
    test('a declared `output: sdkrel` reaches NO generated file', async (t) => {
      if (!outsideSupported) {
        return t.skip('the installed @voxgig/sdkgen test kit has no `outside` '
          + 'support, so out-of-tree generation cannot be expressed here')
      }

      const { outside } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'\n" +
          "main: kit: target: 'seneca-provider': output: sdkrel: '../../acme-sdk'"),
        outside: [OUT],
      })

      const leaked = Object.entries(outside[OUT])
        .filter(([, content]) => String(content).includes('../../acme-sdk'))
        .map(([p]) => p)

      deepStrictEqual(leaked, [],
        'a filesystem walk back to the SDK was committed into generated files')
    })


    test('the pin names the SDK repository and its release tag', async (t) => {
      if (!outsideSupported) {
        return t.skip('no `outside` support in the installed test kit')
      }

      const { outside } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
        outside: [OUT],
      })

      const raw = outside[OUT]['sdk-pin.json']
      ok(null != raw, 'no sdk-pin.json: ' + Object.keys(outside[OUT]).join(', '))

      const pin = JSON.parse(raw)
      ok(/^https?:\/\//.test(pin.repo), 'the pin has no repository: ' + pin.repo)

      // `v<version>` is what the SDK's publish workflow cuts for its primary
      // npm target, so the pin cannot drift from the dependency version.
      strictEqual(pin.tag, 'v' + pin.version,
        'the pinned tag is not the release tag for the pinned version')
    })


    // The pin is the committed fact; the checkout is derived from it and
    // disposable. Committing it would vendor the whole SDK into a repo that
    // already depends on its published package.
    test('the fetched checkout is gitignored', async (t) => {
      if (!outsideSupported) {
        return t.skip('no `outside` support in the installed test kit')
      }

      const { outside } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
        outside: [OUT],
      })

      const pin = JSON.parse(outside[OUT]['sdk-pin.json'])
      const ignore = String(outside[OUT]['.gitignore'] || '')

      ok(ignore.split('\n').some((l) => l.trim() === '.sdksrc/'),
        'the fetched SDK checkout is not gitignored:\n' + ignore.slice(-400))
      ok(pin.dir.startsWith('.sdksrc/'),
        'the pin points outside the ignored folder: ' + pin.dir)
    })


    // Regeneration has to be possible from the fetched checkout, which means
    // the Makefile has to pass the destination at RUN TIME — the SDK's own
    // model cannot describe being cloned in here.
    test('the Makefile regenerates through the generate-time override',
      async (t) => {
        if (!outsideSupported) {
          return t.skip('no `outside` support in the installed test kit')
        }

        const { outside } = await generateInto(consumer, {
          model: consumerModel(consumer.sdk,
            "main: kit: target: 'seneca-provider': output: path: '" + OUT + "'"),
          outside: [OUT],
        })

        const mk = String(outside[OUT].Makefile || '')

        ok(/^regen:/m.test(mk), 'no regen target:\n' + mk.slice(-500))
        ok(mk.includes('SDKGEN_EXTERNAL'),
          'regen does not pass the destination at generate time')
        ok(mk.includes('"enclosing":true'),
          'regen does not ask for the enclosing layout, which is refused by default')
      })

  })


  // `output: root: true`: the provider repository carries its own `.sdk/`,
  // which has no `ts` target, and the SDK is a dependency released elsewhere.
  describe('a builder in the provider repository', () => {

    // What the README tells such a project to declare. The generator refuses a
    // rooted target while the top phase would write the SDK repository's files.
    const ROOTED = [
      'main: kit: phase: top: active: false',
      'main: kit: phase: build: active: false',
      'main: kit: doc: active: false',
      "main: kit: target: 'seneca-provider': output: root: true",
    ].join('\n')

    // Rooted by the standard Root, or under seneca-provider/ by a test kit
    // whose default Root predates `output: root`.
    const provided = (files, name) =>
      files[name] ?? files['seneca-provider/' + name]

    function standaloneModel(sdk, extra = '') {
      const src = [
        '@"@voxgig/apidef/model/apidef.aontu"',
        '@"@voxgig/sdkgen/model/sdkgen.aontu"',
        '@"target/seneca-provider.aontu"',
        '@"feature/feature-index.aontu"',
        "name: 'demo'",
        API,
        ROOTED,
        extra,
      ].join('\n')

      const path = Path.join(sdk, 'model', 'generate-test.aontu')
      Fs.writeFileSync(path, src)

      const errs = []
      const model = new Aontu().generate(src, { path, errs })
      strictEqual(errs.length, 0,
        'model did not compile: ' + errs.map((e) => e.msg).join(' | '))

      return model
    }

    const generate = (extra) =>
      generateInto(consumer, { model: standaloneModel(consumer.sdk, extra) })

    const refusal = async (model) => {
      try {
        await generateInto(consumer, { model })
      }
      catch (err) {
        return String(err.message)
      }
      return null
    }

    const SDKSRC = () => Path.join(consumer.root, '.sdksrc')

    // The SDK's compiled model as `make sdk-src` would fetch it, under the
    // name its own ts target gives its package.
    let DERIVED
    before(async () => {
      const { files } = await generateInto(consumer, { model: consumerModel(consumer.sdk) })
      DERIVED = JSON.parse(files['ts/package.json']).name
    })

    function fetchSdk(version, change = (_kit) => { }, name = DERIVED) {
      const model = standaloneModel(consumer.sdk)
      const kit = JSON.parse(JSON.stringify({
        entity: model.main.kit.entity,
        info: model.main.kit.info,
        config: model.main.kit.config,
      }))
      change(kit)

      const dir = Path.join(SDKSRC(), 'demo-sdk', '.sdk', 'model')
      Fs.mkdirSync(dir, { recursive: true })
      Fs.writeFileSync(Path.join(dir, 'sdk.json'), JSON.stringify({
        name: 'demo',
        origin: 'voxgig-sdk',
        main: { kit: { ...kit, target: { ts: { publish: { version } } } } },
      }))

      const ts = Path.join(SDKSRC(), 'demo-sdk', 'ts')
      Fs.mkdirSync(ts, { recursive: true })
      Fs.writeFileSync(Path.join(ts, 'package.json'),
        JSON.stringify({ name, version }))
    }

    const unfetch = () => Fs.rmSync(SDKSRC(), { recursive: true, force: true })

    after(unfetch)


    test('regenerates with its own builder, not the SDK project\'s', async () => {
      unfetch()
      const { files } = await generate("main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")
      const mk = provided(files, 'Makefile')

      ok(null != mk, 'no Makefile generated')
      ok(mk.includes('for d in def model/guide; do'),
        'regen does not take the SDK\'s API definition and guide')
      ok(mk.includes('cd .sdk && npm install'), 'regen does not run the builder')
      ok(!mk.includes('SDKGEN_EXTERNAL'),
        'regen still drives the SDK project\'s builder')
    })


    test('needs no ts target, and depends on the SDK it names', async () => {
      unfetch()
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")

      const pkg = JSON.parse(provided(files, 'package.json'))
      strictEqual(pkg.dependencies[DERIVED], '^2.3.4')

      const pin = JSON.parse(provided(files, 'sdk-pin.json'))
      strictEqual(pin.tag, 'v2.3.4')
      ok(pin.note.includes('.sdk/model/project.aontu'),
        'the pin does not say where the version is set: ' + pin.note)
    })


    test('the manifest names the README among what ships', async () => {
      unfetch()
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")

      const pkg = JSON.parse(provided(files, 'package.json'))
      deepStrictEqual(pkg.files, ['dist', 'doc', 'src/**/*.ts', 'LICENSE', 'README.md'])
    })


    test('registers its own publish workflow with npm, and nothing else', async () => {
      unfetch()
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")

      const script = provided(files, '.sdk/admin/setup-npm-trust.sh')
      ok(null != script, 'no trust script: ' +
        Object.keys(files).filter((f) => f.includes('admin/')).join(', '))

      const wf = provided(files, '.github/workflows/publish.yml')
      const pkg = /^# Publishes (\S+) to npm/m.exec(wf)[1]
      deepStrictEqual(script.match(/--(repository|publish) '[^']+'/g), [
        "--repository 'senecajs/seneca-demo-provider'",
        `--publish '${pkg}=publish.yml'`,
      ])
      ok(wf.includes('--repository senecajs/seneca-demo-provider'),
        'the workflow does not name the repository it is trusted from')
      ok(wf.includes('.sdk/admin/setup-npm-trust.sh'),
        'the workflow does not name the script that registers it')

      const cased = await generate("main: kit: target: 'seneca-provider': sdk: version: '2.3.4'\n" +
        "main: kit: repo: host: 'GitHub.com'")
      ok(null != provided(cased.files, '.sdk/admin/setup-npm-trust.sh'),
        'a host name is case-insensitive, but GitHub.com lost the script')

      // Still written off github.com, refusing, so an earlier one cannot linger.
      const moved = await generate("main: kit: target: 'seneca-provider': sdk: version: '2.3.4'\n" +
        "main: kit: repo: host: 'gitlab.example.com'")
      const refusal = provided(moved.files, '.sdk/admin/setup-npm-trust.sh')
      ok(null != refusal && /^exit 1$/m.test(refusal) && !refusal.includes('--publish'),
        'off github.com the script must refuse rather than go missing: ' + refusal)
    })


    test('`sdk.package` names a package the derivation cannot', async () => {
      unfetch()
      const { files } = await generate("main: kit: target: 'seneca-provider': sdk: " +
        "{ package: '@acme/widgets', version: '1.0.0' }")

      const pkg = JSON.parse(provided(files, 'package.json'))
      strictEqual(pkg.dependencies['@acme/widgets'], '^1.0.0')
    })


    test('a builder without a ts target must name the SDK version', async () => {
      const msg = await refusal(standaloneModel(consumer.sdk))
      ok(null != msg, 'generated without knowing the SDK version')
      ok(msg.includes('sdk.version'), 'the refusal does not name the key: ' + msg)
    })


    test('`sdk.version` is refused in the SDK project', async () => {
      const msg = await refusal(consumerModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': sdk: version: '9.9.9'"))
      ok(null != msg, 'an SDK-project provider accepted sdk.version')
      ok(msg.includes('output: root: true'),
        'the refusal does not say where the key applies: ' + msg)
    })


    test('an unfetched SDK is reported as unchecked', async () => {
      unfetch()
      consumer.log.lines.length = 0
      await generate("main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")

      ok(consumer.log.lines.some((l) => 'sdk-source-unchecked' === l.point),
        'no warning that the model went unchecked')
    })


    test('a model matching the fetched SDK generates', async () => {
      fetchSdk('2.3.4')
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")
      ok(null != provided(files, 'package.json'), 'nothing generated')
    })


    test('an entity differing from the fetched SDK is refused', async () => {
      fetchSdk('2.3.4', (kit) => { delete kit.entity.planet.op.remove })
      const msg = await refusal(standaloneModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'"))

      ok(null != msg, 'generated from a model the SDK does not have')
      ok(msg.includes('entity.planet.op.remove'), 'the refusal does not name it: ' + msg)
    })


    // Names alone agree in every case below.
    const REFUSED = {
      'a route': [(kit) => { kit.entity.planet.op.load.points[0].o = '/planets/{id}' },
        'entity.planet.op.load.points[0].o'],
      'a path parameter': [(kit) => { kit.entity.planet.op.load.points[0].g.params[0].n = 'pid' },
        'entity.planet.op.load.points[0].g.params[0].n'],
      'a custom action': [(kit) => { kit.entity.planet.op.update.points[0].q = { $action: 'merge' } },
        'entity.planet.op.update.points[0].q.$action'],
      'the identity': [(kit) => { kit.entity.planet.id = { field: 'title', name: 'title' } },
        'entity.planet.id.field'],
      'a field\'s type': [(kit) => { kit.entity.planet.fields.radius.t = '`$STRING`' },
        'entity.planet.fields.radius.t'],
      'a field\'s requiredness': [(kit) => { kit.entity.planet.fields.radius.r = true },
        'entity.planet.fields.radius.r'],
      'the authentication': [(kit) => { kit.info.auth = true },
        'info.auth'],
      'the servers': [(kit) => { kit.info.servers = [{ url: 'https://api.example.com' }] },
        'info.servers[0]'],
      'a link by path parameter': [(kit) => {
        kit.entity.planet.relations = { ancestors: [[{ kind: 'param', entity: '$.main.kit.entity.star' }]] }
      }, 'entity.planet.relations.ancestors[0]'],
    }

    for (const [what, [change, where]] of Object.entries(REFUSED)) {
      test(what + ' differing from the fetched SDK is refused', async () => {
        fetchSdk('2.3.4', change)
        const msg = await refusal(standaloneModel(consumer.sdk,
          "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'"))

        ok(null != msg, 'generated from a model the SDK does not have')
        ok(msg.includes(where), 'the refusal does not name ' + where + ': ' + msg)
      })
    }


    test('a link of a kind other than a path parameter is not compared', async () => {
      fetchSdk('2.3.4', (kit) => {
        kit.entity.planet.relations = {
          ancestors: [
            [{ kind: 'segment', entity: '$.main.kit.entity.star' }],
            [{ kind: 'query', via: 'star_id', entity: '$.main.kit.entity.star' },
              { kind: 'body', via: 'star_id', entity: '$.main.kit.entity.star' }],
            [{ kind: 'field', via: 'star_id', entity: '$.main.kit.entity.star' }],
          ],
          area: '$.main.kit.area.core',
        }
      })
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")
      ok(null != provided(files, 'package.json'), 'nothing generated')
    })


    test('titles and descriptions are not compared', async () => {
      fetchSdk('2.3.4', (kit) => {
        kit.entity.planet.fields.radius.h = 'Mean radius'
        kit.entity.planet.fields.radius.sh = 'In kilometres.'
        kit.info.title = 'Demo, renamed'
      })
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")
      ok(null != provided(files, 'package.json'), 'nothing generated')
    })


    // `make regen` itself, in a scratch repository: the SDK checkout is a
    // symlink on a branch past its tag, and the builder holds a stale copy.
    test('regen reads a linked SDK as it is, and replaces the copies', async (t) => {
      const missing = ['make', 'git'].filter((tool) =>
        0 !== spawnSync(tool, ['--version'], { stdio: 'ignore' }).status)
      if (0 < missing.length) {
        return t.skip('not installed here: ' + missing.join(', '))
      }

      unfetch()
      const { files } = await generate(
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'")

      const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'provider-regen-'))
      const write = (file, text) => {
        Fs.mkdirSync(Path.dirname(Path.join(dir, file)), { recursive: true })
        Fs.writeFileSync(Path.join(dir, file), text)
      }
      const git = (...args) => execFileSync('git',
        ['-c', 'user.email=test@example.com', '-c', 'user.name=test',
          '-C', Path.join(dir, 'sdk'), ...args], { encoding: 'utf8' }).trim()

      try {
        write('sdk/.sdk/def/api.yml', 'current\n')
        write('sdk/.sdk/model/guide/guide.aontu', 'current\n')
        git('init', '-q')
        git('add', '-A')
        git('commit', '-q', '-m', 'v2.3.4')
        git('tag', 'v2.3.4')
        write('sdk/later.txt', 'after the tag\n')
        git('add', '-A')
        git('commit', '-q', '-m', 'after the tag')
        git('remote', 'add', 'origin', Path.join(dir, 'sdk'))
        const branch = git('rev-parse', '--abbrev-ref', 'HEAD')

        const pin = provided(files, 'sdk-pin.json')
        write('repo/Makefile', provided(files, 'Makefile'))
        write('repo/sdk-pin.json', pin)
        write('repo/.sdk/package.json', JSON.stringify({
          name: 'builder', private: true, scripts: { generate: 'node -e 0' },
        }))
        write('repo/.sdk/def/old.yml', 'stale\n')
        write('repo/.sdk/model/guide/old.aontu', 'stale\n')
        const link = Path.join(dir, 'repo', JSON.parse(pin).dir)
        Fs.mkdirSync(Path.dirname(link), { recursive: true })
        Fs.symlinkSync(Path.join(dir, 'sdk'), link)

        const run = spawnSync('make', ['regen'], {
          cwd: Path.join(dir, 'repo'), encoding: 'utf8',
          env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false' },
        })
        strictEqual(run.status, 0, run.stdout + run.stderr)

        strictEqual(git('rev-parse', '--abbrev-ref', 'HEAD'), branch,
          'regen checked the tag out in the linked SDK')
        deepStrictEqual(Fs.readdirSync(Path.join(dir, 'repo/.sdk/def')), ['api.yml'])
        deepStrictEqual(Fs.readdirSync(Path.join(dir, 'repo/.sdk/model/guide')),
          ['guide.aontu'])
      }
      finally {
        Fs.rmSync(dir, { recursive: true, force: true })
      }
    })


    test('a version differing from the fetched SDK is refused', async () => {
      fetchSdk('2.3.3')
      const msg = await refusal(standaloneModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'"))

      ok(null != msg, 'generated against the wrong SDK version')
      ok(msg.includes('2.3.4') && msg.includes('2.3.3'),
        'the refusal does not name both versions: ' + msg)
      ok(msg.includes('make regen SDK_TAG=v2.3.4'),
        'the refusal does not say how to fetch the right one: ' + msg)
    })


    // The SDK's manifest is the truth: the SDK's generator may name packages
    // by a rule this builder's does not share.
    test('the SDK\'s package name comes from its own manifest', async () => {
      fetchSdk('2.3.4', undefined, '@acme/renamed-sdk')
      const msg = await refusal(standaloneModel(consumer.sdk,
        "main: kit: target: 'seneca-provider': sdk: version: '2.3.4'"))

      ok(null != msg, 'generated against a package the SDK is not published as')
      ok(msg.includes('@acme/renamed-sdk'),
        'the refusal does not name the SDK\'s own package: ' + msg)

      const { files } = await generate("main: kit: target: 'seneca-provider': sdk: " +
        "{ package: '@acme/renamed-sdk', version: '2.3.4' }")
      const pkg = JSON.parse(provided(files, 'package.json'))
      strictEqual(pkg.dependencies['@acme/renamed-sdk'], '^2.3.4')
    })

  })


  // AN ENTITY NAME THAT IS NOT A JAVASCRIPT IDENTIFIER.
  //
  // apidef canonizes an entity name to `[A-Za-z_0-9]`, so hyphens and dots
  // never reach the model — but a LEADING DIGIT does, and real resources
  // produce one: `3ds-sessions` canonizes to `3ds_session`, `2fa-tokens` to
  // `2fa_token`. Emitted bare, that is a syntax error everywhere the name is
  // used as an identifier rather than as a string.
  //
  // THIS TEST ASSERTS DIFFERENT THINGS AGAINST DIFFERENT SDKGENS, on purpose,
  // and probes for which one it has rather than comparing versions — the same
  // idiom as `outsideSupported` above.
  //
  // sdkgen used to leave the name alone, and could not declare the accessor
  // for it either: the `ts` target emitted `class 3dsSessionEntity`,
  // `import { 3dsSessionEntity }` and `3dsSession(entopts?)`, all syntax
  // errors. So this target escaped the constructs it owns — the entity map
  // key, the `entity.<name>.cmd.<op>` assignments, the SEED keys — and
  // deliberately left its `sdk.<Name>()` CALL unescaped, because escaping it
  // in isolation would have turned a loud parse failure into a runtime "not a
  // function" against a method the SDK never declared.
  //
  // sdkgen now guards the name in the model before generation (voxgig/sdkgen
  // #124), so `3ds_session` arrives here as `n3ds_session` and the accessor
  // as `N3dsSession`. Every construct is then a legal identifier without this
  // target escaping anything, the escapes become no-ops, and the whole file
  // parses — which is the stronger claim, and the one the old comment here
  // said to make once the fix landed.
  test('an entity whose name starts with a digit generates a file that parses',
    async () => {
      // No `output: path` in this model, so the provider generates IN-TREE.
      // Reading it out of `outside` because the KIT supports that option
      // conflated two different things and silently found nothing.
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk, DIGIT_ENTITY),
      })

      const provider = Object.entries(files)
        .find(([p]) => /src\/demo-provider\.ts$/.test(p))
      ok(provider, 'no provider source generated:\n  ' +
        Object.keys(files).join('\n  '))

      const src = String(provider[1])
      const suite = Object.entries(files)
        .find(([p]) => /test\/.*\.test\.js$/.test(p))

      // The probe: a guarding sdkgen renamed the entity before any component
      // saw it, so the guarded name is what reaches the output.
      const guarded = src.includes('n3ds_session')

      if (guarded) {
        // The whole file has to PARSE. That is the point of the upstream fix,
        // and a parse check cannot be satisfied by escaping one construct and
        // missing another.
        new Script(compileProvider(src))

        // The accessor must be the name the SDK actually declares.
        // `MainEntity_ts` declares the method as `${entity.Name}()`, and
        // `acc` is `ent.Name`, so these agree by construction — assert it
        // anyway, because a mismatch fails at runtime rather than at build.
        ok(/sdk\.N3dsSession\(\)/.test(src),
          'the SDK accessor is not the guarded PascalCase Name')
        ok(!/sdk\.3dsSession\(\)/.test(src),
          'an unguarded accessor survived')

        if (suite) {
          new Script(String(suite[1]))
        }
        return
      }

      // Pre-guard sdkgen: this target can only guarantee its own constructs.
      // The file does NOT parse as a whole, and asserting that it does would
      // be this package making a claim about another target.
      ok(src.includes(`'3ds_session': {`) || src.includes(`"3ds_session": {`),
        'the entity map key is not quoted')
      for (const op of ['list', 'load', 'save', 'remove']) {
        const bare = 'entity.3ds_session.cmd.' + op
        ok(!src.includes(bare),
          'a bare `' + bare + '` survived — that is a syntax error')
      }
      ok(/entity\[["']3ds_session["']\]\.cmd\.list\.action/.test(src),
        'the list action is not assigned through a bracketed access')

      if (suite) {
        ok(!/^\s+3ds_session\d?: /m.test(String(suite[1])),
          'a bare digit-leading key survived in the generated test SEED map')
      }
    })


  test('a provider whose name holds a hyphen generates a suite that parses',
    async () => {
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk, '', API, 'demo-api'),
      })

      const suite = Object.entries(files)
        .find(([p]) => /test\/.*\.test\.js$/.test(p))
      ok(suite, 'no provider test suite generated:\n  ' +
        Object.keys(files).join('\n  '))
      new Script(String(suite[1]))

      // The provider's name keys its configuration in the suite and in every
      // example the documents show.
      const texts = Object.entries(files)
        .filter(([p]) => /\.(js|md)$/.test(p) && !/\/node_modules\//.test(p))
        .map(([p, text]) => [p, String(text)])
      for (const [p, text] of texts) {
        ok(!/^\s+demo-api: \{/m.test(text), p + ' keys the provider by a bare demo-api')
      }
      ok(texts.some(([, text]) => text.includes("'demo-api': {")),
        'no file keys the provider by its quoted name')
    })


  // seneca-entity reads a canon written as one string only while each part is
  // a run of word characters: 'provider/demo-api/planet' reads as
  // -/provider/demo, an entity no provider answers. A live base is declared so
  // the scripts and the live suite are generated too.
  test('a provider whose name holds a hyphen addresses its entities by their canon parts',
    async () => {
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          "main: kit: test: live: base: 'http://localhost:9999'\n", API, 'demo-api'),
      })

      const texts = Object.entries(files)
        .filter(([p]) => p.startsWith('seneca-provider/') && /\.(js|md|ts)$/.test(p))
        .map(([p, text]) => [p.slice('seneca-provider/'.length), String(text)])
      for (const [p, text] of texts) {
        ok(!text.includes(".entity('provider/demo-api/"),
          p + ' passes seneca.entity() the canon as one string')
      }

      const byParts = texts
        .filter(([, text]) => text.includes(".entity('provider', 'demo-api', 'planet')"))
        .map(([p]) => p)
      for (const want of ['README.md', 'doc/explanation.md', 'doc/how-to.md',
        'doc/reference.md', 'doc/tutorial.md', 'test/demo-api-provider.test.js',
        'test/live.js', 'test/quick.js']) {
        ok(byParts.includes(want), want + ' does not address planet by its canon parts')
      }

      // The canon the provider registers, and the one its results report, stay.
      const src = String(files['seneca-provider/src/demo-api-provider.ts'])
      ok(/entityBuilder\(this, \{\s+provider: \{\s+name: 'demo-api',/.test(src),
        'the provider registers under another name')
      ok(String(files['seneca-provider/test/demo-api-provider.test.js'])
        .includes("'provider/demo-api/planet',"),
      'the suite no longer checks the canon a result reports')
    })


  // @seneca/provider makes each result from the canon as one string, so for a
  // hyphenated name a result carries another canon and a save$ on it goes to
  // another store. The generated plugin makes it from the parts instead, and
  // leaves a provider whose name is a word as it was.
  test('a provider whose name holds a hyphen makes each result from its canon parts',
    async () => {
      async function madeBy(name) {
        const { files } = await generateInto(consumer, {
          model: consumerModel(consumer.sdk, '', API, name),
        })
        const entity = loadProvider(files, name + '-provider')
        const made = []
        const self = {
          shared: { sdk: recordingSdk([]) },
          entity: (...canon) => ({ data$: (data) => (made.push(canon), data) }),
        }
        const entize = (data) => (made.push('entize'), data)
        const planet = entity.planet.cmd
        await planet.list.action.call(self, entize, { q: {}, ent: {} })
        await planet.load.action.call(self, entize, { q: { id: 'p1' }, ent: {} })
        await planet.save.action.call(self, entize, saveMsg({ id: 'p1', title: 'Mars' }))
        return made
      }

      const parts = ['provider', 'demo-api', 'planet']
      deepStrictEqual(await madeBy('demo-api'), [parts, parts, parts])
      deepStrictEqual(await madeBy('demo'), ['entize', 'entize', 'entize'])
    })


  // Maintain reads .git/config unless check_default is excluded, and throws
  // before any check runs where it is missing: in a provider generated into a
  // folder of a larger repository, which is no repository root.
  test('the generated maintain test skips the default-branch check outside a repository root',
    async () => {
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk),
      })
      const suite = String(files['seneca-provider/test/demo-provider.test.js'])

      async function excluded(root) {
        const cases = {}
        const seen = []
        const stubs = {
          'node:test': {
            describe: (...args) => args.pop()(),
            it: (name, fn) => { cases[name] = fn },
            before: () => { },
          },
          'node:assert': require('node:assert'),
          'node:fs': Fs,
          'node:path': Path,
          '@seneca/maintain': { Maintain: async (opts) => { seen.push(opts.exclude) } },
        }
        const req = (id) => stubs[id] || {}
        const proc = { env: {}, platform: 'linux', cwd: () => root }
        new Function('require', 'module', 'exports', 'process', suite)(req, {}, {}, proc)
        ok(null != cases.maintain, 'the suite has no maintain test')
        await cases.maintain()
        strictEqual(seen.length, 1)
        return seen[0]
      }

      const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'infrapack-maintain-'))
      try {
        ok((await excluded(dir)).includes('check_default'),
          'check_default runs where there is no .git/config')

        Fs.mkdirSync(Path.join(dir, '.git'))
        Fs.writeFileSync(Path.join(dir, '.git', 'config'), '[branch "main"]\n')
        ok(!(await excluded(dir)).includes('check_default'),
          'check_default is skipped at a repository root')
      }
      finally {
        Fs.rmSync(dir, { recursive: true, force: true })
      }
    })


  // THE `action$` DIRECTIVE.
  //
  // apidef folds a non-CRUD verb into an ordinary op as an extra point marked
  // `select.$action`. The `ts` SDK reaches one with `$action` in the call's
  // argument; before this, the provider had no way to name one at all, so a
  // generated GitHub plugin could not merge a pull request.
  //
  // Every test here DRIVES THE GENERATED SOURCE (see loadProvider): the
  // assertions are about what the emitted handler does when called, not about
  // what the component's source text looks like.
  describe('actions', () => {

    let entity
    let files

    before(async () => {
      files = (await generateInto(consumer, {
        model: consumerModel(consumer.sdk, ACTION_ENTITY + ACTION_ONLY_ENTITY),
      })).files
      entity = loadProvider(files, 'demo-provider')
    })


    // The case from github-sdk: `merge` is a point of `update`, and save$
    // must hand the SDK `$action` so it selects that point.
    test('save$ with action$ passes $action to the SDK', async () => {
      const calls = []
      await drive(entity, 'pull', 'save',
        saveMsg({ id: 'p1', commit_title: 'Merge #42' },
          { action$: 'merge' }), calls)

      deepStrictEqual(calls, [['Pull', 'update',
        { id: 'p1', commit_title: 'Merge #42', $action: 'merge' }]])
    })


    // THE SILENT-DROP TEST, and the most important one here.
    //
    // A save with no `action$` must still take the canonical route. Passing
    // action$ and getting an ordinary save is the worst outcome — it succeeds
    // and does something else — but so is the reverse: an action branch that
    // ran unconditionally would make every plain update an action call.
    // Neither is visible without asserting the exact argument.
    test('save$ WITHOUT action$ binds the canonical point, untouched', async () => {
      const calls = []
      await drive(entity, 'pull', 'save',
        saveMsg({ id: 'p1', title: 'New title' }), calls)

      deepStrictEqual(calls, [['Pull', 'update', { id: 'p1', title: 'New title' }]])

      // No `$action` key at all, not merely an undefined one: the SDK
      // dispatches on its presence.
      ok(!('$action' in calls[0][2]), '$action reached a call that named none')
    })


    // ROUTING BY OP, not by cmd. `upload_image` belongs to `create`, and the
    // entity carries an id — Seneca's own rule would make that an update, and
    // sending the action there asks the SDK for an action `update` does not
    // have.
    test('an action on create routes to create, not update', async () => {
      const calls = []
      await drive(entity, 'pull', 'save',
        saveMsg({ id: 'p1', image: 'x' }, { action$: 'upload_image' }), calls)

      strictEqual(calls[0][1], 'create')
    })


    // An unknown name is REFUSED, and refused before anything is called: the
    // alternative is an ordinary save that reports success.
    test('an unknown action$ throws and makes no SDK call', async () => {
      const calls = []
      let err = null

      try {
        await drive(entity, 'pull', 'save',
          saveMsg({ id: 'p1' }, { action$: 'rebase' }), calls)
      }
      catch (e) { err = e }

      ok(null != err, 'an unknown action$ was accepted')
      ok(/action\$ "rebase" is not an action/.test(err.message), err.message)
      ok(/pull save/.test(err.message),
        'the error names neither the entity nor the cmd: ' + err.message)
      ok(/merge/.test(err.message),
        'the error does not name the valid actions: ' + err.message)
      deepStrictEqual(calls, [], 'the SDK was called anyway')
    })


    // The same refusal on an entity that has NO actions, which is the case
    // most likely to be typed at by mistake.
    test('action$ on a cmd with no actions names the empty set', async () => {
      const calls = []
      let err = null

      try {
        await drive(entity, 'planet', 'save',
          saveMsg({ id: 'p1' }, { action$: 'merge' }), calls)
      }
      catch (e) { err = e }

      ok(null != err, 'action$ was ignored on an entity with no actions')
      ok(/planet save/.test(err.message), err.message)
      ok(/\(none\)/.test(err.message), err.message)
      deepStrictEqual(calls, [])
    })


    // THE READ SIDE. Actions are not confined to write ops, and on a read cmd
    // `action$` arrives as a key of the QUERY — which cleanq strips, so it has
    // to be read before that happens.
    test('list$ carries action$ from the query, and strips it as a match field',
      async () => {
        const calls = []
        await drive(entity, 'pull', 'list',
          { q: { action$: 'nosuch' }, ent: {} }, calls)
          .then(() => { throw new Error('an unknown action$ was accepted') },
            (e) => ok(/action\$ "nosuch" is not an action/.test(e.message),
              e.message))

        // And with no action$, the query reaches the SDK with no directive in
        // it — the behaviour cleanq already had, unchanged.
        calls.length = 0
        await drive(entity, 'pull', 'list',
          { q: { title: 'x', sort$: 'title' }, ent: {} }, calls)

        deepStrictEqual(calls, [['Pull', 'list', { title: 'x' }]])
      })


    // AN ENTITY WHOSE OP HAS ONLY ACTION POINTS must still generate. Its
    // `update` is a single `award` route and nothing else, so an entity
    // assembly that treated an action-only op as no op at all would drop the
    // cmd — and with it the only way to reach the endpoint.
    test('an entity whose op has only action points still generates', async () => {
      ok(null != entity.badge, 'the action-only entity vanished')
      ok(null != entity.badge.cmd.save, 'its save$ vanished')

      const calls = []
      await drive(entity, 'badge', 'save',
        saveMsg({ id: 'b1', reason: 'why' }, { action$: 'award' }), calls)

      deepStrictEqual(calls, [['Badge', 'update',
        { id: 'b1', reason: 'why', $action: 'award' }]])
    })


    // `award` is badge's only update route and `retire` its only remove, so a
    // plain save$ or remove$ would send one of them unasked.
    test('a plain call only an action could serve is refused, not sent', async () => {
      const calls = []
      await rejects(() => drive(entity, 'badge', 'save', saveMsg({ id: 'b1', reason: 'why' }), calls),
        /badge save: this API has no update route for badge, only the action award\./)
      await rejects(() => drive(entity, 'badge', 'remove', { q: { id: 'b1' }, ent: {} }, calls),
        /badge remove: this API has no remove route for badge, only the action retire\./)
      deepStrictEqual(calls, [])

      await drive(entity, 'badge', 'remove', { q: { id: 'b1', action$: 'retire' }, ent: {} }, calls)
      deepStrictEqual(calls, [['Badge', 'remove', { id: 'b1', $action: 'retire' }]])
    })


    test('the docs and suite offer no plain call only an action could serve', () => {
      for (const cmd of ['save', 'remove']) {
        ok(String(files['seneca-provider/README.md']).includes('cmd:' + cmd +
          ',zone:provider,base:demo,name:badge` | Run an action named with `action$`. |'),
        'the pattern table offers a plain ' + cmd + '$ on badge')
      }
      ok(String(files['seneca-provider/doc/reference.md']).includes(
        'Throws unless `action$` names an action, as the only update route is the `award` action.'),
      'the reference does not say a plain badge save$ throws')

      const suite = String(files[Object.keys(files)
        .find((p) => /test\/demo-provider\.test\.js$/.test(p))])
      new Script(suite)
      ok(suite.includes("it('badge-update-only-action'") &&
        suite.includes("it('badge-remove-only-action'"), 'no refusal test for badge')
    })


    // THE THREE SPELLINGS seneca-entity actually delivers, and the one it
    // does not. `make$({ action$ })` reaches nothing — make$ copies only keys
    // without a `$`, plus the four directives it knows by name — so the
    // provider reads the message and the entity as well as the query.
    test('action$ is read from the query, the message and the entity', async () => {
      for (const msg of [
        saveMsg({ id: 'p1' }, { action$: 'merge' }),                    // directive$
        saveMsg({ id: 'p1' }, { ent: { data$: () => ({ id: 'p1' }), action$: 'merge' } }),
        saveMsg({ id: 'p1' }, { q: { action$: 'merge' } }),
      ]) {
        const calls = []
        await drive(entity, 'pull', 'save', msg, calls)
        strictEqual(calls[0][2].$action, 'merge')
      }
    })
  })


  // REVIEW FINDINGS on the first cut of this mechanism. Each is a way the
  // action route can still be lost or mis-served after `action$` arrives.
  describe('actions: review findings', () => {

    let entity
    let files

    before(async () => {
      const out = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          PARENT_ACTION_ENTITY + NO_LOAD_ENTITY),
      })
      files = out.files
      entity = loadProvider(files, 'demo-provider')
    })


    // GUARD ORDERING. The parent guards are computed from the CANONICAL
    // points — opParams drops action points — so running them ahead of the
    // action branch demands a key the action's own route has no segment for.
    // `status` hangs off `/meeting/{id}`, which needs no user_id, but the
    // canonical `/user/{user_id}/meeting/{id}` does.
    test('an action shallower than its canonical route is not blocked by the canonical guard',
      async () => {
        const calls = []
        await drive(entity, 'meeting', 'save',
          saveMsg({ id: 'm1', state: 'ended' }, { action$: 'status' }), calls)

        deepStrictEqual(calls, [['Meeting', 'update',
          { id: 'm1', state: 'ended', $action: 'status' }]])
      })


    // The same ordering on a read cmd.
    test('a read action is not blocked by the canonical guard either', async () => {
      const calls = []
      await drive(entity, 'meeting', 'remove',
        { q: { id: 'm1', action$: 'archive' }, ent: {} }, calls)

      strictEqual(calls.length, 1, 'the action call never happened')
      strictEqual(calls[0][1], 'remove')
    })


    // ...and the guard still fires on a call that named no action, which is
    // the behaviour it exists for.
    test('a call naming no action still gets its parent guard', async () => {
      const calls = []
      let err = null

      try {
        await drive(entity, 'meeting', 'save', saveMsg({ id: 'm1' }), calls)
      }
      catch (e) { err = e }

      ok(null != err, 'the parent guard stopped firing')
      ok(/user_id is required/.test(err.message), err.message)
      deepStrictEqual(calls, [])
    })


    // A REMOVE ACTION'S RESPONSE. `/meeting/{id}/archive` answers with the
    // archive record; the canonical DELETE answers with nothing, and applying
    // the canonical behaviour to the action throws its response away.
    test('a remove action returns its own response', async () => {
      const calls = []
      const res = await drive(entity, 'meeting', 'remove',
        { q: { id: 'm1', action$: 'archive' }, ent: {} }, calls)

      ok(null != res, 'the action response was discarded')
      deepStrictEqual(res, { id: 'r0' })
    })


    // ...while a plain remove still answers null, unchanged.
    test('a plain remove still answers null', async () => {
      const calls = []
      const res = await drive(entity, 'meeting', 'remove',
        { q: { id: 'm1', user_id: 'u1' }, ent: {} }, calls)

      strictEqual(res, null)
      strictEqual(calls[0][1], 'remove')
    })


    // INHERITED NAMES. The action map is an ordinary object, so `map[name]`
    // resolves `toString`, `constructor` and `__proto__` from Object's
    // prototype — non-null, so the refusal never fires and the inherited
    // function is handed to the SDK as an op name. This is the silent-drop
    // failure mode wearing a different hat: the caller named something the
    // entity does not have and did not get told.
    test('an inherited property name is refused, not treated as an action',
      async () => {
        for (const name of ['toString', 'constructor', '__proto__',
          'hasOwnProperty', 'valueOf']) {
          const calls = []
          let err = null

          try {
            await drive(entity, 'meeting', 'save',
              saveMsg({ id: 'm1' }, { action$: name }), calls)
          }
          catch (e) { err = e }

          ok(null != err, name + ' was accepted as an action')
          ok(/is not an action of this operation/.test(err.message),
            name + ': ' + err.message)
          deepStrictEqual(calls, [], name + ' reached the SDK')
        }
      })


    // The same on a cmd that has no actions at all, where the map is empty
    // and every name in it is therefore inherited.
    test('an inherited name is refused on a cmd with no actions', async () => {
      const calls = []
      let err = null

      try {
        await drive(entity, 'meeting', 'list',
          { q: { user_id: 'u1', action$: 'constructor' }, ent: {} }, calls)
      }
      catch (e) { err = e }

      ok(null != err, 'constructor was accepted on an actionless cmd')
      ok(/\(none\)/.test(err.message), err.message)
      deepStrictEqual(calls, [])
    })


    // THE PLAIN-SAVE TEST IS GENERATED, NOT UNIVERSAL. `alert` has a save
    // action, a mutable field, and no `load` cmd — nothing can fetch a record
    // to mutate, and its only update point is the action, so there is no
    // plain id-bearing save to make. Emitting the test anyway ships a red
    // suite to a package whose action works.
    test('no plain-save test is generated for an entity that cannot perform one',
      () => {
        const path = Object.keys(files)
          .find((p) => /test\/demo-provider\.test\.js$/.test(p))
        ok(null != path, 'no generated suite:\n  ' +
          Object.keys(files).join('\n  '))

        const suite = String(files[path])

        ok(!suite.includes("it('alert-save-without-action'"),
          'a plain-save test was generated for an entity with no load cmd ' +
          'and no canonical update')

        // It has no load cmd at all, so nothing generated may call load$ on it.
        ok(!/entity\('provider\/demo\/alert'\)[\s\S]{0,200}?\.load\$/.test(suite),
          'the generated suite calls load$ on an entity with no load cmd')

        // Its action coverage is still generated — the gate must not take the
        // action tests with it.
        ok(suite.includes("it('alert-action-unknown-save'"),
          'the action tests went with it')
        ok(suite.includes("it('alert-action-ack'"),
          'the positive action test went with it')

        // And the entity that CAN perform one still gets it.
        ok(suite.includes("it('meeting-save-without-action'"),
          'the plain-save test was dropped for an entity that can perform one')
      })
  })


  // THE RECORD KEY, when the API does not call it `id`. Seneca's entity id
  // has to be what the API addresses the record by, whatever the response
  // happens to carry under `id`, and a write has to address that record.
  describe('record keys', () => {

    let entity
    let files
    let sdk

    before(async () => {
      const out = await generateInto(consumer, {
        model: consumerModel(consumer.sdk,
          ACCOUNT_ENTITY + REPO_ENTITY + LEDGER_ENTITY + SETTING_ENTITY +
          PROJECT_ENTITY + PARENT_ACTION_ENTITY + EMBLEM_ENTITY +
          MIRROR_ENTITY),
      })
      files = out.files
      sdk = compileSdk(files)
      entity = loadProvider(files, 'demo-provider', sdk.module)
    })

    after(() => {
      if (null != sdk) Fs.rmSync(sdk.dir, { recursive: true, force: true })
    })


    // The provider rethrows SDK errors and Seneca serialises them into its
    // log, so what the thrown error prints is what the log carries. A client
    // takes a credential only where a scheme reads it, so this API has one.
    test('an SDK error thrown through the provider carries no credential', async () => {
      const CANARY = 'CANARY-APIKEY-k9x2m7q4p1'
      const keyed = (await generateInto(consumer, {
        model: consumerModel(consumer.sdk, ACCOUNT_ENTITY, API.replace('auth: false',
          "auth: true, security: { type: 'http', in: 'header', name: 'Authorization', prefix: 'Bearer' }")),
      })).files
      const keyedSdk = compileSdk(keyed)
      let err = null
      try {
        const client = new keyedSdk.module.DemoSDK({
          token: CANARY,
          utility: {
            fetcher: async () => ({
              status: 500, statusText: 'ERR',
              headers: { get() { return undefined }, forEach() { } },
              json: async () => ({ error: 'boom' }),
            }),
          },
        })
        const account = loadProvider(keyed, 'demo-provider', keyedSdk.module).account
        await account.cmd.load.action.call({ shared: { sdk: client } }, (d) => d,
          { q: { id: 'voxgig' }, ent: {} })
      }
      catch (e) {
        err = e
      }
      finally {
        Fs.rmSync(keyedSdk.dir, { recursive: true, force: true })
      }
      ok(null != err, 'the 500 should have thrown through the provider')

      const forms = [CANARY, Buffer.from(CANARY).toString('base64'), encodeURIComponent(CANARY)]
      const surfaces = [String(err), err.message, err.stack, JSON.stringify(err),
        require('node:util').inspect(err, { depth: 8 })]
      for (const text of surfaces) {
        for (const f of forms) {
          ok(!String(text).includes(f), 'the credential leaked into the thrown error: ' +
            String(text).slice(0, 300))
        }
      }
      ok(null != err.spec && null != err.spec.headers, 'the error carries its cleaned spec')
      strictEqual(err.status, 500)
    })


    // github's user answers `GET /users/{username}` with `login` and a
    // numeric `id`, and no `username` at all. The key the request used is
    // the only source of the entity's id.
    test('a load carries the request key across, over an unrelated id', async () => {
      const calls = []
      const got = await drive(entity, 'account', 'load',
        { q: { id: 'voxgig' }, ent: {} }, calls,
        () => ({ id: 123456789, login: 'voxgig' }))

      deepStrictEqual(calls, [['Account', 'load', { username: 'voxgig' }]])
      strictEqual(got.id, 'voxgig')
      strictEqual(got.demo_id, 123456789)
    })


    // The write body carries the key under the API's own name. Seneca's `id`
    // is not a field of this API's account, and the parked API id is not
    // writable; neither may travel.
    test('a save addresses the record by the API key and sends neither id', async () => {
      const calls = []
      await drive(entity, 'account', 'save',
        saveMsg({ id: 'voxgig', bio: 'hello', demo_id: 123456789 }), calls)

      strictEqual(calls.length, 1)
      strictEqual(calls[0][1], 'update')
      deepStrictEqual(calls[0][2], { username: 'voxgig', bio: 'hello' })
    })


    // The whole cycle against the SDK's own mock, on a record whose API id
    // and key differ, as they do for every github user.
    test('load-modify-save on an account keyed by username changes that record',
      async () => {
        const client = sdk.module.DemoSDK.test({ entity: { account: {} } })
        await client.Account().create({
          id: 123456789, username: 'voxgig', owner: { login: 'voxgig' }, bio: 'first',
        })

        const self = { shared: { sdk: client } }
        const entize = (d) => d
        const load = () => entity.account.cmd.load.action
          .call(self, entize, { q: { id: 'voxgig' }, ent: {} })

        const loaded = await load()
        strictEqual(loaded.id, 'voxgig')
        strictEqual(loaded.demo_id, 123456789)

        loaded.bio = 'second'
        const saved = await entity.account.cmd.save.action
          .call(self, entize, { q: {}, ent: { data$: () => ({ ...loaded }) } })

        strictEqual(saved.id, 'voxgig')
        strictEqual(saved.bio, 'second')
        deepStrictEqual(saved.owner, { login: 'voxgig' })

        const again = await load()
        strictEqual(again.bio, 'second')
        strictEqual(again.demo_id, 123456789)

        const all = await entity.account.cmd.list.action
          .call(self, entize, { q: {}, ent: {} })
        strictEqual(all.length, 1, 'the save created a second record')
      })


    // A composite key: the parts go in the match, the body stays as loaded,
    // and the save is an UPDATE of the record that was loaded.
    test('load-modify-save on a composite repo updates in place', async () => {
      const client = sdk.module.DemoSDK.test({ entity: { repo: {} } })
      await client.Repo().create({
        id: 'r-api-id', name: 'sdkgen', owner: { login: 'voxgig' }, description: 'first',
      })

      const self = { shared: { sdk: client } }
      const entize = (d) => d
      const load = () => entity.repo.cmd.load.action
        .call(self, entize, { q: { id: 'voxgig/sdkgen' }, ent: {} })

      const loaded = await load()
      strictEqual(loaded.id, 'voxgig/sdkgen')

      loaded.description = 'second'
      const saved = await entity.repo.cmd.save.action
        .call(self, entize, { q: {}, ent: { data$: () => ({ ...loaded }) } })

      strictEqual(saved.id, 'voxgig/sdkgen')
      strictEqual(saved.description, 'second')
      deepStrictEqual(saved.owner, { login: 'voxgig' })

      strictEqual((await load()).description, 'second')

      const all = await entity.repo.cmd.list.action
        .call(self, entize, { q: {}, ent: {} })
      strictEqual(all.length, 1, 'the save created a second record')
    })


    // A response can carry an OBJECT under a path parameter's name. Sent as
    // a URL segment that is `[object Object]`, which may resolve to a real
    // resource; refused instead.
    test('an object where a path parameter belongs is refused', async () => {
      const calls = []
      let err = null

      try {
        await drive(entity, 'meeting', 'save',
          saveMsg({ id: 'm1', user_id: { login: 'u1' }, topic: 't' }), calls)
      }
      catch (e) { err = e }

      ok(null != err, 'an object was accepted as a path parameter')
      ok(/user_id must be a single value/.test(err.message), err.message)
      deepStrictEqual(calls, [])
    })


    // Each save branch guards the keys of ITS route. A project is created
    // inside an org and updated by its own id, so an update without `org`
    // is fine and a create without it is not.
    test('a save guards the parent keys of the branch it takes', async () => {
      const calls = []
      await drive(entity, 'project', 'save',
        saveMsg({ id: 'p1', title: 'renamed' }), calls)
      deepStrictEqual(calls, [['Project', 'update', { id: 'p1', title: 'renamed' }]])

      let err = null
      try {
        await drive(entity, 'project', 'save', saveMsg({ title: 'new' }), [])
      }
      catch (e) { err = e }
      ok(null != err, 'a create without its parent key went out')
      ok(/org is required/.test(err.message), err.message)
    })


    // The generated suite has to PARSE with a hyphenated parameter, wherever
    // the name lands: an object key, a regex, a local variable.
    test('a parameter name that is not an identifier still yields a suite that parses',
      () => {
        const suite = String(files[Object.keys(files)
          .find((p) => /test\/demo-provider\.test\.js$/.test(p))])

        new Script(suite)
        ok(suite.includes("'account-id': 'account-id0'"),
          'the hyphenated parent key is not quoted in a query')
        ok(!/[^'"]account-id: /.test(suite),
          'a bare hyphenated key survived')
      })


    // The key block runs ahead of the action branch, so an action test on a
    // composite entity has to address it by its whole id or be refused for
    // the id's shape before the action name is even looked at.
    test('the action tests address a composite entity by its whole id', () => {
      const suite = String(files[Object.keys(files)
        .find((p) => /test\/demo-provider\.test\.js$/.test(p))])

      const start = suite.indexOf("it('repo-action-unknown-save'")
      ok(0 <= start, 'no unknown-action test for the composite entity')
      const body = suite.slice(start, suite.indexOf("\n  it('", start + 1))
      ok(body.includes("id: 'owner0/repo0'"),
        'the composite entity is addressed by a bare name:\n' + body)
    })


    // No round-trip without a create route, and no update leg without an
    // update route: either would be a suite that fails on a working provider.
    test('the round-trip is generated only for the ops the entity has', () => {
      const suite = String(files[Object.keys(files)
        .find((p) => /test\/demo-provider\.test\.js$/.test(p))])

      ok(!suite.includes("it('setting-crud'"),
        'a round-trip was generated for an entity with no create route')
      ok(suite.includes('NO setting create/update/remove round-trip'),
        'the missing round-trip is not explained in the file')

      const start = suite.indexOf("it('ledger-crud'")
      ok(0 <= start, 'no round-trip for an entity with create and remove')
      const body = suite.slice(start, suite.indexOf("\n  it('", start + 1))
      strictEqual((body.match(/\.save\$\(\)/g) || []).length, 1,
        'the round-trip saves a loaded record on an entity with no update')
    })


    // Seneca's key is `id`, on every entity. The docs address a record the
    // way the provider does, and never print a null id field.
    test('the docs address a username-keyed record by id', () => {
      const doc = (name) => String(files[Object.keys(files)
        .find((p) => p.endsWith('/doc/' + name))])

      for (const name of ['how-to.md', 'reference.md', 'tutorial.md']) {
        const text = doc(name)
        ok(!text.includes('undefined'), name + ' prints undefined')
        ok(!/load\$\(\{[^}]*username:/.test(text),
          name + ' queries a Seneca entity by the API key')
        ok(!/remove\$\(\{[^}]*username:/.test(text),
          name + ' removes a Seneca entity by the API key')
      }

      ok(doc('how-to.md').includes("load$('account0')"),
        'the how-to does not read one account by id')
      ok(doc('reference.md').includes('`username` | string | API key'),
        'the reference does not name the API key')
      ok(!doc('reference.md').includes('do not address it'),
        'the reference still says the short form does not work')
    })


    // A CLIENT-SUPPLIED KEY TRAVELS ON THE CREATE.
    //
    // Keeping the key out of the body is right for an API-assigned `id`: the
    // API chooses it and a supplied one is ignored. It is wrong for a key the
    // create request declares required — `account` is keyed by a `username`
    // nobody else can invent — and taking it out left an empty create in every
    // generated example and in the round-trip test, so the suite asserted an
    // id the mock could only have made up and a real server would have been
    // sent `POST /account {}`.
    test('a create carries the key the API requires', () => {
      const suite = String(files[Object.keys(files)
        .find((p) => /test\/demo-provider\.test\.js$/.test(p))])

      const start = suite.indexOf("it('account-crud'")
      ok(0 <= start, 'no round-trip for the username-keyed entity')
      const body = suite.slice(start, suite.indexOf("\n  it('", start + 1))

      ok(/make\$\(\{ username: '[^']+' \}\)/.test(body),
        'the generated create sends no username:\n' + body)

      const howto = String(files[Object.keys(files)
        .find((p) => p.endsWith('/doc/how-to.md'))])
      const created = howto.slice(howto.indexOf('## Create a record'))
      ok(/make\$\(\{ username: '[^']+' \}\)/.test(
        created.slice(0, created.indexOf('##', 3))),
        'the how-to teaches a create with an empty body:\n' +
        created.slice(0, 400))
    })


    // AN ACTION ON A READ CMD ADDRESSES THE RECORD TOO.
    //
    // The write path splits a composite id into the path parameters the API
    // names. The read path did not: it moved the whole joined id under the
    // terminal parameter's name, so `/mirror/{owner}/{mirror}/latest` was asked
    // for a mirror called `owner0/mirror0` with no owner at all.
    test('a read action splits a composite id into the API\'s own keys',
      async () => {
        const calls = []
        await drive(entity, 'mirror', 'load',
          { q: { id: 'owner0/mirror0', action$: 'latest' }, ent: {} }, calls)

        strictEqual(calls.length, 1, 'the action never reached the SDK')
        deepStrictEqual(calls[0][2],
          { owner: 'owner0', slug: 'mirror0', $action: 'latest' })
      })


    // ...and the same translation on a SINGLE renamed key, which is the shape
    // the old code got right: `username`, not `id`, and not both.
    test('a read action carries a renamed key under the API\'s name', async () => {
      const calls = []
      await drive(entity, 'meeting', 'remove',
        { q: { id: 'm1', action$: 'archive' }, ent: {} }, calls)

      strictEqual(calls[0][1], 'remove')
      deepStrictEqual(calls[0][2], { id: 'm1', $action: 'archive' })
    })


    // An id that is not all of the parts cannot build the action's URL either,
    // so it is refused rather than sent — as the canonical read is.
    test('a read action refuses an incomplete composite id', async () => {
      const calls = []
      let err = null

      try {
        await drive(entity, 'mirror', 'load',
          { q: { id: 'incomplete', action$: 'latest' }, ent: {} }, calls)
      }
      catch (e) { err = e }

      ok(null != err, 'an incomplete id was sent to the action route')
      ok(/id must be 'owner\/slug'/.test(err.message), err.message)
      deepStrictEqual(calls, [], 'the SDK was called anyway')
    })


    // THE PARKED ID'S NAME CAN BE TAKEN.
    //
    // An unrelated API `id` is parked under `<provider>_id` so it is not lost,
    // and dropped from a write because the API's schema has no such field. In
    // a provider called `demo` that name is `demo_id` — which is exactly what
    // this API calls `emblem`'s required parent key, so the delete ran ahead of
    // the guard and every save was refused for a key the caller had supplied.
    test('a save keeps a parent key that is named like the parked id', async () => {
      const calls = []
      await drive(entity, 'emblem', 'save',
        saveMsg({ id: 'slug0', demo_id: 'demo0', label: 'first' }), calls)

      strictEqual(calls.length, 1, 'the save never reached the SDK')
      strictEqual(calls[0][1], 'update')
      deepStrictEqual(calls[0][2],
        { demo_id: 'demo0', slug: 'slug0', label: 'first' })
    })


    // The other half: parking must not INVENT one either. A response that does
    // not repeat the parent key would otherwise come back carrying the API's
    // own id under it — a parent id pointing at nothing.
    test('a read does not park an unrelated id over a real key', async () => {
      const calls = []
      const got = await drive(entity, 'emblem', 'load',
        { q: { demo_id: 'demo0', id: 'slug0' }, ent: {} }, calls,
        () => ({ id: 987654321, slug: 'slug0', label: 'first' }))

      strictEqual(got.id, 'slug0')
      strictEqual(got.demo_id, undefined,
        'the API id was parked over the parent key: ' + got.demo_id)
    })


    // ...AND AN API-ASSIGNED `id` STILL DOES NOT. The fix above must not turn
    // into "send whatever the key is called": `planet` is keyed by an `id` the
    // API assigns, and a create that supplies one is at best ignored.
    test('a create omits an id the API assigns', () => {
      const suite = String(files[Object.keys(files)
        .find((p) => /test\/demo-provider\.test\.js$/.test(p))])

      const start = suite.indexOf("it('planet-crud'")
      ok(0 <= start, 'no round-trip for the id-keyed entity')
      const body = suite.slice(start, suite.indexOf("\n  it('", start + 1))

      const make = /make\$\(\{([^}]*)\}\)/.exec(body)
      ok(null != make, 'no create in the round-trip:\n' + body)
      ok(!/\bid:/.test(make[1]),
        'the create of an id-keyed entity sends an id: ' + make[0])
      ok(make[1].includes('title:'),
        'the create stopped sending the entity\'s own fields: ' + make[0])
    })


    test('the generated provider declares the host framework for its own suite', () => {
      const pkg = JSON.parse(files[Object.keys(files)
        .find((p) => /seneca-provider\/package\.json$/.test(p))])

      for (const dep of ['seneca', 'seneca-entity', 'seneca-promisify',
        '@seneca/provider', '@seneca/env']) {
        ok(null != pkg.devDependencies[dep], dep + ' is not a dev dependency')
        ok(null != pkg.peerDependencies[dep], dep + ' is not a peer dependency')
      }

      for (const wf of Object.keys(files).filter((p) => /\.github\/workflows\//.test(p))) {
        ok(!files[wf].includes('--no-save'),
          wf + ' still installs the host framework by hand')
      }
    })


    // An API that declares no authentication gets docs that say so, not a
    // bearer header the SDK would strip.
    test('the docs of an unauthenticated API claim no bearer header', () => {
      for (const p of Object.keys(files).filter((f) => /seneca-provider\/doc\//.test(f))) {
        ok(!/bearer/i.test(files[p]), p + ' claims a bearer header')
      }
      const howto = String(files[Object.keys(files).find((p) => p.endsWith('/doc/how-to.md'))])
      ok(howto.includes('declares no authentication'),
        'the how-to does not say the API declares no authentication')
    })
  })


  // Docs and tests driven by the model's authentication scheme and parent
  // keys, each on its own small generation.
  describe('model-driven docs', () => {

    test('basic auth docs name the secret and the scheme', async () => {
      const api = API.replace("auth: false",
        "auth: true, security: { type: 'http', in: 'header', name: 'Authorization', prefix: 'Basic' }")
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk, '', api),
      })

      const ref = String(files[Object.keys(files).find((p) => p.endsWith('/doc/reference.md'))])
      const howto = String(files[Object.keys(files).find((p) => p.endsWith('/doc/how-to.md'))])

      ok(ref.includes('authorization: Basic'), 'the reference does not name the scheme')
      ok(ref.includes('`secret`'), 'the reference does not name the second key')
      ok(ref.replace(/\s+/g, ' ').includes('the `apikey` key as its `username` option and the ' +
        '`secret` key as its `password` option'), 'the reference does not name the options')
      ok(howto.includes("secret: { value: '$DEMO_SECRET' }"),
        'the how-to does not configure the secret')
      ok(!/bearer/i.test(ref + howto), 'a bearer header is claimed for basic auth')
    })


    test('a bearer API is documented with its own header', async () => {
      const api = API.replace("auth: false",
        "auth: true, security: { type: 'http', in: 'header', name: 'Authorization', prefix: 'Bearer' }")
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk, '', api),
      })

      const ref = String(files[Object.keys(files).find((p) => p.endsWith('/doc/reference.md'))])
      ok(ref.includes('`authorization: Bearer <apikey>`'), 'the bearer header is not named')
      ok(ref.includes('the `apikey` key as its `token` option'), 'the token option is not named')
      ok(!ref.includes('`secret`'), 'a secret is claimed for a bearer scheme')
    })


    test('a signing scheme is documented with the key it signs with', async () => {
      const api = API.replace("auth: false", "auth: true, security: { scheme: 'sig', type: 'hmac', " +
        "hmac: { header: 'X-Signature', value: 'HMAC {id}:{signature}', sign: '{method} {path}' } }")
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk, '', api),
      })

      const ref = String(files[Object.keys(files).find((p) => p.endsWith('/doc/reference.md'))])
      const howto = String(files[Object.keys(files).find((p) => p.endsWith('/doc/how-to.md'))])
      const flat = (text) => text.replace(/\s+/g, ' ')

      for (const [name, text] of [['reference', ref], ['how-to', howto]]) {
        ok(flat(text).includes('the `apikey` key as its `key.id` option and the `secret` key as ' +
          'its `key.secret` option, which the SDK signs each request with, sending a signature ' +
          'in the `x-signature` header.'), 'the ' + name + ' does not name the signing key')
      }
      ok(howto.includes("secret: { value: '$DEMO_SECRET' }"),
        'the how-to does not configure the secret')
      ok(!/bearer|authorization:/i.test(ref + howto), 'a header is claimed for a signing scheme')
    })


    // A parent key naming no entity seeds as `user0`, in the seed AND in the
    // query that reads it back. A tutorial whose query does not match its
    // own seed teaches a lookup that answers null.
    test('the tutorial and how-to query a parent key the way they seed it', async () => {
      const { files } = await generateInto(consumer, {
        model: consumerModel(consumer.sdk, PARENT_ACTION_ENTITY),
      })

      for (const name of ['tutorial.md', 'how-to.md']) {
        const text = String(files[Object.keys(files).find((p) => p.endsWith('/doc/' + name))])
        ok(text.includes("user_id: 'user0'"), name + ' does not query user0')
        ok(!text.includes("user_id: '0'"), name + ' queries a parent seeded as 0')
        ok(!/"user_id":"0"/.test(text), name + ' seeds a parent as 0')
      }
    })


    // The live missing-record read of a NESTED subject cannot be a bare id:
    // the parent guard refuses it before any request. With no way to obtain
    // a parent id live, the test is not emitted rather than emitted red.
    test('a live missing-record read is not emitted for a nested subject it cannot address',
      async () => {
        const nested = await generateInto(consumer, {
          model: consumerModel(consumer.sdk,
            "main: kit: test: live: base: 'http://localhost:9999'\n" +
            'main: kit: entity: planet: active: false\n' +
            PARENT_ACTION_ENTITY),
        })
        const suite = String(nested.files[Object.keys(nested.files)
          .find((p) => /test\/demo-provider\.test\.js$/.test(p))])

        ok(suite.includes("describe('live'"), 'no live suite was generated')
        ok(!suite.includes("load$('nosuchmeeting')"),
          'a nested subject is read live without its parent key')
        ok(!suite.includes('meeting-load-missing', suite.indexOf("describe('live'")),
          'a live missing-record read was emitted with no parent id to give it')

        const flat = await generateInto(consumer, {
          model: consumerModel(consumer.sdk,
            "main: kit: test: live: base: 'http://localhost:9999'\n"),
        })
        const fsuite = String(flat.files[Object.keys(flat.files)
          .find((p) => /test\/demo-provider\.test\.js$/.test(p))])
        ok(fsuite.includes("load$('nosuchplanet')"),
          'a flat subject lost its live missing-record read')
      })
  })


  // `cmdActions` — which SDK op serves each action of one cmd.
  // What the first provider generated this way got wrong about its own API.
  describe('a singleton and a create-only entity', () => {

    const SERVER = "main: kit: info: servers: [ { url: 'https://api.demo.example' } ]"
    const ONLY_THESE = 'main: kit: entity: planet: active: false\n' +
      SINGLETON_ENTITY + CREATE_ONLY_ENTITY

    const provided = (files, name) => String(files['seneca-provider/' + name])

    let files

    before(async () => {
      files = (await generateInto(consumer, {
        model: consumerModel(consumer.sdk, SERVER + '\n' + ONLY_THESE),
      })).files
    })


    test('a load whose route names no record answers null for an id it does not carry',
      async () => {
        const entity = loadProvider(files, 'demo-provider')
        const record = () => ({ alertAt: null, amount: 5 })

        strictEqual(await drive(entity, 'balance', 'load', { q: { id: 'nosuch' } }, [], record),
          null)
        deepStrictEqual(await drive(entity, 'balance', 'load', { q: {} }, [], record),
          { alertAt: null, amount: 5 })
        deepStrictEqual(await drive(entity, 'balance', 'load', { q: { id: 'b0' } }, [],
          () => ({ id: 'b0', amount: 5 })), { id: 'b0', amount: 5 })
      })


    test('the singleton is documented, and quick-loaded, without an id', () => {
      ok(provided(files, 'doc/reference.md').includes('nothing: the route names no record'),
        'the reference still requires an id')
      const quick = provided(files, 'README.md').split('## Quick Example')[1].split('## Install')[0]
      ok(quick.includes("balance').load$()"), 'the quick example loads by id:\n' + quick)
    })


    test('a number-or-null field is documented and seeded as a number', () => {
      ok(provided(files, 'doc/reference.md').includes('| `alertAt` | number or null |'),
        'alertAt is not documented as number or null')
      ok(/"alertAt":\d/.test(provided(files, 'test/seed.js')), 'alertAt is not seeded as a number')
    })


    test('a create-only entity is never shown an update', () => {
      const howto = provided(files, 'doc/how-to.md')
      ok(!howto.includes('## Update a record'), 'the how-to updates a create-only entity')
      ok(howto.includes('always creates one'), 'the how-to does not say save$ always creates')
      ok(howto.includes('console.log(voucher)\n'),
        'the how-to reads an id the model does not declare')
      ok(provided(files, 'README.md').includes('name:voucher` | Create a record. |'),
        'the README says save$ creates or updates')
    })


    test('a declared server is the SDK\'s default, and is documented as one', () => {
      const docs = ['README.md', 'doc/how-to.md', 'doc/reference.md', 'doc/explanation.md']
        .map((name) => provided(files, name)).join('\n')
      ok(!docs.includes('declares no server'), 'a declared server is documented as absent')
      ok(provided(files, 'doc/reference.md').includes('`https://api.demo.example`, the server the'),
        'the reference does not name the default')
      const quick = provided(files, 'README.md').split('## Quick Example')[1].split('## Install')[0]
      ok(!quick.includes('base:'), 'the quick example overrides the default')
    })


    test('with no declared server, the quick example supplies a base', async () => {
      const bare = (await generateInto(consumer, {
        model: consumerModel(consumer.sdk, ONLY_THESE),
      })).files
      const quick = provided(bare, 'README.md').split('## Quick Example')[1].split('## Install')[0]
      ok(quick.includes("sdk: { base: 'https://demo.example.com' }"),
        'the quick example has no base to reach:\n' + quick)
      ok(provided(bare, 'doc/reference.md').includes('declares no server'),
        'the absent server is not said')
    })


    // The credential code runs in `prepare`, which loadProvider skips.
    async function sdkOptions(generated, keymap) {
      const path = Object.keys(generated).find((p) => p.endsWith('src/demo-provider.ts'))
      const js = compileProvider(String(generated[path]))

      const made = []
      class Sdk {
        constructor(opts) { made.push(opts) }
      }
      const req = (p) => p.endsWith('package.json') ? { version: '0.0.0' } :
        new Proxy({}, { get: () => Sdk })

      const mod = { exports: {} }
      new Function('exports', 'require', 'module', js)(mod.exports, req, mod)

      let prepare = null
      const seneca = {
        export: () => () => { }, message: () => { }, shared: {},
        prepare: (fn) => { prepare = fn },
      }
      ;(mod.exports.default || mod.exports).call(seneca, { sdk: {} })
      await prepare.call({ ...seneca, post: async () => ({ keymap }), log: { warn: () => { } } })

      return made[0]
    }


    // The identity a model declares for an entity no route addresses, as
    // brontie's does for its voucher.
    const TOKEN_ID = "main: kit: entity: voucher: {\n" +
      "  id: { field: 'voucherToken', name: 'voucherToken' }\n" +
      "  fields: voucherToken: { n: 'voucherToken', h: 'Voucher Token', r: false, ro: true, t: '`$STRING`' }\n" +
      '}'


    test('a create-only entity is keyed by the id its model declares, read from the response',
      async () => {
        const tokened = (await generateInto(consumer, {
          model: consumerModel(consumer.sdk, ONLY_THESE + '\n' + TOKEN_ID),
        })).files
        const entity = loadProvider(tokened, 'demo-provider')
        const calls = []

        const saved = await drive(entity, 'voucher', 'save',
          saveMsg({ id: 'mine', product: 'coffee' }), calls,
          () => ({ voucherToken: 'tok1', product: 'coffee' }))

        deepStrictEqual(calls, [['Voucher', 'create', { product: 'coffee' }]])
        deepStrictEqual(saved, { voucherToken: 'tok1', product: 'coffee', id: 'tok1' })
        ok(provided(tokened, 'doc/how-to.md').includes('console.log(voucher.id)'),
          'the how-to does not read the declared id back')
      })


    test('an empty apikey falls back to the legacy api key', async () => {
      const api = API.replace("auth: false",
        "auth: true, security: { type: 'http', in: 'header', name: 'Authorization', prefix: 'Bearer' }")
      const bearer = (await generateInto(consumer, {
        model: consumerModel(consumer.sdk, '', api),
      })).files

      strictEqual((await sdkOptions(bearer,
        { apikey: { value: '' }, api: { value: 'legacy' } })).token, 'legacy')
      strictEqual((await sdkOptions(bearer,
        { apikey: { value: 'current' }, api: { value: 'legacy' } })).token, 'current')
    })


    // A client takes each credential at the option its scheme binds, so the
    // keymap's two keys go where the primary scheme reads them.
    test('the keymap\'s keys reach the options the primary scheme binds', async () => {
      const KEYS = { apikey: { value: 'K1' }, secret: { value: 'S1' } }
      const schemes = {
        apikey: ["{ type: 'apiKey', in: 'header', name: 'X-Api-Key', prefix: '' }",
          { apikey: 'K1' }],
        bearer: ["{ type: 'http', in: 'header', name: 'Authorization', prefix: 'Bearer' }",
          { token: 'K1' }],
        basic: ["{ type: 'http', in: 'header', name: 'Authorization', prefix: 'Basic' }",
          { username: 'K1', password: 'S1' }],
        hmac: ["{ scheme: 'sig', type: 'hmac', hmac: { header: 'X-Signature', " +
          "value: 'HMAC {id}:{signature}', sign: '{method} {path}' } }",
        { key: { id: 'K1', secret: 'S1' } }],
      }
      for (const [kind, [security, want]] of Object.entries(schemes)) {
        const { files } = await generateInto(consumer, {
          model: consumerModel(consumer.sdk, '',
            API.replace('auth: false', 'auth: true, security: ' + security)),
        })
        deepStrictEqual(await sdkOptions(files, KEYS), want, kind)
      }
    })

  })


  // A MODEL THAT MOVES THE CLIENT'S OPTIONS. The provider sets the credential
  // at the path its record gives, and its suite and documents name the rest
  // there: the SDK refuses each option at the path it left.
  describe('options the model moves', () => {

    const LOOPBACK = "main: kit: info: servers: [ { url: 'http://localhost:8901' } ]"
    const BASIC = API.replace('auth: false', "auth: true, security: { type: 'http', " +
      "in: 'header', name: 'Authorization', prefix: 'Basic' }")
    const KEYMAP = { apikey: { value: 'KEY02' }, secret: { value: 'SEC02' } }
    const AUTHORIZATION = 'Basic ' + Buffer.from('KEY02:SEC02').toString('base64')

    // Each option the provider sets or its documents name, retired.
    const RETIRED = 'main: kit: option: {\n' + ['username', 'password', 'base', 'headers',
      'path.prefix', 'path.suffix', 'system.fetch'].map((id) =>
      `  '${id}': { active: false, reason: 'not in this SDK' }\n`).join('') + '}\n'

    const built = {}

    before(async () => {
      const models = {
        moved: [LOOPBACK, MOVED_OPTIONS, MOVED_USER],
        required: [LOOPBACK, MOVED_OPTIONS, MOVED_USER, MOVED_REQUIRED],
        retired: [RETIRED],
      }
      for (const [name, extra] of Object.entries(models)) {
        consumer.log.lines.length = 0
        const { files } = await generateInto(consumer, {
          model: consumerModel(consumer.sdk, extra.join('\n'), BASIC),
        })
        const unread = consumer.log.lines.filter((l) => 'option-unread' === l.point)
        built[name] = { files, unread, sdk: compileSdk(files) }
        built[name].js = compileProvider(String(files['seneca-provider/src/demo-provider.ts']))
      }
    })

    after(() => {
      for (const b of Object.values(built)) Fs.rmSync(b.sdk.dir, { recursive: true, force: true })
    })


    // The provider as Seneca runs it: registered, then prepared with the keymap
    // `@seneca/provider` answers, so the client it drives is the SDK's own.
    async function prepared(b, options, keymap) {
      const req = (p) => p.endsWith('package.json') ? { version: '0.0.0' } : b.sdk.module
      const mod = { exports: {} }
      new Function('exports', 'require', 'module', b.js)(mod.exports, req, mod)

      let entity = null
      let prepare = null
      const seneca = {
        export: () => (_self, spec) => { entity = spec.entity },
        message: () => { }, shared: {},
        prepare: (fn) => { prepare = fn },
      }
      ;(mod.exports.default || mod.exports).call(seneca, options)
      await prepare.call({ ...seneca, post: async () => ({ keymap }), log: { warn: () => { } } })

      return (cmd, msg) => entity.planet.cmd[cmd].action.call(seneca, (d) => d, msg)
    }


    // The records the generated suite seeds its offline client with.
    function seedOf(b) {
      const seed = { exports: {} }
      new Function('module', 'exports', String(b.files['seneca-provider/test/seed.js']))(
        seed, seed.exports)
      return seed.exports.SEED
    }


    // The planets a live run reads and writes, behind HTTP Basic.
    async function planetServer() {
      const seen = []
      const store = {}
      const server = require('node:http').createServer((req, res) => {
        let body = ''
        req.on('data', (d) => { body += d })
        req.on('end', () => {
          seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization })
          const send = (status, data) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(data))
          }
          const [, coll, id] = req.url.split('?')[0].split('/')
          if (AUTHORIZATION !== req.headers.authorization) return send(401, {})
          if ('planet' !== coll) return send(404, {})
          if (null == id) {
            if ('GET' === req.method) return send(200, Object.values(store))
            const rec = { ...JSON.parse(body || '{}'), id: 'p' + seen.length }
            store[rec.id] = rec
            return send(200, rec)
          }
          if (null == store[id]) return send(404, {})
          if ('PATCH' === req.method) store[id] = { ...store[id], ...JSON.parse(body || '{}'), id }
          const rec = store[id]
          if ('DELETE' === req.method) delete store[id]
          return send(200, rec)
        })
      })
      await new Promise((done) => server.listen(0, '127.0.0.1', done))
      return { base: 'http://127.0.0.1:' + server.address().port, seen, close: () => server.close() }
    }


    test('the suite\'s live client reaches the server its options name, with the keymap\'s credential',
      async () => {
        const b = built.moved
        const suite = String(b.files['seneca-provider/test/demo-provider.test.js'])
        const source = /\nfunction liveOpts\(\) \{\n[\s\S]*?\n\}\n/.exec(suite)
        ok(null != source, 'the suite has no liveOpts')

        const server = await planetServer()
        try {
          const liveOpts = new Function('LIVE_BASE', source[0] + 'return liveOpts')(server.base)
          const call = await prepared(b, liveOpts(), KEYMAP)

          deepStrictEqual(await call('list', { q: {}, ent: {} }), [])
          strictEqual(await call('load', { q: { id: 'nosuchplanet' }, ent: {} }), null)
          const made = await call('save', saveMsg({ title: 'crud-title' }))
          ok(null != made?.id, 'the create returned no id: ' + JSON.stringify(made))
          strictEqual((await call('load', { q: { id: made.id }, ent: {} })).id, made.id)
          strictEqual((await call('save', saveMsg({ id: made.id, title: 'crud-title-2' }))).title,
            'crud-title-2')
          await call('remove', { q: { id: made.id }, ent: {} })
          strictEqual(await call('load', { q: { id: made.id }, ent: {} }), null)

          ok(0 < server.seen.length, 'no request reached the server')
          for (const s of server.seen) {
            strictEqual(s.authorization, AUTHORIZATION, s.method + ' ' + s.url)
          }
        }
        finally {
          server.close()
        }
      })


    test('a required option the caller sets reaches the SDK, and a test client needs none',
      async () => {
        const b = built.required
        const offline = await prepared(b, { test: true, testopts: seedOf(b) }, KEYMAP)
        strictEqual((await offline('list', { q: {}, ent: {} })).length, 2)

        const server = await planetServer()
        try {
          const live = await prepared(b,
            { sdk: { endpoint: { base: server.base }, security: { scheme: 'basic' } } }, KEYMAP)
          deepStrictEqual(await live('list', { q: {}, ent: {} }), [])
          deepStrictEqual(server.seen.map((s) => s.authorization), [AUTHORIZATION])

          await rejects(() => prepared(b, { sdk: { endpoint: { base: server.base } } }, KEYMAP),
            /the security\.scheme option is required/)
        }
        finally {
          server.close()
        }
      })


    test('the documents and scripts name each option at its path', () => {
      const { files, unread } = built.moved
      deepStrictEqual(unread.flatMap((l) => l.targets ?? []), [])

      const text = (name) => String(files['seneca-provider/' + name])
      const has = (name, want) => ok(text(name).includes(want), name + ' lacks ' + want)
      has('README.md', 'Most usefully `endpoint.base`, to point at a server.')
      has('README.md', "{ sdk: { endpoint: { base: 'http://localhost:8901' } } }")
      has('doc/tutorial.md', "sdk: { endpoint: { base: 'http://localhost:8901' } },")
      has('doc/how-to.md', "sdk: { endpoint: { base: 'https://demo.example.com' } },")
      has('doc/how-to.md', "sdk: { request: { headers: { 'x-api-key': process.env.DEMO_APIKEY } } },")
      for (const row of ['| `endpoint.base` |', '| `endpoint.prefix` / `endpoint.suffix` |',
        '| `request.headers` |', '| `seam` |', '`sdk.request.headers`']) {
        has('doc/reference.md', row)
      }
      has('test/live.js', '{ sdk: { endpoint: { base: BASE } } }')
      has('test/quick.js', '{ sdk: { endpoint: { base: BASE } } }')

      noneLeft(files)
    })


    test('a model that retires them gets a client from the provider, and no document names one',
      async () => {
        const b = built.retired
        await prepared(b, { sdk: {} }, KEYMAP)
        const offline = await prepared(b, { test: true, testopts: seedOf(b) }, KEYMAP)
        strictEqual((await offline('list', { q: {}, ent: {} })).length, 2)

        const reference = String(b.files['seneca-provider/doc/reference.md'])
        ok(reference.includes("  .use('@seneca/demo-provider')\n```\n\nThe Demo definition declares " +
          'no server, and the SDK takes no base\nURL option.'), reference)
        ok(reference.includes('Any option the `DemoSDK` constructor accepts.\n'), reference)
        noneLeft(b.files)
      })


    // No file the provider is generated as names an SDK option where it was.
    function noneLeft(files) {
      const left = /\bsdk: \{ (base|headers|prefix|suffix|system)\b|`sdk\.(base|headers)`|\| `(base|headers|system)` \||\| `prefix` \/ `suffix` \||usefully `base`|sdkopts\.(apikey|secret|username|password)\b/
      for (const [path, content] of Object.entries(files)) {
        if (path.startsWith('seneca-provider/')) {
          ok(!left.test(String(content)), path + ' names an option where it was: ' +
            (String(content).match(left) || [])[0])
        }
      }
    }
  })


  // EVERY VENDORED DEFINITION, END TO END. The fragments above isolate one
  // shape each; these are whole APIs as apidef models them, so the provider
  // is held to what the generator actually receives.
  describe('from the vendored definitions', () => {

    const built = {}

    // Named `demo`, as the templates `target add` copied into this consumer
    // already are: the SDK a provider wraps has to be the one it names.
    before(async () => {
      for (const def of defs()) {
        await buildApi(consumer, def)
        const model = apiModel(consumer, def.api, '', 'demo')
        const { files, leaks } = await generateInto(consumer, { model })
        const sdk = compileSdk(files)
        built[def.api] = {
          model, files, leaks, sdk, Name: 'Demo',
          entity: loadProvider(files, 'demo-provider', sdk.module),
        }
      }
    })

    after(() => {
      for (const b of Object.values(built)) Fs.rmSync(b.sdk.dir, { recursive: true, force: true })
    })


    const plainRoute = (ent, opname) =>
      (ent.op?.[opname]?.points || []).some((p) => null == p.q?.['$action'])

    // An op whose every route is an action: its cmd refuses a plain call.
    const actionOnly = (ent, opname) =>
      0 < (ent.op?.[opname]?.points || []).length && !plainRoute(ent, opname)

    const refusal = (name, cmd, opname) => new RegExp(name + ' ' + cmd +
      ': this API has no ' + opname + ' route for ' + name + ', only the action')


    // What a call must carry besides the record's own key: every required
    // route parameter of the entity's own operations.
    function parentsOf(ent) {
      const out = {}
      for (const op of Object.values(ent.op || {})) {
        for (const pt of (op.points || []).filter((p) => null == p.q?.['$action'])) {
          for (const p of pt.g?.params || []) {
            if ('id' === p.n || false === p.r || null != out[p.n]) continue
            out[p.n] = /INTEGER|NUMBER/.test(String(p.t)) ? 2026 : p.n + '-1'
          }
        }
      }
      return out
    }

    function recordOf(ent, parents) {
      const out = {}
      for (const f of Object.values(ent.fields || {})) {
        if (false === f.r) continue
        const t = String(f.t)
        out[f.n] = /INTEGER|NUMBER/.test(t) ? 1 : /BOOLEAN/.test(t) ? true :
          /OBJECT/.test(t) ? {} : /ARRAY/.test(t) ? [] : 'x'
      }
      return { ...out, ...parents }
    }


    for (const def of defs()) {
      describe(def.api, () => {

        test('generates a provider with no placeholder left in it', () => {
          const { files, leaks } = built[def.api]
          ok(Object.keys(files).some((p) => p.startsWith('seneca-provider/src/')), 'no provider source')
          deepStrictEqual(leaks.filter((l) => l.startsWith('seneca-provider/')), [])
        })


        test('every entity has the cmds its operations give it', () => {
          const { model, entity } = built[def.api]
          const CMD_OPS = { list: ['list'], load: ['load'], save: ['create', 'update'], remove: ['remove'] }
          const want = {}
          for (const ent of Object.values(model.main.kit.entity)) {
            if (false === ent.active) continue
            const ops = [...entityOps(ent), ...Object.keys(ent.op || {})
              .filter((o) => false !== ent.op[o].active && actionOnly(ent, o))]
            const cmds = Object.keys(CMD_OPS).filter((c) => CMD_OPS[c].some((o) => ops.includes(o)))
            if (0 < cmds.length) want[ent.name] = cmds
          }
          const got = {}
          for (const [name, e] of Object.entries(entity)) got[name] = Object.keys(e.cmd).sort()
          deepStrictEqual(got, Object.fromEntries(Object.entries(want).map(([k, v]) => [k, v.sort()])))
        })


        test('each entity round-trips through the SDK\'s own mock', async () => {
          const { model, entity, sdk, Name } = built[def.api]
          const entize = (d) => d

          for (const [name, e] of Object.entries(entity)) {
            const ent = model.main.kit.entity[name]
            const parents = parentsOf(ent)
            const seed = { ...recordOf(ent, parents), id: 'r1' }
            const client = sdk.module[Name + 'SDK'].test({ entity: { [name]: { r1: seed } } })
            const self = { shared: { sdk: client } }
            const label = def.api + ' ' + name
            const call = async (cmd, msg) => {
              try {
                return await e.cmd[cmd].action.call(self, entize, msg)
              }
              catch (err) {
                throw new Error(label + ' ' + cmd + ' ' + JSON.stringify(msg.q) + ': ' + err.message,
                  { cause: err })
              }
            }

            // A read or a remove whose only routes are actions refuses the plain call.
            for (const cmd of ['list', 'load', 'remove']) {
              if (null != e.cmd[cmd] && actionOnly(ent, cmd)) {
                await rejects(() => e.cmd[cmd].action.call(self, entize, { q: { id: 'r1', ...parents }, ent: {} }),
                  refusal(name, cmd, cmd), label + ' ' + cmd)
              }
            }

            const loads = null != e.cmd.load && plainRoute(ent, 'load')
            if (null != e.cmd.list && plainRoute(ent, 'list')) {
              const all = await call('list', { q: { ...parents }, ent: {} })
              ok(all.some((r) => 'r1' === String(r.id)), label + ' list: ' + JSON.stringify(all))
            }
            if (loads) {
              const one = await call('load', { q: { id: 'r1', ...parents }, ent: {} })
              strictEqual(String(one?.id), 'r1', label + ' load: ' + JSON.stringify(one))
            }
            // A plain create, not a create whose only route is an action.
            if (null != e.cmd.save && plainRoute(ent, 'create')) {
              const { id, ...data } = recordOf(ent, parents)
              const made = await call('save', { q: {}, ent: { data$: () => ({ ...data }) } })
              ok(null != made?.id, label + ' create: ' + JSON.stringify(made))
              if (loads) {
                const back = await call('load', { q: { id: made.id, ...parents }, ent: {} })
                strictEqual(String(back?.id), String(made.id), label + ' load after create')
              }
            }
            if (null != e.cmd.remove && plainRoute(ent, 'remove')) {
              await call('remove', { q: { id: 'r1', ...parents }, ent: {} })
              if (loads) {
                strictEqual(await call('load', { q: { id: 'r1', ...parents }, ent: {} }), null,
                  label + ' load after remove')
              }
            }
          }
        })


        // Taxonomy's domain has no create route of its own. Its `revoke` action
        // is filed as the create, which a plain save$ would send, or joins its
        // update, or is one of the actions that are all `taxon` has.
        test('a create whose only route is an action is refused, not sent', async () => {
          const { model, entity, sdk, Name, files } = built[def.api]
          const docs = Object.entries(files)
            .filter(([p]) => p.startsWith('seneca-provider/') && p.endsWith('.md'))
          const refused = []

          for (const [name, e] of Object.entries(entity)) {
            const ent = model.main.kit.entity[name]
            const points = ent.op?.create?.points || []
            if (0 === points.length || points.some((p) => null == p.q?.['$action'])) continue

            const acts = [...new Set(points.map((p) => p.q['$action']))].sort()
            const parents = parentsOf(ent)
            const seed = { ...recordOf(ent, parents), id: 'r1' }
            const client = sdk.module[Name + 'SDK'].test({ entity: { [name]: { r1: seed } } })
            const save = (data, extra) => e.cmd.save.action.call({ shared: { sdk: client } },
              (d) => d, { q: {}, ent: { data$: () => ({ ...data }) }, ...(extra || {}) })

            await rejects(() => save({ ...parents }), new RegExp(name +
              ' save: this API has no create route for ' + name + ', only the action' +
              (1 < acts.length ? 's ' : ' ') + acts.join(', ') + '\\.'))

            if (plainRoute(ent, 'update')) {
              const back = await save(seed)
              strictEqual(String(back?.id), 'r1', def.api + ' ' + name + ' update')
            }
            else if (null != ent.op.update) {
              await rejects(() => save(seed), refusal(name, 'save', '(create|update)'))
            }

            for (const act of acts) {
              await save({ ...parents, id: 'r1' }, { action$: act })
                .catch((err) => ok(!/no create route|is not an action/.test(err.message),
                  def.api + ' ' + name + ' ' + act + ' was refused: ' + err.message))
            }

            const make = new RegExp("\\.entity\\('provider/demo/" + name + "'\\)\\s*\\.make\\$\\(\\{(?![^}]*\\bid:)")
            for (const [path, text] of docs) {
              ok(!make.test(String(text)), path + ' creates a ' + name + ' with a plain save$')
            }

            refused.push(name)
          }

          if ('taxonomy' === def.api) {
            const domain = model.main.kit.entity.domain
            const reference = String(files['seneca-provider/doc/reference.md'])
            // From apidef 8.33.0 the domain routes are actions of `taxon`.
            if (null == domain) {
              deepStrictEqual(refused, ['taxon'])
              ok(reference.includes('Throws unless `action$` names an action, as the only create ' +
                'routes are the `kingdom`, `revoke` actions, and the only update route is the ' +
                '`domain` action.'),
              'the reference does not say a plain taxon save$ throws')
            }
            else if (null != domain.op?.create) {
              deepStrictEqual(refused, ['domain'])
              ok(reference.includes('Updated `domain`; ' +
                'without an id it throws, as the only create route is the `revoke` action.'),
              'the reference does not say a plain domain save$ throws without an id')
            }
            else {
              deepStrictEqual(refused, [])
              ok((domain.op.update?.points || []).some((p) => 'revoke' === p.q?.['$action']),
                'taxonomy domain has neither a create nor a revoke on its update')
              ok(reference.includes('Updated `domain`; the API declares no create operation.'),
                'the reference does not say domain has no create')

              const parents = parentsOf(domain)
              const seed = { ...recordOf(domain, parents), id: 'r1' }
              const client = sdk.module[Name + 'SDK'].test({ entity: { domain: { r1: seed } } })
              await entity.domain.cmd.save.action.call({ shared: { sdk: client } }, (d) => d,
                { q: {}, ent: { data$: () => ({ ...parents, id: 'r1' }) }, action$: 'revoke' })
                .catch((err) => ok(!/no create route|is not an action/.test(err.message),
                  'taxonomy domain revoke was refused: ' + err.message))
            }
          }
        })
      })
    }
  })


  // The comparison with the fetched SDK reads each chain's links by path
  // parameter, held as strings or as records of kind `param`.
  describe('apiSurface', () => {

    const { apiSurface } = loadComponent('Standalone_seneca-provider.ts')

    const PLANET = '$.main.kit.entity.planet'
    const STAR = '$.main.kit.entity.star'
    const param = (entity) => ({ kind: 'param', entity })
    const OTHERS = [
      { kind: 'segment', entity: STAR },
      { kind: 'query', via: 'star_id', entity: STAR },
      { kind: 'body', via: 'star_id', entity: STAR },
      { kind: 'field', via: 'star_id', entity: STAR },
    ]
    const ancestors = (relations) => apiSurface({
      main: { kit: { entity: { moon: { name: 'moon', ...(relations ? { relations } : {}) } } } },
    })['entity.moon'].relations.ancestors

    test('chains of strings are compared as the model holds them', () => {
      deepStrictEqual(ancestors({ ancestors: [[STAR, PLANET], [PLANET]] }), [[STAR, PLANET], [PLANET]])
      deepStrictEqual(ancestors({ ancestors: [] }), [])
      strictEqual(ancestors({}), undefined)
      strictEqual(ancestors(undefined), undefined)
    })

    test('a record of kind `param` compares as the string it stands for', () => {
      deepStrictEqual(ancestors({ ancestors: [[param(STAR), param(PLANET)], [PLANET]] }),
        [[STAR, PLANET], [PLANET]])
    })

    test('a link of any other kind is not compared, and a chain of them is no chain', () => {
      deepStrictEqual(ancestors({
        ancestors: [[OTHERS[0]], [OTHERS[1], param(STAR), OTHERS[2], param(PLANET)], [OTHERS[3]], [PLANET]],
        area: '$.main.kit.area.core',
      }), [[STAR, PLANET], [PLANET]])
      deepStrictEqual(ancestors({ ancestors: OTHERS.map((link) => [link]) }), [])
    })
  })


  describe('cmdActions', () => {

    const { cmdActions } = loadComponent('Main_seneca-provider.ts', {
      './Extras_seneca-provider': {
        Tests: () => { }, Scripts: () => { }, Workflow: () => { },
        Readme: () => { }, Docs: () => { },
      },
      './Gitignore_seneca-provider': { Gitignore: () => { } },
      './Makefile_seneca-provider': { Makefile: () => { } },
      './Standalone_seneca-provider':
        loadComponent('Standalone_seneca-provider.ts'),
    })

    const ENT = {
      name: 'pull',
      fields: {},
      op: {
        create: {
          name: 'create',
          points: [
            { o: '/pull' },
            { o: '/pull/{id}/image', q: { $action: 'upload_image' } },
          ],
        },
        update: {
          name: 'update',
          points: [
            { o: '/pull/{id}' },
            { o: '/pull/{id}/merge', q: { $action: 'merge' } },
          ],
        },
      },
    }

    // `save` spans two ops, so its map is the union — and each name has to
    // carry the op it came from, or save$ sends `upload_image` to update.
    test('save maps each action to the op that owns it', () => {
      deepStrictEqual(cmdActions(ENT, 'save'),
        { upload_image: 'create', merge: 'update' })
    })

    test('a cmd whose ops have no action points maps nothing', () => {
      deepStrictEqual(cmdActions(ENT, 'list'), {})
      deepStrictEqual(cmdActions(ENT, 'remove'), {})
    })

    // THE CONSTRUCTION HALF of the inherited-property finding. `out[name]`
    // on a plain object finds `Object.prototype.toString` for an action
    // literally named `toString`, reads it as "already claimed", and drops
    // the action — so a modelled endpoint becomes unreachable and nothing
    // says so. apidef takes an action name from a route segment, and
    // `/pull/{id}/toString` is a legal route.
    test('an action carrying an inherited property name is kept', () => {
      const ent = {
        name: 'pull',
        fields: {},
        op: {
          update: {
            name: 'update',
            points: [
              { o: '/pull/{id}' },
              { o: '/pull/{id}/toString', q: { $action: 'toString' } },
              { o: '/pull/{id}/valueOf', q: { $action: 'valueOf' } },
            ],
          },
        },
      }

      const map = cmdActions(ent, 'save')

      strictEqual(map.toString, 'update')
      strictEqual(map.valueOf, 'update')
    })


    // An op the model marks inactive generates no SDK method, so an action
    // folded into it is not reachable and must not be advertised as if it
    // were — the same rule parentKeys follows for guards.
    test('an inactive op contributes no action', () => {
      const ent = {
        ...ENT,
        op: { ...ENT.op, update: { ...ENT.op.update, active: false } },
      }

      deepStrictEqual(cmdActions(ent, 'save'), { upload_image: 'create' })
    })
  })


  // `recordKey` — which param names the record itself.
  describe('recordKey', () => {

    const { recordKey } = loadComponent('Main_seneca-provider.ts', {
      // Local siblings unrelated to recordKey — stubbed out entirely.
      './Extras_seneca-provider': {
        Tests: () => { }, Scripts: () => { }, Workflow: () => { },
        Readme: () => { }, Docs: () => { },
      },
      './Gitignore_seneca-provider': { Gitignore: () => { } },
      './Makefile_seneca-provider': { Makefile: () => { } },
      './Standalone_seneca-provider':
        loadComponent('Standalone_seneca-provider.ts'),
    })

    // An entity no route addresses has no load-match key, so the identity its
    // model declares is the only one there is.
    test('an unaddressed entity takes the id field its model declares', () => {
      const create = { points: [{ s: [{ lit: 'voucher' }], g: {} }] }
      const fields = { product: { n: 'product' }, voucherToken: { n: 'voucherToken' } }

      strictEqual(recordKey({ name: 'voucher', fields, op: { create },
        id: { field: 'voucherToken', name: 'voucherToken' } }), 'voucherToken')
      strictEqual(recordKey({ name: 'voucher', fields, op: { create } }), 'id')
    })


    // Airtable's real shape. opParams() alphabetizes for output stability
    // (base_id, record_id, table_id) — table_id sorts last, so the old
    // "last required param" heuristic picked it as the record's own key
    // instead of record_id, and every downstream mapping was backwards.
    test('a 3-param route picks the terminal path param, not the alphabetically last one', () => {
      const ent = {
        name: 'record',
        fields: {},
        op: {
          load: {
            points: [{
              s: [{ var: 'base_id' }, { var: 'table_id' }, { var: 'record_id' }],
              g: {
                params: {
                  base_id: { n: 'base_id', r: true },
                  table_id: { n: 'table_id', r: true },
                  record_id: { n: 'record_id', r: true },
                },
              },
            }],
          },
        },
      }

      strictEqual(recordKey(ent), 'record_id')
    })

    // The common case: a single path param, already named plainly — matched
    // by entityIdField before the points-based fallback ever runs.
    test('a single-param route with a field named id uses entityIdField', () => {
      const ent = {
        name: 'board',
        fields: { id: { n: 'id' } },
        op: {
          load: {
            points: [{
              s: [{ lit: 'boards' }, { var: 'id' }],
              g: { params: { id: { n: 'id', r: true } } },
            }],
          },
        },
      }

      strictEqual(recordKey(ent), 'id')
    })

    // A load route ending in a literal names a facet of the record, so its
    // parameter is only a last resort: the remove route's terminal parameter
    // is the key, as it is for the SDK's mock transport.
    test('a literal-terminal load route defers to an op that ends in a parameter', () => {
      const ent = {
        name: 'registry',
        fields: {},
        op: {
          load: {
            points: [{
              s: [{ lit: 'orgs' }, { var: 'org' }, { lit: 'registry' }, { lit: 'public-key' }],
              g: { params: { org: { n: 'org', r: true } } },
            }],
          },
          remove: {
            points: [{
              s: [{ lit: 'orgs' }, { var: 'org' }, { lit: 'registry' }, { var: 'registry_id' }],
              g: { params: { org: { n: 'org', r: true }, registry_id: { n: 'registry_id', r: true } } },
            }],
          },
        },
      }

      strictEqual(recordKey(ent), 'registry_id')

      delete ent.op.remove
      strictEqual(recordKey(ent), 'org')
    })
  })


  // `rkOnCreate` — whether a create has to SEND the key it is addressed by.
  describe('rkOnCreate', () => {

    const { rkOnCreate } = loadComponent('Main_seneca-provider.ts', {
      './Extras_seneca-provider': {
        Tests: () => { }, Scripts: () => { }, Workflow: () => { },
        Readme: () => { }, Docs: () => { },
      },
      './Gitignore_seneca-provider': { Gitignore: () => { } },
      './Makefile_seneca-provider': { Makefile: () => { } },
      './Standalone_seneca-provider':
        loadComponent('Standalone_seneca-provider.ts'),
    })

    const account = (r) => ({
      name: 'account',
      fields: { username: { n: 'username', r }, bio: { n: 'bio', r: false } },
      op: {
        load: {
          points: [{
            s: [{ lit: 'account' }, { var: 'username' }],
            g: { params: { username: { n: 'username', r: true } } },
          }],
        },
        create: { points: [{ s: [{ lit: 'account' }], g: {} }] },
      },
    })

    test('a key the create request requires is sent', () => {
      strictEqual(rkOnCreate(account(true)), true)
    })

    // Optional in the create request means the API can fill it in, so the
    // create is not empty without it.
    test('a key the create request makes optional is not', () => {
      strictEqual(rkOnCreate(account(false)), false)
    })

    test('an id the API assigns is not', () => {
      strictEqual(rkOnCreate({
        name: 'planet',
        fields: { id: { n: 'id', r: true }, title: { n: 'title', r: true } },
        op: {
          load: {
            points: [{
              s: [{ lit: 'planet' }, { var: 'id' }],
              g: { params: { id: { n: 'id', r: true } } },
            }],
          },
          create: { points: [{ s: [{ lit: 'planet' }], g: {} }] },
        },
      }), false)
    })

    test('an entity with no create route has no create to send it on', () => {
      const ent = account(true)
      delete ent.op.create
      strictEqual(rkOnCreate(ent), false)
    })
  })


  // `seedRecord` — what the generated mock seeds for a parent key.
describe('seedRecord', () => {

    const { seedRecord } = loadComponent('Extras_seneca-provider.ts')

    // GitHub's real shape: `owner` is both a required PARENT PATH PARAM (the
    // {owner} URL segment) and an unrelated response FIELD (the repo's owner
    // object) — no entity in the model is literally named `owner`, so
    // parentEntity resolves to ''. The old `${f.parentEntity}0` formula
    // seeded '0'; the query built elsewhere (parentPairs/parentSeed) filtered
    // for 'owner0' — seed and query disagreed.
    test('a parent key colliding with an unrelated same-named field seeds via parentSeed, not a bare index', () => {
      const e = {
        name: 'repo',
        idf: 'id',
        parents: ['owner'],
        fields: [
          { name: 'id', kind: 'string', parentEntity: '' },
          { name: 'owner', kind: 'object', parentEntity: '' },
        ],
      }

      strictEqual(seedRecord(e, 0).owner, 'owner0')
    })

    // Zoom's real shape: `user_id` guards `list`/`create` but has NO matching
    // response field at all — Main forces it into `e.fields` as a synthetic
    // required field (kind: 'string', parentEntity: '') so the mock can
    // filter by it. Same formula, same bug: seeded '0' instead of 'user0', so
    // a list$({user_id: 'user0'}) query matched nothing.
    test('a parent key with no real matching field (Main\'s forced-in field) seeds via parentSeed too', () => {
      const e = {
        name: 'meeting',
        idf: 'id',
        parents: ['user_id'],
        fields: [
          { name: 'id', kind: 'string', parentEntity: '' },
          { name: 'user_id', kind: 'string', parentEntity: '' },
        ],
      }

      strictEqual(seedRecord(e, 0).user_id, 'user0')
    })

    // The working case, unchanged: a parent key that DOES resolve to a real
    // entity in the model seeds that entity's id, exactly as before.
    test('a parent key resolving to a real entity still seeds that entity\'s id', () => {
      const e = {
        name: 'table',
        idf: 'id',
        parents: ['base_id'],
        fields: [
          { name: 'id', kind: 'string', parentEntity: '' },
          { name: 'base_id', kind: 'string', parentEntity: 'base' },
        ],
      }

      strictEqual(seedRecord(e, 0).base_id, 'base0')
    })
  })
})
