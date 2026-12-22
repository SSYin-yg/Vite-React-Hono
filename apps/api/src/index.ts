import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import equipments from './routes/equipments';
import inquiries from './routes/inquiries';
import site from './routes/site';
import admin from './routes/admin';
import mail from './routes/mail';
import media from './routes/media';
import { requireAdmin, type AdminEnv } from './auth';
import seo from './routes/seo';
import images from './routes/images';
import llms from './routes/llms';
import { prerenderEquipment, prerenderStaticPage } from './prerender';
import { getGscCode, injectGscMeta } from './gsc';
import legacySlugs from './legacy-slugs.json';

type Bindings = {
  DB: D1Database;
  IMAGES: R2Bucket;
  ASSETS: Fetcher;
  MAIL_FROM?: string;
  MAIL_TO?: string;
  RESEND_API_KEY?: string;
  ADMIN_TOKEN?: string;
  SITE_URL?: string;
};

const app = new Hono<{ Bindings: Bindings }>();

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  // 站点全站 HTTPS，先给一年 HSTS。等 apex 与 www 都确认 HTTPS-only 后再追加
  // includeSubDomains; preload 并提交 preload 列表。
  // 同时识别 X-Forwarded-Proto：Cloudflare 与本地代理都可能让 c.req.url 是 http。
  const proto = (c.req.header('x-forwarded-proto') ?? '').split(',')[0].trim()
    || (c.req.url.startsWith('https://') ? 'https' : 'http');
  if (proto === 'https') {
    c.header('Strict-Transport-Security', 'max-age=31536000');
  }
});

app.use('*', async (c, next) => {
  await next();
  const res = c.res;
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('text/html')) return;
  const code = await getGscCode(c.env.DB);
  if (!code) return;
  try {
    const html = await res.text();
    const out = injectGscMeta(html, code);
    if (out === html) return;
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    c.res = new Response(out, { status: res.status, headers });
  } catch {
    /* keep original response */
  }
});

app.use('/api/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600,
}));

app.onError((err, c) => {
  console.error('[api] unhandled error:', err);
  const msg = c.env.ADMIN_TOKEN ? 'internal error' : (err as Error)?.message ?? 'internal error';
  return c.json({ error: 'internal error', message: msg }, 500);
});

app.use('/api/admin/*', async (c, next) => {
  if (c.req.path === '/api/admin/login') return next();
  return requireAdmin(c as unknown as Context<AdminEnv>, next);
});

app.route('/api', equipments);
app.route('/api', inquiries);
app.route('/api', site);
app.route('/api', admin);
app.route('/api', mail);
app.route('/api', media);
app.route('/', seo);
app.route('/', images);

// LLM / agent discoverability: every public HTML page declares its Markdown mirror
// and the most-specific llms.txt that covers the page, following the llms.txt v2 proposal.
const llmsLinks = (path: string): { markdown: string; index: string; aiCatalog: string } | null => {
  if (!path || path === '/llms.txt' || path === '/en/llms.txt' || path.endsWith('.md') || path.endsWith('.txt')) return null;
  if (path.startsWith('/api/') || path === '/health' || path.startsWith('/admin') || path.startsWith('/en/admin')) return null;
  const index = path === '/en' || path.startsWith('/en/') ? '/en/llms.txt' : '/llms.txt';
  const aiCatalog = path === '/en' || path.startsWith('/en/') ? '/en/ai-catalog.json' : '/ai-catalog.json';
  const markdown = path === '/' ? '/index.md' : path === '/en' ? '/en/index.md' : path.replace(/\/$/, '') + '.md';
  return { markdown, index, aiCatalog };
};

app.use('*', async (c, next) => {
  await next();
  const ct = c.res.headers.get('content-type') ?? '';
  if (!ct.includes('text/html')) return;
  const links = llmsLinks(c.req.path);
  if (!links) return;
  c.header('Link', '<' + links.markdown + '>; rel="alternate"; type="text/markdown", <' + links.index + '>; rel="describedby", <' + links.aiCatalog + '>; rel="ai-catalog"; type="application/ai-catalog+json"');
});

app.route('/', llms);

