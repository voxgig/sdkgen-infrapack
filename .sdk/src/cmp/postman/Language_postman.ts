import type { Language } from '@voxgig/sdkgen'


const JS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/


function jsKey(name: string): string {
  if ('__proto__' === name) return `['__proto__']`
  return JS_IDENT.test(name) ? name : jsQuote(name)
}


function jsQuote(s: string): string {
  return "'" + JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'") + "'"
}


const LANG: Language = {
  name: 'yaml',
}


// Each request shows the call it makes through the ts SDK.
const TS_LANG: Language = {
  name: 'ts',

  example: {
    nul: 'null',
    pair: (name, value) => `${jsKey(name)}: ${value}`,
    bind: (call) => (call.isVoid ? 'await ' : `const ${call.resultVar} = await `) + call.expr,
  },
}


export {
  LANG,
  TS_LANG,
  jsKey,
  jsQuote,
}
