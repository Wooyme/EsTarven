import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { TARVEN_STYLES_CSS } from '../src/ui/styles.ts';

const { JSDOM } = createRequire(import.meta.url)('jsdom');

test('story action styling hides native branch and all rating states, preserving copy and other rows', () => {
  // Mirrors MessageIconActions: Tooltip preserves its anchor, Slot entries are siblings.
  const dom = new JSDOM('<!doctype html><style></style><body></body>');
  const doc = dom.window.document;
  doc.querySelector('style').textContent = TARVEN_STYLES_CSS;
  const nativeIcons = ['copy-outline', 'check-outline', 'branch-outline',
    'like-outline', 'like-fill', 'dislike-outline', 'dislike-fill'];
  const rows = [
    { clock: 'end', tarven: true },
    { clock: 'end', tarven: false },
    { clock: 'start', tarven: false },
  ];
  for (const { clock, tarven } of rows) {
    const row = doc.createElement('div');
    row.dataset.clock = clock;
    row.innerHTML = nativeIcons.map(icon =>
      `<button data-action="${icon}"><svg data-icon="dsw-icon-${icon}-regular"></svg></button>`
    ).join('') + (tarven ? '<span class="tv-message-actions"><button class="tv-message-action"><svg></svg></button></span>' : '')
      + '<span><button data-usage>用量</button><span data-time>12:34</span></span>';
    doc.body.append(row);
    for (const icon of nativeIcons) {
      const button = row.querySelector(`[data-action="${icon}"]`);
      const hidden = tarven && icon !== 'copy-outline' && icon !== 'check-outline';
      assert.equal(dom.window.getComputedStyle(button).display === 'none', hidden, `${clock}/${tarven}/${icon}`);
    }
    for (const selector of ['[data-time]', '[data-usage]', ...(tarven ? ['.tv-message-action'] : [])]) {
      assert.notEqual(dom.window.getComputedStyle(row.querySelector(selector)).display, 'none');
    }
    if (tarven) {
      assert.equal(dom.window.getComputedStyle(row).height, 'auto');
      assert.equal(dom.window.getComputedStyle(row).flexWrap, 'wrap');
      assert.equal(dom.window.getComputedStyle(row.querySelector('.tv-message-actions')).flexWrap, 'nowrap');
    }
  }
  dom.window.close();
});
