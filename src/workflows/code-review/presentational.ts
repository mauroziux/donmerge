/**
 * Is a template diff purely visual?
 *
 * For every hunk, rebuild the text before and after, strip from both what only
 * affects looks or wording (class and style attributes, plain layout tags,
 * static text), and require the rest to be IDENTICAL, order included. So a
 * restyle, a wrapper div or a reworded label passes, while a new condition,
 * handler, link, field, script line, or even two swapped fields, does not.
 *
 * It only sees the patch, so it fails closed: anything it does not recognise
 * stays in the text and shows up as a difference.
 */

const TEMPLATE_FILE = /\.(vue|blade\.php)$/i;

export function isTemplateFile(path: string): boolean {
  return TEMPLATE_FILE.test(path);
}

/** Classes that take an element away from the user are not "just looks". */
const HIDING = /(?:^|:)!?(?:hidden|invisible|collapse|sr-only|opacity-0|pointer-events-none|d-none|w-0|h-0|scale-0)$|display|visibility|pointer-events|opacity/;
const hidingOnly = (value: string) => value.split(/[\s;]+/).filter((token) => HIDING.test(token)).join(' ');

const COMMENT = /<!--[\s\S]*?-->|\{\{--[\s\S]*?--\}\}/g;
/** `{{ __('key') }}`, `{{ t("key") }}`: wording, not data. */
const STATIC_TRANSLATION = /\{\{\s*(?:__|trans|\$?t)\(\s*(?:'[^'{}]*'|"[^"{}]*")\s*\)\s*\}\}/g;
/** Static values only: an interpolated or directive-built one is left alone. */
const LOOKS_ATTRIBUTE = /(?<=\s)(?:class|style)="([^"{}@<>$]*)"/g;
const BOUND_CLASS = /(?<=\s):class="([^"]*)"/g;
const TEST_HOOK = /\sdata-test(?:id)?="[^"{}]*"/g;
/** Not preceded by a word character, so a TypeScript generic is not a tag. */
const TAG = String.raw`(?<![\w)\]])<\/?(?!script\b|style\b)[a-zA-Z][\w.-]*(?:\s+[^\s"'<>/=]+(?:="[^"]*")?)*\s*\/?>`;
/** Static text after a real tag. Characters that code needs keep it as code. */
const STATIC_TEXT = new RegExp(String.raw`(${TAG})[^<>{}@$=;()[\]|&\\]*(?=<\/?[a-zA-Z])`, 'g');
const LAYOUT_TAG = /(?<![\w)\]])<\/?(?:div|span|p|h[1-6]|ul|ol|li|br|hr|strong|em|b|i|small|section|header|footer|main|aside|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|dl|dt|dd)\s*\/?>/g;

function withoutLooks(text: string): string {
  return text
    .replace(COMMENT, '')
    .replace(STATIC_TRANSLATION, '')
    .replace(LOOKS_ATTRIBUTE, (_match, value: string) => (hidingOnly(value) ? `hides="${hidingOnly(value)}"` : ''))
    // Which classes, not when: the conditions around the literals must match.
    .replace(BOUND_CLASS, (_match, value: string) => {
      const conditions = value
        .replace(/'([^']*)'/g, (_literal, classes: string) => `'${hidingOnly(classes)}'`)
        .replace(/^\s*\[\s*([\w.]+)\s*,\s*''\s*,?\s*\]\s*$/, '$1');
      return `:class="${conditions.replace(/\s+/g, '')}"`;
    })
    .replace(TEST_HOOK, '')
    .replace(STATIC_TEXT, '$1')
    .replace(/\s+(?=\/?>)/g, '')
    .replace(LAYOUT_TAG, '')
    .replace(/\s+/g, ' ')
    .replace(/ ?(<|>) ?/g, '$1')
    .trim();
}

export function isPresentationalPatch(patch: string): boolean {
  const hunks = patch.split(/^@@ .*$/m).slice(1);
  if (hunks.length === 0) return false;
  return hunks.every((hunk) => {
    const lines = hunk.split('\n').filter((line) => /^[ +-]/.test(line));
    const side = (other: string) => lines.filter((line) => line[0] !== other).map((line) => line.slice(1)).join('\n');
    return withoutLooks(side('+')) === withoutLooks(side('-'));
  });
}
