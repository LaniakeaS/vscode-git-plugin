const assert = require('node:assert/strict');
const { test } = require('node:test');
const { groupReferences, referenceWidth } = require('../media/references');

const local = { type: 'heads', name: 'main', upstream: 'refs/remotes/origin/main' };
const remote = { type: 'remotes', name: 'origin/main', id: local.upstream };
const tag = { type: 'tags', name: 'v0.5.9' };

test('compact references retain tags alongside a tracked branch', () => {
  const groups = groupReferences([local, remote, tag], 'main', { compactRefs: true, showTagNames: true });
  assert.deepEqual(groups, [{ name: 'origin & main', refs: [local, remote, tag] }]);
  assert.equal(groupReferences([tag], '', { compactRefs: true })[0].name, '');
  assert.equal(groupReferences([tag], '', { compactRefs: true, showTagNames: true })[0].name, tag.name);
});

test('expanded references group tags and keep the current branch first', () => {
  const current = { type: 'heads', name: 'topic' };
  const other = { type: 'tags', name: 'another' };
  const groups = groupReferences([local, current, remote, tag, other], 'topic', { showTagNames: true });
  assert.deepEqual(groups.map(group => group.name), ['topic', 'origin & main', tag.name]);
  assert.deepEqual(groups[2].refs, [tag, other]);
});

test('label width accounts for message length, alignment and compact mode', () => {
  assert.equal(referenceWidth(498, 510, { compactRefs: true }), 0);
  assert.equal(referenceWidth(498, 510, { compactRefs: true, refsLeft: true }), 166);
  assert.equal(referenceWidth(498, 510, {}), 418);
  assert.equal(referenceWidth(120, 150, {}), 60);
  assert.equal(referenceWidth(498, 30, {}), 468);
});
