/**
 * Uses a deployed server the way a visitor does, in a real browser at desktop and phone size:
 * `npm run audit:browser -- --url https://host`.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { chromium, devices, expect as see, type Page } from '@playwright/test';
import { check, expect, OUT, same, save, sleep, URL_ } from './harness.js';

mkdirSync(`${OUT}/screens`, { recursive: true });
const proxy =
  process.env.HTTPS_PROXY && URL_.startsWith('https') ? { server: process.env.HTTPS_PROXY } : null;
const browser = await chromium.launch(proxy ? { proxy } : {});
const patient = see.configure({ timeout: 100_000 });

for (const [size, device] of [
  ['Desktop', devices['Desktop Chrome']],
  ['Phone', devices['Pixel 7']],
] as const) {
  const context = await browser.newContext({ ...device, baseURL: URL_ });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  const failed: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  page.on(
    'response',
    (r) => r.status() >= 400 && failed.push(`${r.status()} ${new URL(r.url()).pathname}`),
  );
  const shot = (name: string) =>
    page.screenshot({ path: `${OUT}/screens/${size.toLowerCase()}-${name}.png` });
  const tab = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const log = page.getByRole('log');
  const email = `live-audit-${randomUUID()}@example.com`;
  const password = `pw-${randomUUID()}`;

  await check(size, 'the page opens and shows the login form', async () => {
    const started = Date.now();
    await page.goto('/', { timeout: 120_000 });
    await patient(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
    await shot('login');
    return `${Date.now() - started} ms`;
  });
  await check(size, 'a wrong password is explained', async () => {
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill('not-the-password');
    await page.getByRole('button', { name: 'Log in', exact: true }).click();
    await see(page.getByRole('alert')).toBeVisible();
    return (await page.getByRole('alert').textContent()) ?? '';
  });
  await check(size, 'signing up with a diet, an allergy and a budget', async () => {
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Live Audit');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel(/^Password/).fill(password);
    await page.getByLabel('Delivery address').fill('12 MG Road');
    await page.getByLabel(/Budget per order/).fill('600');
    await page.getByLabel('Diet').selectOption('veg');
    await page.getByText('peanut', { exact: true }).click();
    await page.getByRole('button', { name: 'Create account' }).click();
    await patient(page.getByRole('heading', { name: /What are you hungry for/ })).toBeVisible();
    await shot('home');
  });
  await check(size, 'chat shows that it is working, then real suggestions', async () => {
    await page.getByLabel('Message Genie').fill('Suggest something spicy under ₹300');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await see(page.getByRole('status').first()).toBeVisible();
    await patient(log).toHaveAttribute('aria-busy', 'false');
    await see(log.getByRole('button', { name: /^Choose/ }).first()).toBeVisible();
    await shot('suggestions');
  });
  await check(size, 'choosing one leads to a bill, and only a yes orders it', async () => {
    await log
      .getByRole('button', { name: /^Choose/ })
      .first()
      .click();
    const place = page.getByRole('button', { name: /Place order for/ });
    await patient(place).toBeVisible();
    await see(page.getByRole('region', { name: 'Order preview' })).toContainText('Total to pay');
    await shot('bill');
    await place.click();
    await patient(page.getByText(/has your order/)).toBeVisible();
    await shot('placed');
  });
  await check(size, 'the order can be followed live, and cancelled', async () => {
    await page.getByRole('button', { name: 'Track it' }).click();
    await patient(page.getByRole('article').first()).toBeVisible();
    await shot('tracking');
    const cancel = page.getByRole('button', { name: 'Cancel order' });
    if (!(await cancel.isVisible())) return 'already in the kitchen, so it cannot be cancelled';
    page.once('dialog', (d) => void d.accept());
    await cancel.click();
    await see(page.getByText(/Cancelled at/)).toBeVisible();
  });
  await check(size, 'browsing: search, menu, add to the cart, change and empty it', async () => {
    await tab('Browse');
    await page.getByLabel('Dish or restaurant').fill('dosa');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await patient(page.getByRole('button', { name: /^Full menu of/ }).first()).toBeVisible();
    await page
      .getByRole('button', { name: /^Full menu of/ })
      .first()
      .click();
    await patient(page.getByRole('button', { name: 'Back to results' })).toBeVisible();
    await shot('menu');
    await page.getByRole('button', { name: /^Add / }).first().click();
    if (size === 'Phone') await page.getByRole('button', { name: /^Cart/ }).click();
    const cart = page.getByLabel('Your cart').filter({ visible: true });
    await patient(cart.getByRole('button', { name: /^One more/ })).toBeVisible();
    await cart.getByRole('button', { name: /^One more/ }).click();
    await patient(cart.getByLabel('Quantity')).toHaveText('2');
    await shot('cart');
    await cart.getByRole('button', { name: /^One less/ }).click();
    await patient(cart.getByLabel('Quantity')).toHaveText('1');
    await cart.getByRole('button', { name: /^One less/ }).click();
    await patient(cart.getByText('Nothing here yet')).toBeVisible();
    if (size === 'Phone') await cart.getByRole('button', { name: 'Close' }).click();
  });
  await check(size, 'the profile is shown, saved and used', async () => {
    await tab('Profile');
    await see(page.getByLabel(/Budget/)).toHaveValue('600');
    await page.getByLabel(/Budget/).fill('700');
    await page.getByRole('button', { name: /^Save/ }).click();
    await see(page.getByRole('status').filter({ hasText: /saved/i })).toBeVisible();
    await shot('profile');
  });
  await check(size, 'past conversations survive a reload', async () => {
    await page.reload();
    await patient(page.getByLabel('Message Genie')).toBeVisible();
    await sleep(1000);
    await page.getByLabel('Past conversations').selectOption({ index: 1 });
    await patient(log.getByText('Suggest something spicy under ₹300')).toBeVisible();
  });
  await check(size, 'a lost connection is explained, and sending again works', async () => {
    await context.setOffline(true);
    await page.getByLabel('Message Genie').fill('show me my cart');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const alert = log.getByRole('alert');
    await see(alert).toBeVisible();
    const text = await alert.textContent();
    await context.setOffline(false);
    await page.getByRole('button', { name: 'Send again' }).click();
    await patient(log).toHaveAttribute('aria-busy', 'false');
    await see(alert).toHaveCount(1);
    // Being offline is an error the browser logs by itself.
    errors.splice(0, errors.length, ...errors.filter((e) => !/ERR_INTERNET_DISCONNECTED/.test(e)));
    return text ?? '';
  });
  await check(size, 'nothing sticks out sideways, and every control has a name', async () => {
    for (const t of ['Genie', 'Browse', 'Orders', 'Profile']) {
      await tab(t);
      await sleep(400);
      same(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        `${t} fits`,
      );
      same(await unnamed(page), [], `controls without a name on ${t}`);
    }
  });
  await check(size, 'logging out', async () => {
    await tab('Profile');
    await page.getByRole('button', { name: 'Log out', exact: true }).click();
    await patient(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  });
  await check(size, 'no script errors and no failed requests', async () => {
    // Before logging in, 401 is the expected answer to "who am I?" and to the wrong password.
    same(
      errors.filter((e) => !/status of 401/.test(e)),
      [],
      'console',
    );
    same(
      failed.filter((f) => !f.startsWith('401 /api/')),
      [],
      'requests',
    );
    expect(failed.length <= 4, `many refused requests: ${failed.join(', ')}`);
  });
  await context.close();
}
await browser.close();
save('browser');

async function unnamed(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]')]
      .filter((e) => e.offsetParent !== null)
      .filter((e) => {
        const labels = (e as HTMLInputElement).labels;
        return !(
          e.getAttribute('aria-label') ||
          e.textContent?.trim() ||
          labels?.length ||
          e.title
        );
      })
      .map((e) => e.outerHTML.slice(0, 100)),
  );
}
