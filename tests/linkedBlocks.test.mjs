import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gql-')), 'rh.mjs');
await build({ entryPoints: ['src/lib/requestHeaders.ts'], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
const { withLinkedBlocksExpanded, sectionContent, buildIntrospectionRequestParts } = await import(pathToFileURL(out).href);

const authNode = {
  type: 'auth', attrs: { authType: 'bearer' },
  content: [{ type: 'table', content: [{ type: 'tableRow', content: [
    { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'token' }] }] },
    { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '{{TOKEN}}' }] }] },
  ] }] }],
};
const doc = [
  { type: 'gqlquery', attrs: { uid: 'q1' } },
  { type: 'linkedBlock', attrs: { uid: 'l1', blockUid: 'a1', originalFile: '_blocks/Blocks.void' } },
];
const expand = async (d) => ({ ...d, content: d.content.map((n) => (n.type === 'linkedBlock' ? authNode : n)) });
const ident = async (t) => t;
const NOWAIT = { delayMs: 0 };

test('imported Auth block is sent on introspection', async () => {
  const nodes = await withLinkedBlocksExpanded(doc, expand, NOWAIT);
  const { headers } = await buildIntrospectionRequestParts(sectionContent(nodes, 'q1'), ident);
  assert.ok(headers.some((h) => h.key === 'Authorization' && h.value === 'Bearer {{TOKEN}}'));
});

test('without expansion the imported Auth is missed (the bug)', async () => {
  const { headers } = await buildIntrospectionRequestParts(sectionContent(doc, 'q1'), ident);
  assert.equal(headers.some((h) => h.key === 'Authorization'), false);
});

test('falls back to the raw document if expansion throws or is missing', async () => {
  assert.deepEqual(await withLinkedBlocksExpanded(doc, async () => { throw new Error('x'); }, NOWAIT), doc);
  assert.deepEqual(await withLinkedBlocksExpanded(doc, undefined), doc);
});

test('does not call expand when there are no linked blocks', async () => {
  let called = false;
  await withLinkedBlocksExpanded([authNode], async () => { called = true; return {}; });
  assert.equal(called, false);
});

// ---------- wider coverage: every auth type, headers, cookies, sections ----------
const cell = (t) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: t ? [{ type: 'text', text: t }] : [] }] });
const row = (k, v, disabled = false) => ({ type: 'tableRow', attrs: { disabled }, content: [cell(k), cell(v)] });
const table = (rows) => ({ type: 'table', content: rows.map(([k, v, d]) => row(k, v, d)) });
const authBlock = (authType, rows, attrs = {}) => ({ type: 'auth', attrs: { authType, ...attrs }, content: [table(rows)] });
const hdrBlock = (rows) => ({ type: 'headers-table', content: [table(rows)] });
const cookieBlock = (rows) => ({ type: 'cookies-table', content: [table(rows)] });
const link = (uid) => ({ type: 'linkedBlock', attrs: { uid: 'l-' + uid, blockUid: uid, originalFile: '/_blocks/B.void' } });
const q = (uid = 'q1') => ({ type: 'gqlquery', attrs: { uid } });
const sep = () => ({ type: 'request-separator' });

// Resolver backed by a map of blockUid -> node, like the app's expandLinkedBlocksInDoc.
const makeExpand = (blocks, calls = []) => async (d, opts) => {
  calls.push(opts);
  return { ...d, content: d.content.map((n) => (n.type === 'linkedBlock' && blocks[n.attrs.blockUid] ? blocks[n.attrs.blockUid] : n)) };
};
const run = async (nodes, blocks = {}, uid = 'q1') => {
  const expanded = await withLinkedBlocksExpanded(nodes, makeExpand(blocks), NOWAIT);
  return buildIntrospectionRequestParts(sectionContent(expanded, uid), ident);
};
const hdr = (r, k) => r.headers.find((h) => h.key.toLowerCase() === k.toLowerCase())?.value;

