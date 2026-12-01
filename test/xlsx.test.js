import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConnectedOn, profileLink } from '../src/xlsx.js';

test('profileLink only accepts normalized LinkedIn profile URLs', () => {
  assert.equal(profileLink('https://www.linkedin.com/in/ada-example'), 'https://www.linkedin.com/in/ada-example');
  assert.equal(profileLink('https://www.linkedin.com/in/ada-example/'), 'https://www.linkedin.com/in/ada-example/');
  assert.equal(profileLink('https://www.linkedin.com/in/../'), null);
  assert.equal(profileLink('https://www.linkedin.com/in/%2e%2e/feed'), null);
  assert.equal(profileLink('https://www.linkedin.com.evil.example/in/ada'), null);
  assert.equal(profileLink('http://www.linkedin.com/in/ada'), null);
  assert.equal(profileLink('https://user:secret@www.linkedin.com/in/ada'), null);
  assert.equal(profileLink('https://user@www.linkedin.com/in/ada'), null);
  assert.equal(profileLink('javascript:alert(1)'), null);
  assert.equal(profileLink(''), null);
});

test('parseConnectedOn reads LinkedIn dates as UTC', () => {
  assert.equal(parseConnectedOn('03 Oct 2009').toISOString(), '2009-10-03T00:00:00.000Z');
  assert.equal(parseConnectedOn('3 Oct 2009').toISOString(), '2009-10-03T00:00:00.000Z');
  assert.equal(parseConnectedOn('Oct 3 2009'), null);
  assert.equal(parseConnectedOn(''), null);
});
