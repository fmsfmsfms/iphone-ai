// Turns WebDriverAgent's element tree into the text Mirroir's describe_screen
// returns (read by mcp/parsers.ts): one line per text with its centre in
// points. On the Mac the text comes from OCR; here it is what iOS itself
// reports, so it also names buttons that show only a symbol.

import { oneLine, type ScreenSize, type SourceNode } from './screen-reader.js';

interface Item {
  label: string;
  x: number;
  y: number;
}

/** Never text by themselves: their labels name the app or a whole region. */
const CONTAINERS = new Set(['Application', 'Window', 'ScrollView', 'Table', 'CollectionView', 'WebView', 'Keyboard']);
const TEXT_INPUTS = new Set(['TextField', 'SecureTextField', 'TextView', 'SearchField']);
const ICON_TYPES = new Set(['Button', 'Link', 'Icon']);
const MAX_LABEL_LENGTH = 400;
const MAX_DEPTH = 200;

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? oneLine(String(value)).slice(0, MAX_LABEL_LENGTH) : '');
const words = (label: string): string[] => label.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function rectOf(node: SourceNode): { x: number; y: number; width: number; height: number } | null {
  const r = node.rect as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== 'object') return null;
  const [x, y, width, height] = [Number(r.x), Number(r.y), Number(r.width), Number(r.height)] as const;
  return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** What a person would read on this element. */
function labelOf(type: string, node: SourceNode): string {
  const label = text(node.label);
  if (type === 'SecureTextField') return label || text(node.placeholderValue) || 'Password'; // never its value
  if (TEXT_INPUTS.has(type)) return text(node.value) || label || text(node.placeholderValue);
  if (type === 'Switch' || type === 'Toggle') {
    const state = text(node.value) === '1' ? 'On' : 'Off';
    return label ? `${label}: ${state}` : state;
  }
  return label;
}

export function describeSource(root: SourceNode, size: ScreenSize): string {
  const items: Item[] = [];
  const icons: { x: number; y: number; size: number }[] = [];

  /** Collects the subtree and returns the words found in it. */
  const visit = (node: SourceNode, depth: number): Set<string> => {
    const found = new Set<string>();
    const children = Array.isArray(node.children) && depth < MAX_DEPTH ? (node.children as SourceNode[]) : [];
    for (const child of children) if (child && typeof child === 'object') for (const w of visit(child, depth + 1)) found.add(w);

    const type = String(node.type ?? '').replace(/^XCUIElementType/, '');
    const rect = rectOf(node);
    const visible = node.isVisible === '1' || node.isVisible === 1 || node.isVisible === true;
    if (!visible || !rect || CONTAINERS.has(type)) return found;
    // The centre of the part that is on screen.
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(size.width, rect.x + rect.width);
    const bottom = Math.min(size.height, rect.y + rect.height);
    if (right <= left || bottom <= top) return found;
    const x = Math.trunc((left + right) / 2);
    const y = Math.trunc((top + bottom) / 2);

    const label = labelOf(type, node);
    if (label) {
      const own = words(label);
      // A row repeats the texts inside it; it is listed only if it says more.
      const repeats = found.size > 0 && own.every((w) => found.has(w));
      if (!repeats) items.push({ label, x, y });
      for (const w of own) found.add(w);
    } else if (ICON_TYPES.has(type) && found.size === 0) {
      icons.push({ x, y, size: Math.trunc(Math.min(right - left, bottom - top)) });
    }
    return found;
  };
  visit(root, 0);

  const seen = new Set<string>();
  const unique = items
    .filter((i) => {
      const key = `${i.label}@${i.x},${i.y}`;
      return seen.has(key) ? false : seen.add(key);
    })
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const lines = ['Screen elements (tap coordinates in points):'];
  if (unique.length === 0) lines.push('(no text detected)');
  for (const i of unique) lines.push(`- "${i.label}" at (${i.x}, ${i.y})`);
  if (icons.length > 0) {
    lines.push('', 'Unlabeled icons (estimated positions):');
    for (const i of icons.sort((a, b) => a.x - b.x || a.y - b.y)) lines.push(`- Icon at (${i.x}, ${i.y}), ~${i.size}x${i.size}pt`);
  }
  lines.push('', `_meta: source=accessibility element_count=${unique.length}`);
  return lines.join('\n');
}