const authCases = [
  ['bearer', [['token', 'T']], (r) => assert.equal(hdr(r, 'authorization'), 'Bearer T')],
  ['basic', [['username', 'u'], ['password', 'p']], (r) => assert.equal(hdr(r, 'authorization'), 'Basic ' + btoa('u:p'))],
  ['apiKey', [['key', 'X-Api-Key'], ['value', 'k1'], ['add_to', 'header']], (r) => assert.equal(hdr(r, 'x-api-key'), 'k1')],
  ['apiKey', [['key', 'api_key'], ['value', 'k2'], ['add_to', 'query']], (r) => assert.deepEqual(r.queryParams.map((p) => [p.key, p.value]), [['api_key', 'k2']])],
  ['oauth1', [['consumer_key', 'ck'], ['consumer_secret', 'cs'], ['access_token', 'at'], ['token_secret', 'ts']], (r) => assert.match(hdr(r, 'authorization'), /^OAuth .*oauth_consumer_key="ck".*oauth_token="at"/)],
  ['digest', [['username', 'u'], ['password', 'p']], (r) => assert.equal(r.auth?.type, 'digest-auth')],
  ['ntlm', [['username', 'u'], ['password', 'p']], (r) => assert.equal(r.auth?.type, 'ntlm')],
  ['awsSignature', [['access_key', 'a'], ['secret_key', 's']], (r) => assert.equal(r.auth?.type, 'aws-signature')],
  ['hawk', [['id', 'i']], (r) => assert.equal(r.auth?.type, 'hawk')],
];
for (const [type, rows, check] of authCases) {
  test(`${type}: inline and imported give the same result`, async () => {
    const inline = await run([authBlock(type, rows), q()]);
    const imported = await run([link('A'), q()], { A: authBlock(type, rows) });
    check(inline);
    check(imported);
  });
}

test('oauth2 imported: token placeholder goes in the header', async () => {
  const oauth2 = authBlock('oauth2', [], { oauth2Config: JSON.stringify({ variablePrefix: 'gh' }) });
  const r = await run([link('A'), q()], { A: oauth2 });
  assert.equal(hdr(r, 'authorization'), 'Bearer {{process.gh_access_token}}');
});

test('auth type inherit / none from an imported block sends nothing', async () => {
  for (const t of ['inherit', 'none']) {
    const r = await run([link('A'), q()], { A: authBlock(t, [['token', 'T']]) });
    assert.equal(hdr(r, 'authorization'), undefined);
  }
});

test('imported headers block adds its headers; disabled rows are skipped', async () => {
  const r = await run([link('H'), q()], { H: hdrBlock([['Accept', 'application/json'], ['X-Off', 'no', true], ['X-On', 'yes']]) });
  assert.equal(hdr(r, 'accept'), 'application/json');
  assert.equal(hdr(r, 'x-on'), 'yes');
  assert.equal(hdr(r, 'x-off'), undefined);
});

test('imported cookies block becomes a Cookie header', async () => {
  const r = await run([link('C'), q()], { C: cookieBlock([['a', '1'], ['b', '2']]) });
  assert.equal(hdr(r, 'cookie'), 'a=1; b=2');
});

test('auth + headers + cookies imported together, plus inline ones', async () => {
  const r = await run(
    [link('A'), link('H'), cookieBlock([['inline', 'c']]), q()],
    { A: authBlock('bearer', [['token', 'T']]), H: hdrBlock([['X-Imp', '1']]) },
  );
  assert.equal(hdr(r, 'authorization'), 'Bearer T');
  assert.equal(hdr(r, 'x-imp'), '1');
  assert.equal(hdr(r, 'cookie'), 'inline=c');
});

test('imported block placed after the query still counts', async () => {
  const r = await run([q(), link('A')], { A: authBlock('bearer', [['token', 'T']]) });
  assert.equal(hdr(r, 'authorization'), 'Bearer T');
});

test('imported headers override Content-Type like an inline one', async () => {
  const r = await run([link('H'), q()], { H: hdrBlock([['Content-Type', 'application/graphql']]) });
  assert.equal(hdr(r, 'content-type'), 'application/graphql');
  assert.equal(r.headers.filter((h) => h.key.toLowerCase() === 'content-type').length, 1);
});

