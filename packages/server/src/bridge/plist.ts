// XML property lists, as spoken by Apple's USB service and the iPhone's
// lockdown service. Covers what those two send; binary plists are not needed.

export type PlistValue = string | number | boolean | Buffer | PlistValue[] | { [key: string]: PlistValue };

const HEADER =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n';

const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function encode(value: PlistValue): string {
  if (typeof value === 'string') return `<string>${escapeXml(value)}</string>`;
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>';
  if (typeof value === 'number') return Number.isInteger(value) ? `<integer>${value}</integer>` : `<real>${value}</real>`;
  if (Buffer.isBuffer(value)) return `<data>${value.toString('base64')}</data>`;
  if (Array.isArray(value)) return `<array>${value.map(encode).join('')}</array>`;
  const entries = Object.entries(value).map(([key, v]) => `<key>${escapeXml(key)}</key>${encode(v)}`);
  return `<dict>${entries.join('')}</dict>`;
}

export function encodePlist(value: PlistValue): Buffer {
  return Buffer.from(`${HEADER}<plist version="1.0">${encode(value)}</plist>\n`, 'utf8');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (match, hex?: string, dec?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? match;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/** Decodes an XML plist. Throws on anything malformed. */
export function decodePlist(data: Buffer): PlistValue {
  const xml = data.toString('utf8');
  const tag = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z]+)[^>]*?(\/?)>/g;

  /** The next element tag; `text` is what came before it. */
  const next = (): { name: string; close: boolean; empty: boolean; text: string } => {
    const from = tag.lastIndex;
    for (;;) {
      const m = tag.exec(xml);
      if (!m) throw new Error('Unexpected end of property list');
      if (m[2]) return { name: m[2], close: m[1] === '/', empty: m[3] === '/', text: xml.slice(from, m.index) };
    }
  };

  const textUntilClose = (name: string): string => {
    const end = next();
    if (!end.close || end.name !== name) throw new Error(`Malformed <${name}> in property list`);
    return unescapeXml(end.text);
  };

  const parse = (open: { name: string; close: boolean; empty: boolean }): PlistValue => {
    if (open.close) throw new Error(`Unexpected </${open.name}> in property list`);
    switch (open.name) {
      case 'true':
      case 'false':
        if (!open.empty) textUntilClose(open.name);
        return open.name === 'true';
      case 'string':
      case 'date':
        return open.empty ? '' : textUntilClose(open.name);
      case 'integer':
      case 'real': {
        const value = Number(open.empty ? Number.NaN : textUntilClose(open.name).trim());
        if (Number.isNaN(value)) throw new Error(`Malformed <${open.name}> in property list`);
        return value;
      }
      case 'data':
        return Buffer.from(open.empty ? '' : textUntilClose('data'), 'base64');
      case 'array': {
        const items: PlistValue[] = [];
        if (open.empty) return items;
        for (let t = next(); !(t.close && t.name === 'array'); t = next()) items.push(parse(t));
        return items;
      }
      case 'dict': {
        const dict = Object.create(null) as Record<string, PlistValue>;
        if (open.empty) return dict;
        for (let t = next(); !(t.close && t.name === 'dict'); t = next()) {
          if (t.name !== 'key' || t.close) throw new Error('Expected <key> in property list');
          const key = t.empty ? '' : textUntilClose('key');
          dict[key] = parse(next());
        }
        return dict;
      }
      default:
        throw new Error(`Unknown property list element <${open.name}>`);
    }
  };

  const root = next();
  return parse(root.name === 'plist' ? next() : root);
}

/** The value as a dictionary, or an empty one. */
export function asDict(value: PlistValue | undefined): Record<string, PlistValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value) ? value : {};
}