app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }));

const legacy = legacySlugs as Record<string, { new_slug: string }>;
app.get('/equipment/:slug{.+\\.html}', (c) => {
  const slug = c.req.param('slug').replace(/\.html$/, '');
  const target = legacy[slug]?.new_slug ?? slug;
  return c.redirect(`/equipment/${target}`, 301);
});

const LEGACY_PAGES: Record<string, string> = {
  'index.html': '/',
  'equipment-catalog.html': '/equipment',
  'solutions.html': '/solutions',
  'support.html': '/support',
  'about.html': '/about',
  'faq.html': '/faq',
};
app.get('/:page{[a-z-]+\\.html}', (c) => {
  const target = LEGACY_PAGES[c.req.param('page')];
  return target ? c.redirect(target, 301) : c.env.ASSETS.fetch(c.req.raw);
});

// 静态/营销页（首页、目录、方案、支持、关于、FAQ、隐私、条款）边缘预渲染。
// 此前这些路由直接回落 SPA 壳：原始 HTML 正文为 0、标题全站同一个、无 canonical/hreflang/JSON-LD。
app.get('*', async (c, next) => {
  const res = await prerenderStaticPage(c, c.req.path);
  if (res) return res;
  await next();
});

// 设备详情页预渲染。未发布 / 不存在的 slug 不再回落 SPA 壳，直接 404。
const equipmentPage = (lang: 'zh' | 'en') => async (c: Context<{ Bindings: Bindings }>) => {
  const slug = c.req.param('slug') ?? '';
  const res = await prerenderEquipment(c, slug, lang);
  if (res) return res;
  // 调试逃生口：?_prerender=0 强制走客户端渲染
  if (c.req.query('_prerender') === '0') {
    return c.env.ASSETS.fetch(new Request(new URL('/index.html', c.req.url)));
  }
  return c.notFound();
};
app.get('/equipment/:slug', equipmentPage('zh'));
app.get('/en/equipment/:slug', equipmentPage('en'));

app.all('/api/*', (c) => c.json({ error: 'not found', path: c.req.path }, 404));

/* ---------------- SPA 壳回落与 404 ----------------
 * wrangler 的 not_found_handling=single-page-application 会让任意未知路径
 * 都拿到 200 + index.html（软 404）。这里自己判定：
 *   带扩展名 → 真静态资源，交给 ASSETS；若「要资源却拿到 HTML」则 404
 *   已知页面路由 → 交给前端路由接管
 *   其余一律 404
 */
const KNOWN_PAGE_ROUTES = new Set([
  '/', '/equipment', '/solutions', '/support', '/faq', '/about', '/privacy', '/terms',
]);
const KNOWN_SUPPORT_TOPICS = new Set([
  'equipment-selection', 'inspection-delivery', 'after-sales', 'spare-parts',
]);

const isKnownPagePath = (path: string): boolean => {
  const isEn = path === '/en' || path.startsWith('/en/');
  let p = isEn ? path.slice(3) || '/' : path;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (p === '/admin' || p.startsWith('/admin/')) return true;
  if (KNOWN_PAGE_ROUTES.has(p)) return true;
  const m = p.match(/^\/support\/([a-z0-9-]+)$/);
  return !!m && KNOWN_SUPPORT_TOPICS.has(m[1]);
};

app.all('*', async (c) => {
  const path = c.req.path;
  const last = path.split('/').pop() ?? '';
  const looksLikeFile = /\.[a-z0-9]{1,8}$/i.test(last);

  if (looksLikeFile) {
    const res = await c.env.ASSETS.fetch(c.req.raw);
    const ct = res.headers.get('content-type') ?? '';
    // SPA 回落会把缺失的 favicon.ico / security.txt 之类伪装成 200 HTML，
    // 「请求带扩展名的资源却拿到 HTML」一律当作不存在。
    if (res.ok && ct.includes('text/html') && !/\.html?$/i.test(last)) return c.notFound();
    return res;
  }

  if (isKnownPagePath(path)) {
    return c.env.ASSETS.fetch(new Request(new URL('/index.html', c.req.url)));
  }

  return c.notFound();
});

export default app;
