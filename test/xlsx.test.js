import assert from 'node:assert/strict';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { buildWorkbook, parseConnectedOn, previewRow, profileLink } from '../src/xlsx.js';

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
  assert.equal(parseConnectedOn('03 Foo 2009'), null);
  assert.equal(parseConnectedOn(''), null);
});

test('previewRow keeps only the preview fields, trimmed', () => {
  const row = { 'First Name': ' Ada ', 'Last Name': 'Lovelace', Company: 'Engines', Position: ' Analyst', 'Connected On': '28 Nov 2026', URL: 'https://www.linkedin.com/in/ada', 'Email Address': 'ada@example.com' };
  assert.deepEqual(previewRow(row), { firstName: 'Ada', lastName: 'Lovelace', company: 'Engines', position: 'Analyst', connectedOn: '2026-11-28' });
  assert.deepEqual(previewRow({ 'Connected On': 'last year' }), { firstName: '', lastName: '', company: '', position: '', connectedOn: 'last year' });
  assert.deepEqual(previewRow(null), { firstName: '', lastName: '', company: '', position: '', connectedOn: '' });
});

test('buildWorkbook writes one sheet with the connection columns', async () => {
  const rows = [
    { 'First Name': 'Ada', 'Last Name': 'Lovelace', Company: 'Engines', Position: ' Analyst', 'Connected On': '28 Nov 2026', URL: 'https://www.linkedin.com/in/ada', 'Email Address': '' },
    { 'First Name': 'Eve', 'Last Name': 'Example', Company: null, Position: 42, 'Connected On': 'unknown', URL: 'https://evil.example/in/eve', 'Email Address': 'eve@example.com' },
  ];
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook(rows));
  assert.deepEqual(wb.worksheets.map((ws) => ws.name), ['Connections']);
  const ws = wb.getWorksheet('Connections');
  assert.deepEqual(ws.getRow(1).values.slice(1), ['First Name', 'Last Name', 'Company', 'Position', 'Connected On', 'Email Address', 'URL']);
  assert.equal(ws.rowCount, 3);
  assert.equal(ws.getRow(2).getCell(4).value, 'Analyst');
  assert.deepEqual(ws.getRow(2).getCell(5).value, new Date(Date.UTC(2026, 10, 28)));
  assert.equal(ws.getRow(2).getCell(5).numFmt, 'yyyy-mm-dd');
  assert.deepEqual(ws.getRow(2).getCell(7).value, { text: 'https://www.linkedin.com/in/ada', hyperlink: 'https://www.linkedin.com/in/ada' });
  assert.equal(ws.getRow(3).getCell(3).value, '', 'missing company stays empty');
  assert.equal(ws.getRow(3).getCell(4).value, '42');
  assert.equal(ws.getRow(3).getCell(5).value, 'unknown', 'unparseable date stays text');
  assert.equal(ws.getRow(3).getCell(7).value, 'https://evil.example/in/eve', 'non-LinkedIn URL is not a link');
});

test('buildWorkbook handles an empty list', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook([]));
  assert.equal(wb.getWorksheet('Connections').rowCount, 1);
});
