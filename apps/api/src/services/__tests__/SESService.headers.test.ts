import {simpleParser} from 'mailparser';
import {describe, expect, it} from 'vitest';

import {buildRawMessage} from '../../utils/mime.js';

const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/** The header section of a raw message: everything before the first blank line. */
function headerSection(mime: string) {
  return mime.slice(0, mime.indexOf('\n\n'));
}

function addresses(field: Awaited<ReturnType<typeof simpleParser>>['to']) {
  return (Array.isArray(field) ? field : [field]).flatMap(address => address?.value ?? []);
}

describe('SES raw email headers', () => {
  it('encodes a subject and display names that are not ASCII, so clients read them back', async () => {
    const mime = buildRawMessage({
      from: {name: 'Café Crème', email: 'hello@acme.test'},
      to: {name: 'Jürgen Müller', email: 'jurgen@example.com'},
      subject: 'Grüße aus München 🎉 — Ihre Bestellung',
      html: '<p>Hallo</p>',
      headers: {'X-Campaign-Label': 'Frühling'},
    });

    // RFC 5322 headers are ASCII.
    expect(headerSection(mime)).toMatch(/^[\x20-\x7e\n]*$/);

    const parsed = await simpleParser(mime);
    expect(parsed.subject).toBe('Grüße aus München 🎉 — Ihre Bestellung');
    expect(addresses(parsed.from)).toEqual([{address: 'hello@acme.test', name: 'Café Crème'}]);
    expect(addresses(parsed.to)).toEqual([{address: 'jurgen@example.com', name: 'Jürgen Müller'}]);
    // mailparser decodes only the headers it knows; the value is the encoded word for `Frühling`.
    expect(parsed.headers.get('x-campaign-label')).toBe('=?UTF-8?Q?Fr=C3=BChling?=');
  });

  it('rejects line breaks in addresses, structured headers or attachment content types', () => {
    const message = {
      from: {name: 'Acme', email: 'hello@acme.test'},
      to: {email: 'ada@example.com'},
      subject: 'Hello',
      html: '<p>Hi</p>',
    };
    for (const unsafe of [
      {from: {email: 'hello@acme.test\r\nBcc: other@example.com'}},
      {to: {email: 'ada@example.com\nX-Injected: to'}},
      {reply: 'a@example.com\nX-Injected: reply'},
      {headers: {'List-Unsubscribe': '<https://acme.test/u>\r\nBcc: a@example.com'}},
      {attachments: [{filename: 'a', content: 'QQ==', contentType: 'text/plain\r\nX-Injected: 1'}]},
    ]) {
      expect(() => buildRawMessage({...message, ...unsafe})).toThrow('line breaks');
    }
  });

  it('names attachments that are not ASCII, so clients show their names', async () => {
    const mime = buildRawMessage({
      from: {name: 'Acme', email: 'billing@acme.test'},
      to: {email: 'ada@example.com'},
      subject: 'Files',
      html: '<p>Files <img src="cid:logo"></p>',
      attachments: [
        {filename: 'Rechnung März.pdf', content: 'SGVsbG8=', contentType: 'application/pdf'},
        {
          filename: 'Logo €.png',
          content: PIXEL_PNG,
          contentType: 'image/png',
          contentId: 'logo',
          disposition: 'inline',
        },
      ],
    });

    const parsed = await simpleParser(mime);
    expect(parsed.attachments.map(attachment => attachment.filename).sort()).toEqual([
      'Logo €.png',
      'Rechnung März.pdf',
    ]);
  });

  it('keeps every line within 78 characters for long names that are not ASCII', async () => {
    const name = '株式会社サンプル東京本社'.repeat(16);
    const filename = `${'請求書'.repeat(83)}.pdf`;
    const mime = buildRawMessage({
      from: {name, email: 'billing@acme.test'},
      to: {name, email: 'ada@example.com'},
      subject: `${'請求書'.repeat(40)} 🎉`,
      html: '<p>Anbei</p>',
      attachments: [{filename, content: 'SGVsbG8=', contentType: 'application/pdf'}],
    });

    // RFC 5322 caps lines at 998 characters and asks for 78; a relay may otherwise refold them.
    for (const line of mime.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(78);
    }
    // RFC 2047: a line that holds encoded words is at most 76 characters.
    for (const line of mime.split('\n').filter(line => line.includes('=?'))) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    const parsed = await simpleParser(mime);
    expect(addresses(parsed.from)).toEqual([{address: 'billing@acme.test', name}]);
    expect(addresses(parsed.to)).toEqual([{address: 'ada@example.com', name}]);
    expect(parsed.attachments.map(attachment => attachment.filename)).toEqual([filename]);
  });

  it('keeps the lines of an x- header with a long name within 76 characters', async () => {
    const recipient = {email: 'recipient@example.com', name: '株式会社サンプル'};
    const name = 'x-campaign-description-for-the-quarterly-report-of-the-company';
    const mime = buildRawMessage({
      from: {name: 'Acme', email: 'hello@acme.test'},
      to: recipient,
      subject: 'Hello',
      html: '<p>Hi</p>',
      headers: {[name]: 'Grüße aus München'},
    });

    const lines = headerSection(mime).split('\n');
    const start = lines.findIndex(line => line.startsWith(`${name}:`));
    const end = lines.findIndex((line, index) => index > start && !line.startsWith(' '));
    for (const line of lines.slice(start, end)) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    const parsed = await simpleParser(mime);
    expect(addresses(parsed.to)).toEqual([{address: recipient.email, name: recipient.name}]);
    expect(parsed.headers.get(name)).toMatch(/^=\?UTF-8\?Q\?/);
  });

  it('names attachments whose names mix scripts or hold a lone surrogate', async () => {
    const mixed = `${'Rechnung-März-'.repeat(8)}.pdf`;
    const cut = `Bericht ${String.fromCharCode(0xd83d)}.pdf`;
    const mime = buildRawMessage({
      from: {name: 'Acme', email: 'billing@acme.test'},
      to: {email: 'ada@example.com'},
      subject: 'Files',
      html: '<p>Files</p>',
      attachments: [
        {filename: mixed, content: 'SGVsbG8=', contentType: 'application/pdf'},
        {filename: cut, content: 'SGVsbG8=', contentType: 'application/pdf'},
      ],
    });

    for (const line of mime.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(78);
    }
    const parsed = await simpleParser(mime);
    expect(parsed.attachments.map(attachment => attachment.filename)).toEqual([mixed, 'Bericht �.pdf']);
  });

  it('refuses invalid header names', () => {
    for (const name of ['X-Two Words', 'X-Colon:', 'X-Ümlaut']) {
      expect(() =>
        buildRawMessage({
          from: {email: 'hello@acme.test'},
          to: {email: 'ada@example.com'},
          subject: 'Hi',
          html: 'Test',
          headers: {[name]: 'invalid'},
        }),
      ).toThrow('invalid characters');
    }
  });

  it('writes headers other than X- headers as they are, so their structure stays readable', async () => {
    const mime = buildRawMessage({
      from: {name: 'Acme', email: 'hello@acme.test'},
      to: {email: 'ada@example.com'},
      subject: 'Hello',
      html: '<p>Hi</p>',
      headers: {'Cc': 'Jürgen Müller <jurgen@example.com>', 'X-Label': 'Frühling'},
    });

    expect(headerSection(mime)).toContain('\nCc: Jürgen Müller <jurgen@example.com>\n');
    const parsed = await simpleParser(mime);
    expect(addresses(parsed.cc)).toEqual([{address: 'jurgen@example.com', name: 'Jürgen Müller'}]);
    expect(parsed.headers.get('x-label')).toBe('=?UTF-8?Q?Fr=C3=BChling?=');
  });

  it('quotes an ASCII display name with special characters', () => {
    const mime = buildRawMessage({
      from: {name: 'Acme Inc.', email: 'hello@acme.test'},
      to: {email: 'ada@example.com'},
      subject: 'Hello',
      html: '<p>Hi</p>',
    });

    expect(mime.split('\n')[0]).toBe('From: "Acme Inc." <hello@acme.test>');
  });

  it('keeps a Content-ID taken from a file name within its angle brackets', () => {
    const mime = buildRawMessage({
      from: {name: 'Acme', email: 'hello@acme.test'},
      to: {email: 'ada@example.com'},
      subject: 'Logo',
      html: '<p><img src="cid:logo1.png"></p>',
      attachments: [{filename: 'logo<1>.png', content: PIXEL_PNG, contentType: 'image/png', disposition: 'inline'}],
    });

    expect(mime).toContain('\nContent-ID: <logo1.png>\n');
  });
});
