// Turns WebDriverAgent's element tree into the text Mirroir's describe_screen
// returns (read by mcp/parsers.ts): one line per text with its centre in
// points. On the Mac the text comes from OCR; here it is what iOS itself
// reports, so it also names buttons that show only a symbol.
//
// iOS decides what is visible by asking what is in front, and gets it wrong
// where an app has a floating toolbar (iOS 27, seen in Settings): the toolbar
// is a see-through element over the whole screen, and everything under it is
// reported as hidden. In such a window, positions decide instead.

import { oneLine, type ScreenSize, type SourceNode } from './screen-reader.js';

interface Item {
  label: string;
  x: number;
  y: number;
}

/** Never text by themselves: their labels name the app or a whole region. */
const CONTAINERS = new Set(['Application', 'Window', 'ScrollView', 'Table', 'CollectionView', 'WebView', 'Keyboard', 'Toolbar']);
const TEXT_INPUTS = new Set(['TextField', 'SecureTextField', 'TextView', 'SearchField']);
/** What is listed although iOS calls it hidden, in a window with a see-through toolbar. */
const RECOVERABLE = new Set(['StaticText', 'Button', 'Link', 'Switch', 'Toggle', 'Cell', 'Image', 'Icon', ...TEXT_INPUTS]);
const SCROLLERS = new Set(['ScrollView', 'Table', 'CollectionView']);
const ICON_TYPES = new Set(['Button', 'Link', 'Icon']);
const MAX_LABEL_LENGTH = 400;
const MAX_DEPTH = 200;

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? oneLine(String(value)).slice(0, MAX_LABEL_LENGTH) : '');
const words = (label: string): string[] => label.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const typeOf = (node: SourceNode): string => String(node.type ?? '').replace(/^XCUIElementType/, '');
const isVisible = (node: SourceNode): boolean => node.isVisible === '1' || node.isVisible === 1 || node.isVisible === true;
const childrenOf = (node: SourceNode): SourceNode[] => (Array.isArray(node.children) ? (node.children as SourceNode[]).filter((c) => c && typeof c === 'object') : []);
const contains = (r: Rect, x: number, y: number): boolean => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

function* walk(node: SourceNode, depth = 0): Generator<SourceNode> {
  yield node;
  if (depth < MAX_DEPTH) for (const child of childrenOf(node)) yield* walk(child, depth + 1);
}

function rectOf(node: SourceNode): Rect | null {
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

  const covers = (r: Rect | null) => r !== null && r.x <= 0 && r.y <= 0 && r.x + r.width >= size.width && r.y + r.height >= size.height;
  const hasSeeThroughToolbar = (window: SourceNode) => isVisible(window) && [...walk(window)].some((n) => typeOf(n) === 'Toolbar' && isVisible(n) && covers(rectOf(n)));
  /** What really is in front of the recovered texts: the keyboard, and visible buttons and fields. */
  let inFront: Rect[] | null = null;
  const isCovered = (x: number, y: number): boolean => {
    inFront ??= [...walk(root)].flatMap((n) => {
      const type = typeOf(n);
      const rect = isVisible(n) && (type === 'Keyboard' || type === 'Button' || TEXT_INPUTS.has(type)) ? rectOf(n) : null;
      if (!rect || covers(rect)) return [];
      // Below the keyboard's frame is still keyboard, down to the edge of the screen.
      return [type === 'Keyboard' ? { x: 0, y: rect.y, width: size.width, height: size.height - rect.y } : rect];
    });
    return inFront.some((r) => contains(r, x, y));
  };

  /** Collects the subtree and returns the words found in it. `clips` is null while iOS's own answer is used. */
  const visit = (node: SourceNode, depth: number, outerClips: Rect[] | null): Set<string> => {
    const found = new Set<string>();
    const type = typeOf(node);
    const rect = rectOf(node);
    let clips = outerClips;
    if (type === 'Window') clips = hasSeeThroughToolbar(node) ? [] : null;
    else if (clips && rect && SCROLLERS.has(type)) clips = [...clips, rect];
    if (depth < MAX_DEPTH) for (const child of childrenOf(node)) for (const w of visit(child, depth + 1, clips)) found.add(w);

    const visible = isVisible(node);
    if ((!visible && !(clips && RECOVERABLE.has(type))) || !rect || CONTAINERS.has(type)) return found;
    // The centre of the part that is on screen.
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(size.width, rect.x + rect.width);
    const bottom = Math.min(size.height, rect.y + rect.height);
    if (right <= left || bottom <= top) return found;
    const x = Math.trunc((left + right) / 2);
    const y = Math.trunc((top + bottom) / 2);
    if (!visible && (isCovered(x, y) || !clips?.every((r) => contains(r, x, y)))) return found;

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
  visit(root, 0, null);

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
