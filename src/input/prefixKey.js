// src/input/prefixKey.js - Parse a prefix-key spec into the byte the terminal sends
//
// Ctrl+Space (NUL) is always the prefix. A second one exists because some
// hosts never deliver NUL: Android takes Ctrl+Space for layout switching on a
// physical keyboard. Set with BUKOWSKI_PREFIX or `:set prefix=...`.
//
// Accepted: C-a … C-z, C-] C-\ C-^ C-_ (also as ^] or Ctrl+]), C-Space / C-@
// (same byte as the fixed prefix), none / off (no second prefix). Not C-[ :
// that byte is Esc.

const DEFAULT_PREFIX = 'C-]';

/**
 * @param {string} spec
 * @returns {{ key: string|null } | { error: string }} key = the byte, null = none
 */
function parsePrefixKey(spec) {
  const s = String(spec ?? '').trim();
  if (/^(none|off)$/i.test(s)) return { key: null };
  const m = /^(?:C-|\^|Ctrl\+)(.+)$/i.exec(s);
  if (m) {
    const k = m[1];
    if (/^(space|@)$/i.test(k)) return { key: '\x00' };
    if (/^[a-z]$/i.test(k)) return { key: String.fromCharCode(k.toLowerCase().charCodeAt(0) - 96) };
    const sym = { ']': '\x1d', '\\': '\x1c', '^': '\x1e', '_': '\x1f' }[k];
    if (sym) return { key: sym };
  }
  return { error: `bad prefix "${s}": use C-<letter>, C-], C-\\, C-^, C-_, C-Space or none` };
}

module.exports = { parsePrefixKey, DEFAULT_PREFIX };
