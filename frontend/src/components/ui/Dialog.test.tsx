// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Dialog, DialogContent } from './Dialog';

afterEach(cleanup);

it('fits the screen and scrolls its content on short screens', () => {
  render(<Dialog open><DialogContent title="Long dialog"><p>Body</p></DialogContent></Dialog>);
  const dialog = screen.getByRole('dialog', { name: 'Long dialog' });
  expect(dialog.className).toContain('max-h-[calc(100dvh-2rem)]');
  expect(dialog.className).toContain('overflow-y-auto');
});
