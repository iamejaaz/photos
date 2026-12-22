const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

module.exports = function load(file, imports, browser = {}, native = false) {
  const src = fs.readFileSync(path.join(__dirname, '../../frontend/src', file + '.ts'), 'utf8')
  const { outputText } = ts.transpileModule(src.replaceAll('import.meta.env.VITE_NATIVE', String(native)), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const result = {}
  new Function('exports', 'require', '__', 'window', 'navigator', 'localStorage', outputText)(
    result,
    (id) => id.startsWith('~icons/') ? { default: 'i' } : imports[id],
    (x) => x,
    { addEventListener() {}, removeEventListener() {}, ...browser },
    { onLine: true },
    browser.localStorage
  )
  return result
}
