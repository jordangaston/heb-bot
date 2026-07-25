/**
 * Compact-DOM extractor, following AutoApply's hybrid-HTML pattern: stamp
 * every interactive element with a stable id (`data-jx-id`), return compact
 * HTML for the LLM plus a sidecar mapping ids to selectors for the executor.
 *
 * Where AutoApply's extractor is form-shaped (fields, labels, validation),
 * this one is shop-shaped: interactive elements carry the text of their
 * closest card/tile ancestor so a bare "Add to cart" button reads as
 * "Add to cart — H-E-B Whole Milk, $3.42".
 */
import type { Page } from 'playwright-core';
import type { ElementMetadata, Observation } from './types.js';

const MAX_ELEMENTS = 150;
const MAX_TEXT_CHARS = 4000;

interface RawElement {
  id: string;
  tag: 'button' | 'link' | 'input';
  label: string;
  context: string;
  value: string;
  placeholder: string;
}

interface RawExtraction {
  url: string;
  title: string;
  text: string;
  elements: RawElement[];
}

export async function observePage(page: Page): Promise<Observation> {
  const raw = await page.evaluate(extractInPage, { MAX_ELEMENTS, MAX_TEXT_CHARS });
  const sidecar: ElementMetadata[] = raw.elements.map((el) => ({
    id: el.id,
    selector: `[data-jx-id="${el.id}"]`,
  }));
  return { sidecar, html: renderHtml(raw) };
}

function renderHtml(raw: RawExtraction): string {
  const lines: string[] = [];
  lines.push(`<page url="${raw.url}" title="${escapeAttr(raw.title)}">`);
  lines.push('<text>');
  lines.push(raw.text);
  lines.push('</text>');
  lines.push('<interactive>');
  for (const el of raw.elements) {
    if (el.tag === 'input') {
      lines.push(
        `<input id="${el.id}" placeholder="${escapeAttr(el.placeholder)}" value="${escapeAttr(el.value)}"/>`,
      );
    } else {
      const label = el.context && el.context !== el.label ? `${el.label} — ${el.context}` : el.label;
      lines.push(`<${el.tag} id="${el.id}">${escapeText(label)}</${el.tag}>`);
    }
  }
  lines.push('</interactive>');
  lines.push('</page>');
  return lines.join('\n');
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

/**
 * Runs inside the page. Must stay self-contained: no closures over module
 * scope, only the args parameter.
 */
function extractInPage(args: { MAX_ELEMENTS: number; MAX_TEXT_CHARS: number }): RawExtraction {
  // tsx/esbuild `keepNames` wraps inner functions in a `__name(...)` helper
  // that doesn't exist in the page. Shim it before any inner function defines.
  (globalThis as unknown as { __name?: unknown }).__name ??= (fn: unknown) => fn;
  const { MAX_ELEMENTS, MAX_TEXT_CHARS } = args;

  function isVisible(el: Element): boolean {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function clean(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim();
  }

  function labelFor(el: Element): string {
    return (
      clean(el.getAttribute('aria-label')) ||
      clean((el as HTMLElement).innerText).slice(0, 80) ||
      clean(el.getAttribute('title'))
    );
  }

  /** Text of the closest card-ish ancestor, so tile buttons carry product context. */
  function contextFor(el: Element): string {
    const card = el.closest('li, article, [class*="card" i], [class*="tile" i], [data-qa]');
    if (!card || card.contains(document.body)) return '';
    const text = clean((card as HTMLElement).innerText);
    return text.length > 10 && text.length < 400 ? text.slice(0, 160) : '';
  }

  const elements: RawElement[] = [];
  let inputCount = 0;
  let buttonCount = 0;

  const interactive = document.querySelectorAll(
    'button, a[href], [role="button"], input:not([type="hidden"]), textarea, select',
  );
  for (const el of Array.from(interactive)) {
    if (elements.length >= MAX_ELEMENTS) break;
    if (!isVisible(el)) continue;

    const tagName = el.tagName.toLowerCase();
    const isInput = tagName === 'input' || tagName === 'textarea' || tagName === 'select';
    const id = isInput ? `e${++inputCount}` : `b${++buttonCount}`;
    el.setAttribute('data-jx-id', id);

    if (isInput) {
      const input = el as HTMLInputElement;
      // Never surface a password field's value to the LLM context.
      const value = input.type === 'password' ? (input.value ? '••••' : '') : clean(input.value);
      elements.push({
        id,
        tag: 'input',
        label: '',
        context: '',
        value,
        placeholder: clean(input.placeholder || el.getAttribute('aria-label')),
      });
    } else {
      const label = labelFor(el);
      if (!label) continue; // unlabeled icon buttons are unactionable for the LLM
      elements.push({
        id,
        tag: tagName === 'a' ? 'link' : 'button',
        label,
        context: contextFor(el),
        value: '',
        placeholder: '',
      });
    }
  }

  const main = document.querySelector('main') ?? document.body;
  const text = clean((main as HTMLElement).innerText).slice(0, MAX_TEXT_CHARS);

  return { url: location.href, title: document.title, text, elements };
}
