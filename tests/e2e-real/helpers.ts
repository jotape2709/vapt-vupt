import { expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';

export const authOrigin = (process.env.E2E_AUTH_ORIGIN || 'http://localhost:8080').replace(/\/$/, '');
export const realmPrefix = `${authOrigin}/realms/vapt/`;

export function passwordFor(user: string): string {
 const custom = process.env.E2E_USER_PASSWORDS_JSON;
 if (custom) {
  const map = JSON.parse(custom) as Record<string, string>;
  if (map[user]) return map[user];
 }
 return `dev-${user}-local`;
}

/**
 * Login OIDC real no Keycloak (Authorization Code + PKCE S256) numa aba existente
 * (mesmo perfil de navegador / computador compartilhado).
 */
export async function signInOnPage(page: Page, user: string, password = passwordFor(user)) {
 const first = await page.goto('/app');
 await page.getByRole('button', { name: 'Entrar com a conta da empresa' }).click();
 await page.waitForURL(u => u.href.startsWith(realmPrefix));
 await page.locator('#username').fill(user);
 await page.locator('#password').fill(password);
 await page.locator('#kc-login').click();
 await page.waitForURL(/\/app/);
 return first;
}

/**
 * Login OIDC real no Keycloak (Authorization Code + PKCE S256) em contexto limpo.
 * Nunca usa ignoreHTTPSErrors: em HTTPS exige confiança TLS efetiva no cliente.
 */
export async function signIn(browser: Browser, user: string, password = passwordFor(user), contextOptions?: BrowserContextOptions) {
 const context = await browser.newContext(contextOptions);
 const page = await context.newPage();
 const first = await signInOnPage(page, user, password);
 return { context, page, first };
}

/** Chamada à API a partir da página autenticada (cookie HttpOnly + token CSRF da sessão). */
export async function api(page: Page, method: string, path: string, body?: unknown) {
 return page.evaluate(async ({ method, path, body }) => {
  const session = await (await fetch('/api/session')).json();
  const r = await fetch(path, {
   method,
   headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken ?? '' },
   body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: r.status, body: await r.json().catch(() => null) };
 }, { method, path, body });
}

/** Confirma que nenhum token OIDC ou cookie de sessão vaza para o armazenamento acessível por JS. */
export async function assertNoTokensInStorage(page: Page) {
 const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.cookie);
 expect(stored).not.toMatch(/eyJ|vv_session|token/i);
}
