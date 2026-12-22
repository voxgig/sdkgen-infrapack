// Each target carries the language it writes, and what it needs of the
// language it wraps, in its own module, as sdkgen's own consumer targets do.
// What it copies from the ts target must read as the ts target writes it.

const { test, describe } = require('node:test')
const { ok, strictEqual, deepStrictEqual } = require('node:assert')

const Fs = require('node:fs')
const Path = require('node:path')

const { PKG } = require('./support')


const SRC = Path.join(PKG, '.sdk', 'src', 'cmp')
const BUILD = Path.join(PKG, '.build', 'cmp')
const SDKGEN = Path.dirname(require.resolve('@voxgig/sdkgen/package.json'))
const TS = Path.join(SDKGEN, 'project', '.sdk', 'src', 'cmp', 'ts', 'Language_ts.ts')

const TARGETS = JSON.parse(Fs.readFileSync(Path.join(PKG, 'sdkgen-package.json'), 'utf8'))
  .provides.target

const moduleOf = (target) => Path.join(SRC, target, 'Language_' + target + '.ts')


// The top-level functions and one-line constants of a module, by name.
function definitions(file) {
  const text = Fs.readFileSync(file, 'utf8')
  const out = {}
  for (const found of text.matchAll(/^function (\w+)\([\s\S]*?^}$/gm)) {
    out[found[1]] = found[0]
  }
  for (const found of text.matchAll(/^const (\w+) = [^\n{]*$/gm)) {
    out[found[1]] = found[0]
  }
  return out
}


function examplePart(file) {
  return Fs.readFileSync(file, 'utf8').match(/^  example: \{\n[\s\S]*?^  \},$/m)?.[0]
}


// sdkgen's frozen exports named for one language, as against those that take
// a language or its name.
function frozenNames() {
  const keyed = new Set(Object.keys(require('@voxgig/sdkgen/dist/legacy/keyed.js')))
  return Object.keys(require('@voxgig/sdkgen/dist/legacy/index.js'))
    .filter((name) => !keyed.has(name))
}


function sdkgenImports(text) {
  return [...text.matchAll(/^import\s*\{([^}]*)\}\s*from\s*'@voxgig\/sdkgen'/gm)]
    .flatMap((found) => found[1].split(','))
    .map((name) => name.trim().split(/\s+as\s+/)[0])
    .filter((name) => '' !== name)
}


describe('each target carries its own language', () => {

  test('every target supplies a module naming the language it writes', () => {
    for (const target of TARGETS) {
      const { LANG } = require(Path.join(BUILD, target, 'Language_' + target + '.js'))
      ok('string' === typeof LANG?.name && '' !== LANG.name,
        target + ': Language_' + target + '.ts exports no LANG with a name')
    }
  })


  test('what a module shares by name with the ts target reads as ts writes it', () => {
    const ts = definitions(TS)
    ok(null != ts.jsKey, 'the ts target\'s module defines no jsKey where this test looks: ' + TS)

    for (const target of TARGETS) {
      const own = definitions(moduleOf(target))
      for (const name of Object.keys(own).filter((name) => null != ts[name])) {
        strictEqual(own[name], ts[name],
          target + ': ' + name + ' no longer reads as the ts target\'s, in ' + TS)
      }
    }
  })


  test('postman phrases an SDK call as the ts target does', () => {
    const ts = examplePart(TS)
    ok(null != ts, 'the ts target\'s module declares no example part where this test looks: ' + TS)
    strictEqual(examplePart(moduleOf('postman')), ts)
  })


  test('no target takes a language\'s helper from sdkgen\'s frozen exports', () => {
    const frozen = new Set(frozenNames())
    ok(frozen.has('jsKey'), 'sdkgen\'s frozen exports were not where this test looks')

    const found = []
    for (const file of Fs.readdirSync(SRC, { recursive: true })) {
      if (!file.endsWith('.ts') || file.split(Path.sep).includes('fragment')) continue
      for (const name of sdkgenImports(Fs.readFileSync(Path.join(SRC, file), 'utf8'))) {
        if (frozen.has(name)) found.push(file + ': ' + name)
      }
    }

    deepStrictEqual(found, [],
      'a component imports a helper sdkgen keeps for one language: carry it in ' +
      'the target\'s own Language module')
  })


  test('the import scan finds a planted import', () => {
    deepStrictEqual(sdkgenImports("import {\n  cmp, jsKey as key,\n} from '@voxgig/sdkgen'\n"),
      ['cmp', 'jsKey'])
  })
})
