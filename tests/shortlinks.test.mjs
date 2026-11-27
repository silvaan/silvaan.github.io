import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseShortlinks, normaliseTarget } from '../src/lib/shortlinks.ts';

test('csv parser handles quotes, escaped quotes, embedded commas and CRLF', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x,1","say ""hi"""\r\n'), [['a', 'b'], ['x,1', 'say "hi"']]);
  assert.deepEqual(parseCsv('a,b\nc,d'), [['a', 'b'], ['c', 'd']]);
});

test('targets: http(s) and site paths are accepted, everything else rejected', () => {
  assert.equal(normaliseTarget('https://github.com/silvaan'), 'https://github.com/silvaan');
  assert.equal(normaliseTarget('/posts/x?a=1#b'), '/posts/x?a=1#b');
  assert.equal(normaliseTarget('javascript:alert(1)'), null);
  assert.equal(normaliseTarget('//evil.com'), null);
  assert.equal(normaliseTarget('github.com'), null);
  assert.equal(normaliseTarget('https://a.com/</script>'), 'https://a.com/%3C/script%3E');
});

test('rows: blanks ignored, bad and duplicate rows skipped with a warning', () => {
  const warnings = [];
  const links = parseShortlinks(
    'Slug,URL\ngh,https://github.com/x\n,\nbad slug,https://a.com\nok,notaurl\ngh,https://dup.com\ncv,/cv.pdf\n',
    (m) => warnings.push(m),
  );
  assert.deepEqual(links, [
    { slug: 'gh', url: 'https://github.com/x' },
    { slug: 'cv', url: '/cv.pdf' },
  ]);
  assert.equal(warnings.length, 3);
});

test('missing header columns is fatal', () => {
  assert.throws(() => parseShortlinks('name,link\na,https://a.com'));
});
