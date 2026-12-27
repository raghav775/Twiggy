import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

/** An account made through the API, so that these tests start on the page they are about. */
async function signedIn(page: Page) {
  const r = await page.request.post('/api/auth/signup', {
    headers: { 'x-twiggy-client': 'web' },
    data: {
      name: 'Asha Rao',
      email: `${randomUUID()}@example.com`,
      password: 'a-long-password',
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 600,
    },
  });
  expect(r.status()).toBe(201);
}
const hungry = (page: Page) => page.getByRole('heading', { name: /What are you hungry for/ });

test('says that a sleeping server may need a minute, and carries on once it answers', async ({
  page,
}) => {
  await signedIn(page);
  let wake = () => {};
  const awake = new Promise<void>((ok) => (wake = ok));
  await page.route('**/api/profile', async (r) => {
    await awake;
    await r.continue();
  });
  await page.goto('/');
  await expect(page.getByText(/may have been asleep/)).toBeVisible({ timeout: 8000 });
  wake();
  await expect(hungry(page)).toBeVisible();
});

test('tries again by itself while the host answers for a server that is still starting', async ({
  page,
}) => {
  await signedIn(page);
  let calls = 0;
  await page.route('**/api/profile', (r) =>
    ++calls <= 2
      ? r.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })
      : r.continue(),
  );
  await page.goto('/');
  await expect(hungry(page)).toBeVisible({ timeout: 15_000 });
});

test('stops waiting for an answer that never comes, and offers another try', async ({ page }) => {
  await signedIn(page);
  await page.clock.install();
  await page.route('**/api/profile', () => undefined); // never answered
  await page.goto('/');
  await page.clock.fastForward('05:00');
  await expect(page.getByText('Twiggy could not be reached.')).toBeVisible();
  await page.unroute('**/api/profile');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(hungry(page)).toBeVisible();
});

test('goes back to the login page when the session ends in the middle of a visit', async ({
  page,
  context,
}) => {
  await signedIn(page);
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(hungry(page)).toBeVisible();
  await context.clearCookies();
  await page.getByLabel('Message Genie').fill('order chole masala');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await expect(page.getByText(/logged out/)).toBeVisible();
});

test('picks up live tracking again after the server restarted', async ({ page }) => {
  await signedIn(page);
  await page.goto('/');
  await page.getByLabel('Message Genie').fill('order chole masala');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: /Place order for/ }).click();
  let calls = 0;
  await page.route('**/api/orders/*/events', (r) =>
    ++calls === 1
      ? r.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })
      : r.continue(),
  );
  await page.getByRole('button', { name: 'Track it' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Delivered' })).toHaveAttribute(
    'aria-current',
    'step',
    { timeout: 25_000 },
  );
  expect(calls).toBeGreaterThan(1);
});

test('answers a missing file with 404 instead of the web page', async ({ request }) => {
  for (const path of ['/assets/index-old.js', '/.env', '/.git/config', '/package.json'])
    expect([path, (await request.get(path)).status()]).toEqual([path, 404]);
  const page = await request.get('/orders', { headers: { accept: 'text/html' } });
  expect([page.status(), (await page.text()).includes('<div id="root">')]).toEqual([200, true]);
});
