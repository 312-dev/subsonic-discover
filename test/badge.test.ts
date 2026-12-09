/**
 * The preview badge: a white tab flush to a corner of the cover with the corner that points
 * into the cover rounded, a play triangle and the preview length as vector outlines.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import { badgeFor } from '../src/covers/badge.ts';

/** The badge composited on a black cover, as raw RGB pixels. */
async function render(size: number, position: Parameters<typeof badgeFor>[1], seconds = 30) {
  const badge = badgeFor(size, position, seconds);
  const { data, info } = await sharp({
    create: { width: size, height: size, channels: 3, background: '#000000' },
  })
    .composite([{ input: Buffer.from(badge.svg), left: badge.left, top: badge.top }])
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => data[(y * size + x) * info.channels] ?? -1;
  return { badge, at };
}

test('bottom-left: a tab flush to the corner, about 34% by 16.5% of a 200 px cover', async () => {
  const { badge, at } = await render(200, 'bottom-left');
  assert.equal(badge.left, 0);
  assert.equal(badge.top + badge.height, 200);
  assert.ok(badge.width >= 64 && badge.width <= 70, `width ${badge.width}`);
  assert.ok(Math.abs(badge.height - 33) <= 1, `height ${badge.height}`);
  assert.ok(at(0, 199) > 240, 'the bottom-left corner is white, flush to the edge');
  assert.ok(at(0, badge.top) > 240, 'the top-left corner of the tab is square');
  assert.ok(at(badge.width - 1, badge.top) < 40, 'the top-right corner is rounded');
  assert.ok(at(badge.width - 1, 199) > 240, 'the bottom-right corner is square');
  // The play triangle is near-black inside the white tab, left of the text.
  const middle = badge.top + Math.round(badge.height / 2);
  assert.ok(at(Math.round(200 * 0.065), middle) < 60, 'the triangle is dark');
});

test('the other corners mirror the tab; the rounded corner points into the cover', async () => {
  const topRight = await render(200, 'top-right');
  const b = topRight.badge;
  assert.deepEqual([b.left + b.width, b.top], [200, 0]);
  assert.ok(topRight.at(199, 0) > 240);
  assert.ok(topRight.at(b.left, b.height - 1) < 40, 'bottom-left corner of the tab is rounded');
  assert.ok(topRight.at(199, b.height - 1) > 240);

  const topLeft = await render(200, 'top-left');
  assert.deepEqual([topLeft.badge.left, topLeft.badge.top], [0, 0]);
  assert.ok(topLeft.at(topLeft.badge.width - 1, topLeft.badge.height - 1) < 40);

  const bottomRight = await render(200, 'bottom-right');
  const r = bottomRight.badge;
  assert.deepEqual([r.left + r.width, r.top + r.height], [200, 200]);
  assert.ok(bottomRight.at(r.left, r.top) < 40, 'top-left corner of the tab is rounded');
});

test('the badge keeps its proportions at 126, 600 and 1200 px and draws text as outlines', () => {
  for (const size of [126, 600, 1200]) {
    const badge = badgeFor(size, 'bottom-left', 30);
    assert.ok(badge.width / size <= 0.35, `${size}: width ${badge.width}`);
    assert.ok(badge.height / size <= 0.17, `${size}: height ${badge.height}`);
    assert.ok(!/stroke|<text|font-family/.test(badge.svg), 'no strokes, no font lookups');
    assert.ok((badge.svg.match(/<path/g) ?? []).length >= 2);
  }
});

test('the text is the preview length', () => {
  const thirty = badgeFor(600, 'bottom-left', 30);
  const longer = badgeFor(600, 'bottom-left', 120);
  assert.notEqual(thirty.svg, longer.svg);
  assert.ok(longer.width > thirty.width, '"120s" is wider than "30s"');
});
