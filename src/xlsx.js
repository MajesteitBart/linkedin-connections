import ExcelJS from 'exceljs';

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

// LinkedIn sends "Connected On" as text, e.g. "28 Nov 2026".
export function parseConnectedOn(value) {
  const m = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/.exec(String(value ?? '').trim());
  if (!m || !(m[2] in MONTHS)) return null;
  return new Date(Date.UTC(Number(m[3]), MONTHS[m[2]], Number(m[1])));
}

const text = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v));

// Returns a normalized LinkedIn profile URL, or null for anything else.
export function profileLink(value) {
  try {
    const url = new URL(value);
    // URL.origin leaves out credentials, so check them separately.
    if (url.username || url.password) return null;
    if (url.origin === 'https://www.linkedin.com' && /^\/in\/[^/]+\/?$/.test(url.pathname)) return url.href;
  } catch {
    // not a URL
  }
  return null;
}

// The fields the connections page previews. URL and email stay in the Excel file only.
export function previewRow(r) {
  const connectedOn = parseConnectedOn(r?.['Connected On']);
  return {
    firstName: text(r?.['First Name']),
    lastName: text(r?.['Last Name']),
    company: text(r?.['Company']),
    position: text(r?.['Position']),
    connectedOn: connectedOn ? connectedOn.toISOString().slice(0, 10) : text(r?.['Connected On']),
  };
}

// rows: LinkedIn CONNECTIONS snapshot rows. Returns the .xlsx file as a Buffer, built in memory.
export async function buildWorkbook(rows) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet('Connections', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: 'First Name', key: 'first', width: 18 },
    { header: 'Last Name', key: 'last', width: 22 },
    { header: 'Company', key: 'company', width: 32 },
    { header: 'Position', key: 'position', width: 45 },
    { header: 'Connected On', key: 'connectedOn', width: 14, style: { numFmt: 'yyyy-mm-dd' } },
    { header: 'Email Address', key: 'email', width: 32 },
    { header: 'URL', key: 'url', width: 55 },
  ];
  ws.getRow(1).font = { bold: true };

  for (const r of rows) {
    const url = text(r['URL']);
    const link = profileLink(url);
    ws.addRow({
      first: text(r['First Name']),
      last: text(r['Last Name']),
      company: text(r['Company']),
      position: text(r['Position']),
      connectedOn: parseConnectedOn(r['Connected On']) ?? text(r['Connected On']),
      email: text(r['Email Address']),
      // Only link to LinkedIn profiles; anything else stays plain text.
      url: link ? { text: url, hyperlink: link } : url,
    });
  }
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}
