import type { Language } from '@voxgig/sdkgen'

import { KIT } from '@voxgig/apidef'


const JS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/


function jsProp(obj: string, name: string): string {
  return JS_IDENT.test(name) ? `${obj}.${name}` : `${obj}[${JSON.stringify(name)}]`
}


function jsKey(name: string): string {
  if ('__proto__' === name) return `['__proto__']`
  return JS_IDENT.test(name) ? name : jsQuote(name)
}


function jsQuote(s: string): string {
  return "'" + JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'") + "'"
}


// The ts SDK's npm package: the name its target declares, else the name the
// ts target forms from the project's.
function sdkPackage(model: any): string {
  const declared = model?.main?.[KIT]?.target?.ts?.publish?.registry?.package
  if (null != declared && '' !== declared) {
    return String(declared)
  }
  const slug: string = model.name
  return `@${model.origin || 'voxgig-sdk'}/${slug.endsWith('-sdk') ? slug : `${slug}-sdk`}`
}


const LANG: Language = {
  name: 'ts',
}


export {
  LANG,
  jsKey,
  jsProp,
  jsQuote,
  sdkPackage,
}
