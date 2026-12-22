import { describe, it, expect } from 'vitest';
import { isPresentationalPatch, isTemplateFile } from '../presentational';

const diff = (before: string, after: string) =>
  `@@ -1 +1 @@\n${before.split('\n').map((l) => `-${l}`).join('\n')}\n${after.split('\n').map((l) => `+${l}`).join('\n')}`;
const visual = (before: string, after: string) => isPresentationalPatch(diff(before, after));

describe('isPresentationalPatch', () => {
  it.each([
    ['a restyle', '<p class="mt-2">Hi</p>', '<p class="mt-4 text-red-500">Hi</p>'],
    ['an inline style', '<p style="color: red">Hi</p>', '<p>Hi</p>'],
    ['a wrapper', '<Card :a="b" />', '<div class="p-2">\n<Card :a="b" />\n</div>'],
    ['a reworded label', '<span>Save</span>', '<span>Save changes</span>'],
    ['another translation key', "<p>{{ __('a.b') }}</p>", "<p>{{ __('a.c') }}</p>"],
    ['a comment', '<!-- a --><p>Hi</p>', '<p>Hi</p>'],
    ['classes of a bound class', `<p :class="on ? 'a' : 'b'">x</p>`, `<p :class="on ? 'c' : 'd'">x</p>`],
  ])('accepts %s', (_name, before, after) => expect(visual(before, after)).toBe(true));

  it.each([
    ['swapped fields', '<Input v-model="a" />\n<Input v-model="b" />', '<Input v-model="b" />\n<Input v-model="a" />'],
    ['a new condition', '<p>Hi</p>', '<p v-if="x">Hi</p>'],
    ['a blade condition', '<p>Hi</p>', '@if($x)\n<p>Hi</p>\n@endif'],
    ['a new handler', '<Btn />', '<Btn @click="go" />'],
    ['a changed link', '<a href="/a">x</a>', '<a href="/b">x</a>'],
    ['a printed value', '<p>{{ a }}</p>', '<p>{{ b }}</p>'],
    ['a class that hides', '<p class="mt-2">x</p>', '<p class="mt-2 hidden">x</p>'],
    ['when a class applies', `<p :class="a ? 'x' : ''">x</p>`, `<p :class="b ? 'x' : ''">x</p>`],
    ['a script line', 'const a = 1;', 'const a = 2;'],
    ['a TypeScript generic', 'const a = ref<string>(x)', 'const a = ref<number>(x)'],
  ])('rejects %s', (_name, before, after) => expect(visual(before, after)).toBe(false));

  it('rejects a patch it cannot read', () => expect(isPresentationalPatch('')).toBe(false));
  it('only applies to templates', () => {
    expect(['a.vue', 'a.blade.php', 'a.php', 'a.ts'].map(isTemplateFile)).toEqual([true, true, false, false]);
  });
});