test('sections: an import in another request does not leak', async () => {
  const nodes = [link('A'), q('qA'), sep(), q('qB'), sep(), link('H'), q('qC')];
  const blocks = { A: authBlock('bearer', [['token', 'TA']]), H: hdrBlock([['X-C', 'c']]) };
  const a = await run(nodes, blocks, 'qA');
  const b = await run(nodes, blocks, 'qB');
  const c = await run(nodes, blocks, 'qC');
  assert.equal(hdr(a, 'authorization'), 'Bearer TA');
  assert.equal(hdr(a, 'x-c'), undefined);
  assert.equal(hdr(b, 'authorization'), undefined);
  assert.equal(hdr(b, 'x-c'), undefined);
  assert.equal(hdr(c, 'authorization'), undefined);
  assert.equal(hdr(c, 'x-c'), 'c');
});

test('an import that cannot be resolved is ignored, the rest still applies', async () => {
  const r = await run([link('MISSING'), hdrBlock([['X-In', 'v']]), q()], {});
  assert.equal(hdr(r, 'x-in'), 'v');
  assert.equal(hdr(r, 'authorization'), undefined);
});

test('expansion is forced to re-read from disk', async () => {
  const calls = [];
  await withLinkedBlocksExpanded([link('A'), q()], makeExpand({ A: authBlock('bearer', [['token', 'T']]) }, calls), NOWAIT);
  assert.deepEqual(calls, [{ forceRefresh: true }]);
});

test('malformed expand results fall back to the original nodes', async () => {
  const nodes = [link('A'), q()];
  for (const bad of [null, undefined, {}, { content: 'x' }, 42]) {
    assert.deepEqual(await withLinkedBlocksExpanded(nodes, async () => bad, NOWAIT), nodes);
  }
});

test('empty / undefined input', async () => {
  assert.deepEqual(await withLinkedBlocksExpanded(undefined, expand, NOWAIT), []);
  assert.deepEqual(await withLinkedBlocksExpanded([], expand, NOWAIT), []);
});

test('the input document is not mutated', async () => {
  const nodes = [link('A'), q()];
  const copy = JSON.parse(JSON.stringify(nodes));
  await run(nodes, { A: authBlock('bearer', [['token', 'T']]) });
  assert.deepEqual(nodes, copy);
});

test('startup: imports not resolvable at first are picked up on a retry', async () => {
  let n = 0;
  const flaky = async (d) => (++n < 3 ? d : makeExpand({ A: authBlock('bearer', [['token', 'T']]) })(d));
  const nodes = await withLinkedBlocksExpanded([link('A'), q()], flaky, NOWAIT);
  assert.equal(n, 3);
  const r = await buildIntrospectionRequestParts(sectionContent(nodes, 'q1'), ident);
  assert.equal(hdr(r, 'authorization'), 'Bearer T');
});

test('startup: a first-attempt throw is retried too', async () => {
  let n = 0;
  const flaky = async (d) => { if (++n === 1) throw new Error('no project yet'); return makeExpand({ A: authBlock('bearer', [['token', 'T']]) })(d); };
  const nodes = await withLinkedBlocksExpanded([link('A'), q()], flaky, NOWAIT);
  assert.ok(nodes.some((x) => x.type === 'auth'));
});

test('a link that never resolves gives up after the retries, keeping the doc', async () => {
  let n = 0;
  const never = async (d) => { n++; return d; };
  const nodes = await withLinkedBlocksExpanded([link('A'), q()], never, { retries: 3, delayMs: 0 });
  assert.equal(n, 4);
  assert.ok(nodes.some((x) => x.type === 'linkedBlock'));
});

test('resolved on the first try means no retry and no waiting', async () => {
  let n = 0;
  const ok = async (d) => { n++; return makeExpand({ A: authBlock('bearer', [['token', 'T']]) })(d); };
  const t0 = Date.now();
  await withLinkedBlocksExpanded([link('A'), q()], ok);
  assert.equal(n, 1);
  assert.ok(Date.now() - t0 < 200);
});
