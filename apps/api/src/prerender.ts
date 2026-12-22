/**
 * 设备详情页「边缘预渲染」。
 *
 * 详情页由 Worker 直接从 D1 读取设备内容，生成与 React 详情页一致的结构：
 *   - 爬虫/不执行 JS 的抓取器：拿到完整 head + 正文
 *   - 真实浏览器：拿到相同正文，并由 React 接管交互
 * 同时把同一份规范化设备数据注入 HTML，React 首屏直接复用，避免重复请求。
 */

import type { Context } from 'hono';
import { STATIC_PAGES, type StaticPageMeta } from './routes/llms';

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

type Ctx = Context<{ Bindings: Bindings }>;
type Lang = 'zh' | 'en';

export const SSR_DATA_ID = 'ssr-equipment';

const SITE_URL_FALLBACK = 'https://www.b2b.ssyin033.top';
const BRAND: Record<Lang, string> = { zh: '矿联矿机', en: 'Minelink Equipment' };
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type EquipmentRow = {
  id: string;
  name_cn: string | null;
  name_en: string | null;
  category: string | null;
  images: string | null;
  desc_cn: string | null;
  desc_en: string | null;
  features_cn: string | null;
  features_en: string | null;
  specs: string | null;
  model_tables: string | null;
  intro: string | null;
  seo_title_cn: string | null;
  seo_title_en: string | null;
  seo_desc_cn: string | null;
  seo_desc_en: string | null;
  seo_keywords: string | null;
  published: number | null;
};

type ModelTable = {
  title_zh: string;
  title_en: string;
  columns: { zh: string; en: string }[];
  rows: string[][];
};

type IntroBlock = {
  title_zh: string;
  title_en: string;
  body_zh: string;
  body_en: string;
};

const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const attr = (s: unknown): string =>
  esc(
    String(s ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\p{C}/gu, '')
      .trim()
  );

const jsonForScript = (o: unknown): string =>
  JSON.stringify(o)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const pick = (zh: unknown, en: unknown, lang: Lang): string =>
  String((lang === 'zh' ? (zh ?? '') : (en ?? '')) ?? '').trim();

const clean = (v: unknown): string => String(v ?? '').replace(/\s+/g, ' ').trim();

const specKey = (s: { k_zh?: string; k_en?: string } | null | undefined, lang: Lang): string =>
  String((lang === 'zh' ? s?.k_zh : s?.k_en) ?? '').trim();

const safeJson = <T,>(raw: unknown, fallback: T): T => {
  try {
    const v = JSON.parse(String(raw ?? ''));
    return Array.isArray(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
};

const truncate = (s: string, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
};

/**
 * 摘要用：优先在句号处收尾，避免 meta description 被硬切成「…可有效处理…」
 * 这种半句话。找不到句子边界时退回到词/字边界，且不加省略号。
 * 注意：这仅用于「没有手写 seo_desc」的兜底路径——手写 seo_desc 永远优先。
 */
const excerpt = (s: string, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const window = t.slice(0, n);
  // 1) 句号 / 感叹 / 问号 / 分号收尾（中英）
  const sentence = window.match(/^[\s\S]*[。．.!?？；;](?=\s|$)/);
  if (sentence && sentence[0].trim().length >= Math.floor(n * 0.4)) return sentence[0].trim();
  // 2) 退回：最后一个空白或中日韩边界
  let cut = window.length;
  const lastSpace = window.lastIndexOf(' ');
  if (lastSpace > n * 0.5) cut = lastSpace;
  else {
    for (let i = window.length - 1; i > n * 0.5; i--) {
      if (/[\s\p{P}]/u.test(window[i]) ) { cut = i; break; }
    }
  }
  return window.slice(0, cut).trim();
};

const absUrl = (base: string, path: unknown): string => {
  const p = String(path ?? '').trim();
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  return base + (p.startsWith('/') ? p : '/' + p);
};

const siteUrl = (c: Ctx): string =>
  (c.env.SITE_URL ?? SITE_URL_FALLBACK).replace(/\/+$/, '');

const responsiveImage = (base: string, path: unknown, width: number): string => {
  const url = absUrl(base, path);
  if (!url || !url.includes('/api/images/')) return url;
  const join = url.includes('?') ? '&' : '?';
  return url + join + 'w=' + width;
};

async function getTemplate(c: Ctx): Promise<string | null> {
  try {
    const url = new URL('/index.html', c.req.url);
    const res = await c.env.ASSETS.fetch(new Request(url.toString(), { method: 'GET' }));
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/**
 * 与 apps/web/src/pages/EquipmentDetail.tsx 保持字段、顺序和锚点一致。
 * 前台真实的 InquiryForm 属于交互组件，SSR 阶段先输出同一 section 标题和说明，
 * 浏览器挂载 React 后会由 InquiryForm 接管交互区域。
 */
function buildBody(row: EquipmentRow, lang: Lang, base: string): string {
  const name = pick(row.name_cn, row.name_en, lang);
  const desc = pick(row.desc_cn, row.desc_en, lang);
  const features = safeJson<string[]>(lang === 'zh' ? row.features_cn : row.features_en, []);
  const images = safeJson<string[]>(row.images, []);
  const specs = safeJson<{ k_zh: string; k_en: string; v: string }[]>(row.specs, []);
  const tables = safeJson<ModelTable[]>(row.model_tables, []);
  const intro = safeJson<IntroBlock[]>(row.intro, []);

  const homeLabel = lang === 'zh' ? '首页' : 'Home';
  const catalogLabel = lang === 'zh' ? '设备中心' : 'Catalog';
  const specLabel = lang === 'zh' ? '主要参数' : 'Specifications';
  const introLabel = lang === 'zh' ? '产品介绍' : 'Product Introduction';
  const modelsLabel = lang === 'zh' ? '型号表' : 'Models';
  const tocLabel = lang === 'zh' ? '本页目录' : 'On this page';
  const inquiryLabel = lang === 'zh' ? '询盘' : 'Inquiry';
  const inquiryHint = lang === 'zh'
    ? '提交您的设备需求、处理能力和项目要求，我们将尽快与您联系。'
    : 'Submit your equipment requirements, capacity targets, and project details. Our team will contact you shortly.';
  const otherPath = lang === 'zh' ? `/en/equipment/${row.id}` : `/equipment/${row.id}`;
  const prefix = lang === 'en' ? '/en' : '';

  const gallery = images.length
    ? images.map((src, i) => {
        const width = i === 0 ? 768 : 480;
        const srcUrl = responsiveImage(base, src, width);
        const srcSet = [320, 480, 768, 1200, 1600]
          .map((w) => attr(responsiveImage(base, src, w)) + ' ' + w + 'w')
          .join(', ');
        return `<img src="${attr(srcUrl)}" srcset="${srcSet}" sizes="(max-width: 900px) 100vw, 48vw" width="768" height="768" alt="${attr(name)}" loading="${i === 0 ? 'eager' : 'lazy'}" fetchpriority="${i === 0 ? 'high' : 'auto'}" decoding="async" />`;
      }).join('\n            ')
    : '';

  const featureList = features.length
    ? `\n              <ul>\n${features.map((f) => `                <li>${esc(f)}</li>`).join('\n')}\n              </ul>`
    : '';

  const introBlocks = intro.map((b, i) => {
    const heading = pick(b.title_zh, b.title_en, lang);
    const body = pick(b.body_zh, b.body_en, lang);
    if (!heading && !body) return '';
    const paras = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${esc(p)}</p>`).join('');
    return `<div class="intro-block" id="intro-${i + 1}">${heading ? `<h3>${esc(heading)}</h3>` : ''}${paras}</div>`;
  }).filter(Boolean).join('');

  const introSection = introBlocks
    ? `\n        <section class="detail-section" id="intro"><h2>${esc(introLabel)}</h2>${introBlocks}</section>`
    : '';

  const tocItems: { id: string; label: string; sub: boolean }[] = [];
  if (introBlocks) {
    tocItems.push({ id: 'intro', label: introLabel, sub: false });
    intro.forEach((b, i) => {
      const h = pick(b.title_zh, b.title_en, lang);
      if (h) tocItems.push({ id: `intro-${i + 1}`, label: h, sub: true });
    });
  }
  if (specs.length) tocItems.push({ id: 'specs', label: specLabel, sub: false });
  tables.forEach((tb, i) => {
    const title = pick(tb.title_zh, tb.title_en, lang) || `${modelsLabel} ${i + 1}`;
    tocItems.push({ id: `models-${i + 1}`, label: title, sub: false });
  });
  tocItems.push({ id: 'inquiry', label: inquiryLabel, sub: false });

  const tocHtml = tocItems.length >= 2
    ? `\n        <nav class="detail-toc" aria-label="${attr(tocLabel)}"><span class="detail-toc-title">${esc(tocLabel)}</span><ul>\n${tocItems.map((it) =>
        `            <li${it.sub ? ' class="is-sub"' : ''}><a href="#${attr(it.id)}">${esc(it.label)}</a></li>`
      ).join('\n')}\n          </ul></nav>`
    : '';

  const specSection = specs.length
    ? `\n        <section class="detail-section" id="specs" aria-labelledby="specs-title"><h2 id="specs-title">${esc(specLabel)}</h2><table class="spec-table" aria-label="${attr(specLabel)}"><tbody>\n${specs.map((s) =>
        `              <tr><th scope="row">${esc(lang === 'zh' ? s.k_zh : s.k_en)}</th><td>${esc(s.v)}</td></tr>`
      ).join('\n')}\n            </tbody></table></section>`
    : '';

  const tableSections = tables.map((tb, ti) => {
    const title = pick(tb.title_zh, tb.title_en, lang) || `${modelsLabel} ${ti + 1}`;
    const cols = Array.isArray(tb.columns) ? tb.columns : [];
    const rows = Array.isArray(tb.rows) ? tb.rows : [];
    return `\n        <section class="detail-section" id="models-${ti + 1}" aria-labelledby="model-title-${ti + 1}"><h2 id="model-title-${ti + 1}">${esc(title)}</h2><div class="table-scroll"><table class="spec-table" aria-label="${attr(title)}"><thead><tr>${cols.map((col) => `<th scope="col">${esc(pick(col.zh, col.en, lang))}</th>`).join('')}</tr></thead><tbody>\n${rows.map((r) => `                <tr>${(Array.isArray(r) ? r : []).map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('\n')}\n              </tbody></table></div></section>`;
  }).join('');

  const inquirySection = `\n        <section class="detail-section" id="inquiry" aria-labelledby="inquiry-title"><h2 id="inquiry-title">${esc(inquiryLabel)}</h2><p class="desc">${esc(inquiryHint)}</p></section>`;

  return `\n      <main id="main-content" class="detail" aria-labelledby="equipment-title"><div class="shell"><div class="detail-head"><div class="detail-gallery">${gallery}</div><div class="detail-info"><p class="crumbs"><a href="${attr(prefix || '/')}">${esc(homeLabel)}</a>　/　<a href="${attr(prefix + '/equipment')}">${esc(catalogLabel)}</a>　/　${esc(name)}<a class="lang-jump" href="${attr(otherPath)}">${lang === 'zh' ? 'English' : '中文'}</a></p><h1 id="equipment-title">${esc(name)}</h1>${desc ? `\n              <p class="desc">${esc(desc)}</p>` : ''}${featureList}</div></div>${tocHtml}${introSection}${specSection}${tableSections}${inquirySection}</div></main>`;
}

function buildHead(
  row: EquipmentRow,
  lang: Lang,
  base: string,
  brand: string,
  fallbackDesc: string
): { title: string; head: string } {
  const name = pick(row.name_cn, row.name_en, lang);
  const seoTitle = pick(row.seo_title_cn, row.seo_title_en, lang);
  const seoDesc = pick(row.seo_desc_cn, row.seo_desc_en, lang);
  // 手写 seo_desc 优先；正文摘要只作兜底，且在句号处收尾，不留「…」半句
  const autoDesc = excerpt(pick(row.desc_cn, row.desc_en, lang), 160);
  const title = seoTitle || (name ? `${name} | ${brand}` : brand);
  const description = seoDesc || autoDesc || fallbackDesc;
  const keywords = row.seo_keywords ?? '';

  const prefix = lang === 'en' ? '/en' : '';
  const canonical = `${base}${prefix}/equipment/${encodeURIComponent(row.id)}`;
  const altLang = lang === 'zh' ? 'en' : 'zh';
  const altHref = `${base}${lang === 'zh' ? '/en' : ''}/equipment/${encodeURIComponent(row.id)}`;
  const images = safeJson<string[]>(row.images, []);
  const ogImage = images.length ? absUrl(base, images[0]) : '';
  const locale = lang === 'zh' ? 'zh_CN' : 'en_US';

  const tags: string[] = [
    description ? `<meta name="description" content="${attr(description)}" />` : '',
    keywords ? `<meta name="keywords" content="${attr(keywords)}" />` : '',
    `<link rel="canonical" href="${attr(canonical)}" />`,
    `<link rel="alternate" hreflang="${lang}" href="${attr(canonical)}" />`,
    `<link rel="alternate" hreflang="${altLang}" href="${attr(altHref)}" />`,
    // x-default 指向中文主版本（无 /en 前缀）：站点主语言，给未匹配语言的抓取器一个明确落点
    `<link rel="alternate" hreflang="x-default" href="${attr(`${base}/equipment/${encodeURIComponent(row.id)}`)}" />`,
    `<meta property="og:type" content="product" />`,
    `<meta property="og:site_name" content="${attr(brand)}" />`,
    `<meta property="og:title" content="${attr(title)}" />`,
    `<meta property="og:description" content="${attr(description)}" />`,
    `<meta property="og:url" content="${attr(canonical)}" />`,
    `<meta property="og:locale" content="${attr(locale)}" />`,
    ogImage ? `<meta property="og:image" content="${attr(ogImage)}" />` : '',
    ogImage ? `<meta name="twitter:image" content="${attr(ogImage)}" />` : '',
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${attr(title)}" />`,
    `<meta name="twitter:description" content="${attr(description)}" />`,
  ].filter(Boolean);

  // 页面上已经印出的「主要参数」表就是 PropertyValue 数据，直接映射进结构化数据，
  // 不新增任何页面上没有的数值。
  const specRows = safeJson<{ k_zh?: string; k_en?: string; v?: string }[]>(row.specs, []);
  const additionalProperty = specRows
    .map((s) => {
      const key = clean(specKey(s, lang));
      const val = String(s?.v ?? '').trim();
      if (!key || !val) return null;
      return { '@type': 'PropertyValue', name: key, value: val };
    })
    .filter(Boolean);

  const product: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name,
    description,
    sku: row.id,
    category: row.category ?? '',
    url: canonical,
    image: images.slice(0, 5).map((i) => absUrl(base, i)),
    brand: { '@type': 'Brand', name: brand },
    // manufacturer 与 brand 分开：B2B 采购方需要知道制造方是谁
    manufacturer: { '@type': 'Organization', name: brand, url: base + (lang === 'en' ? '/en/about' : '/about') },
  };
  if (additionalProperty.length) product.additionalProperty = additionalProperty;
  // 注意：不输出 offers / aggregateRating / review。这是询盘制 B2B 目录，
  // 没有公开价格也没有评价数据，凭空补会构成虚假结构化数据。

  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: lang === 'zh' ? '首页' : 'Home', item: `${base}${prefix || '/'}` },
      { '@type': 'ListItem', position: 2, name: lang === 'zh' ? '设备中心' : 'Catalog', item: `${base}${prefix}/equipment` },
      { '@type': 'ListItem', position: 3, name, item: canonical },
    ],
  };

  // 站点级实体锚点。此前全站没有任何 Organization 标记，品牌无法被引擎消歧。
  const organization = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${base}/#organization`,
    name: brand,
    alternateName: lang === 'zh' ? ['MINELINK EQUIPMENT', 'Minelink Equipment'] : ['矿联矿机'],
    url: base + '/',
    description: fallbackDesc,
  };

  tags.push(
    `<script type="application/ld+json">${jsonForScript(organization)}</script>`,
    `<script type="application/ld+json">${jsonForScript(product)}</script>`,
    `<script type="application/ld+json">${jsonForScript(crumbs)}</script>`
  );

  return { title, head: tags.filter(Boolean).map((t) => '    ' + t).join('\n') };
}

function inject(
  html: string,
  parts: { title: string; head: string; body: string; data: unknown; lang: Lang }
): string {
  let out = html;
  const langAttr = parts.lang === 'en' ? 'en' : 'zh-CN';
  out = out.replace(/<html\b([^>]*)>/i, (m, attrs: string) => {
    if (/\slang\s*=/i.test(attrs)) {
      return m.replace(/\slang\s*=\s*("|')(?:[^"']*)\1/i, ` lang="${langAttr}"`);
    }
    return `<html lang="${langAttr}"${attrs}>`;
  });

  const titleTag = `<title>${esc(parts.title)}</title>`;
  if (/<title>[\s\S]*?<\/title>/i.test(out)) out = out.replace(/<title>[\s\S]*?<\/title>/i, () => titleTag);
  else if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + '\n    ' + titleTag);

  out = out.replace(/<meta\s+name=["']description["'][^>]*>\s*/gi, () => '');
  out = out.replace(/<meta\s+name=["']keywords["'][^>]*>\s*/gi, () => '');
  out = out.includes('</head>')
    ? out.replace('</head>', () => parts.head + '\n  </head>')
    : out.replace(/<head[^>]*>/i, (m) => m + '\n  ' + parts.head);

  const rootRe = /<div id="root"(?:\s[^>]*)?>\s*<\/div>/i;
  out = rootRe.test(out)
    ? out.replace(rootRe, () => `<div id="root">${parts.body}\n    </div>`)
    : out.replace(/<body[^>]*>/i, (m) => m + parts.body);

  const dataTag = `<script type="application/json" id="${SSR_DATA_ID}">${jsonForScript(parts.data)}</script>`;
  out = out.includes('</body>')
    ? out.replace('</body>', () => '    ' + dataTag + '\n  </body>')
    : out + dataTag;

  return out;
}

export async function prerenderEquipment(c: Ctx, slug: string, lang: Lang): Promise<Response | null> {
  if (!slug || !SLUG_RE.test(slug)) return null;
  if (c.req.query('_prerender') === '0') return null;

  const [row, settings] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM equipment WHERE id = ? AND published = 1').bind(slug).first<EquipmentRow>(),
    c.env.DB.prepare("SELECT key, value FROM site_settings WHERE key IN ('site_name_zh','site_name_en','site_description_zh','site_description_en')").all<{ key: string; value: string }>(),
  ]);
  if (!row) return null;

  const tpl = await getTemplate(c);
  if (!tpl) return null;

  const sm = new Map((settings.results ?? []).map((r) => [r.key, String(r.value ?? '')]));
  const brand = (lang === 'zh' ? sm.get('site_name_zh') : sm.get('site_name_en')) || BRAND[lang];
  const fallbackDesc = (lang === 'zh' ? sm.get('site_description_zh') : sm.get('site_description_en')) || '';
  const base = siteUrl(c);
  const { title, head } = buildHead(row, lang, base, brand, fallbackDesc);
  const body = buildBody(row, lang, base);

  const data = {
    id: row.id,
    name: { zh: row.name_cn ?? '', en: row.name_en ?? '' },
    category: row.category ?? '',
    images: safeJson<string[]>(row.images, []),
    desc: { zh: row.desc_cn ?? '', en: row.desc_en ?? '' },
    features: { zh: safeJson<string[]>(row.features_cn, []), en: safeJson<string[]>(row.features_en, []) },
    specs: safeJson<unknown[]>(row.specs, []),
    modelTables: safeJson<unknown[]>(row.model_tables, []),
    intro: safeJson<unknown[]>(row.intro, []),
    seo: {
      title: { zh: row.seo_title_cn ?? '', en: row.seo_title_en ?? '' },
      desc: { zh: row.seo_desc_cn ?? '', en: row.seo_desc_en ?? '' },
      keywords: row.seo_keywords ?? '',
    },
    _lang: lang,
  };

  const html = inject(tpl, { title, head, body, data, lang });
  return c.html(html, 200, {
    'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400',
    'Content-Language': lang === 'zh' ? 'zh-CN' : 'en',
    'X-Prerender': 'equipment',
  });
}

/* ------------------------------------------------------------------ *
 * 静态/营销页边缘预渲染
 *
 * 与设备详情页同一套 inject 机制，但内容源是 llms.ts 的 STATIC_PAGES
 * （标题/描述/正文）加设备库的真实设备清单。此前这些路由直接回落到
 * ASSETS 的 SPA 壳，导致首页、设备目录、方案、支持、关于、FAQ 在原始
 * HTML 里正文为 0、标题全站同一个、无 canonical / hreflang / JSON-LD。
 * ------------------------------------------------------------------ */

type StaticListItem = {
  id: string;
  name_cn: string | null;
  name_en: string | null;
  category: string | null;
  desc_cn: string | null;
  desc_en: string | null;
};

const CATEGORY_ORDER = ['mobile', 'crushing', 'screening', 'washing', 'parts'] as const;

const categoryLabel = (v: string | null, lang: Lang): string =>
  (({
    mobile: lang === 'zh' ? '移动设备' : 'Mobile Equipment',
    crushing: lang === 'zh' ? '破碎设备' : 'Crushing Equipment',
    screening: lang === 'zh' ? '筛分设备' : 'Screening Equipment',
    washing: lang === 'zh' ? '洗砂与脱水设备' : 'Washing & Dewatering',
    parts: lang === 'zh' ? '配件' : 'Wear Parts',
  }) as Record<string, string>)[String(v ?? '')] ?? String(v ?? '');

/** 标题形如「设备选型 | 矿联矿机」，H1 取竖线前的页面名；首页保留整句 */
const pageHeading = (title: string, isHome: boolean): string => {
  if (isHome) return title;
  const i = title.indexOf('|');
  return i > 0 ? title.slice(0, i).trim() : title;
};

/** 把 URL 路径规整成 STATIC_PAGES 的 key + 语言 */
export function matchStaticPage(path: string): { key: string; lang: Lang } | null {
  const lang: Lang = path === '/en' || path.startsWith('/en/') ? 'en' : 'zh';
  let key = lang === 'en' ? path.slice(3) || '/' : path;
  if (key.length > 1) key = key.replace(/\/+$/, '');
  return Object.prototype.hasOwnProperty.call(STATIC_PAGES, key) ? { key, lang } : null;
}

function groupByCategory(rows: StaticListItem[]): { cat: string; items: StaticListItem[] }[] {
  const map = new Map<string, StaticListItem[]>();
  for (const r of rows) {
    const k = String(r.category ?? 'other');
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(r);
  }
  const ordered = [...map.entries()].sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a[0] as (typeof CATEGORY_ORDER)[number]);
    const ib = CATEGORY_ORDER.indexOf(b[0] as (typeof CATEGORY_ORDER)[number]);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return ordered.map(([cat, items]) => ({ cat, items }));
}

function buildStaticBody(
  key: string,
  meta: StaticPageMeta,
  lang: Lang,
  base: string,
  rows: StaticListItem[]
): string {
  const isHome = key === '/';
  const prefix = lang === 'en' ? '/en' : '';
  const h1 = pageHeading(lang === 'zh' ? meta.zhTitle : meta.enTitle, isHome);
  const desc = lang === 'zh' ? meta.zhDesc : meta.enDesc;
  const body = lang === 'zh' ? meta.zhBody : meta.enBody;

  const li = (href: string, label: string, note?: string) =>
    `            <li><a href="${attr(prefix + href)}">${esc(label)}</a>${note ? `<span class="item-note"> — ${esc(note)}</span>` : ''}</li>`;

  // 首页 / 目录页：输出真实设备清单，这是站点的「产品地图」，此前完全不可抓取
  let catalogHtml = '';
  if (isHome || key === '/equipment') {
    const groups = groupByCategory(rows);
    const blocks = groups
      .map((g) => {
        const nameOf = (r: StaticListItem) => (lang === 'zh' ? r.name_cn : r.name_en) || r.id;
        const noteOf = (r: StaticListItem) => excerpt(pick(r.desc_cn, r.desc_en, lang), 70);
        const items = g.items.map((r) => li('/equipment/' + encodeURIComponent(r.id), nameOf(r), noteOf(r))).join('\n');
        return `        <section class="catalog-group" id="cat-${attr(g.cat)}">
          <h2>${esc(categoryLabel(g.cat, lang))}</h2>
          <ul class="catalog-list">
${items}
          </ul>
        </section>`;
      })
      .join('\n');
    const heading = lang === 'zh' ? '设备目录' : 'Equipment Catalog';
    catalogHtml = `\n      <section class="detail-section" id="catalog" aria-labelledby="catalog-title"><h2 id="catalog-title">${esc(heading)}</h2>${blocks}\n      </section>`;
  }

  // 支持中心：列出四个真实专题
  let topicsHtml = '';
  if (key === '/support') {
    const topics = [
      '/support/equipment-selection',
      '/support/inspection-delivery',
      '/support/after-sales',
      '/support/spare-parts',
    ];
    const items = topics
      .map((t) => {
        const m = STATIC_PAGES[t];
        const title = lang === 'zh' ? m.zhTitle : m.enTitle;
        const note = lang === 'zh' ? m.zhDesc : m.enDesc;
        return li(t, pageHeading(title, false), note);
      })
      .join('\n');
    const heading = lang === 'zh' ? '支持专题' : 'Support Topics';
    topicsHtml = `\n      <section class="detail-section" id="topics" aria-labelledby="topics-title"><h2 id="topics-title">${esc(heading)}</h2>\n        <ul class="catalog-list">\n${items}\n        </ul>\n      </section>`;
  }

  // 站内导航：让抓取器沿真实链接走
  const navLabel = lang === 'zh' ? '相关页面' : 'Related Pages';
  const navItems = [
    li('/equipment', lang === 'zh' ? '设备中心' : 'Equipment Catalog'),
    li('/solutions', lang === 'zh' ? '行业方案' : 'Industry Solutions'),
    li('/support', lang === 'zh' ? '服务支持' : 'Support'),
    li('/about', lang === 'zh' ? '关于我们' : 'About Us'),
    li('/faq', lang === 'zh' ? '常见问题' : 'FAQ'),
  ].join('\n');

  return `\n      <main id="main-content" class="static-page" aria-labelledby="page-title"><div class="shell">
        <h1 id="page-title">${esc(h1)}</h1>
        <p class="desc">${esc(desc)}</p>
        <p>${esc(body)}</p>${catalogHtml}${topicsHtml}
        <nav class="detail-section" id="related" aria-labelledby="related-title"><h2 id="related-title">${esc(navLabel)}</h2>
          <ul class="catalog-list">
${navItems}
          </ul>
        </nav>
      </div></main>`;
}

function buildStaticHead(
  key: string,
  meta: StaticPageMeta,
  lang: Lang,
  base: string,
  brand: string,
  ogImage = ''
): { title: string; head: string } {
  const isHome = key === '/';
  const prefix = lang === 'en' ? '/en' : '';
  const title = lang === 'zh' ? meta.zhTitle : meta.enTitle;
  const description = lang === 'zh' ? meta.zhDesc : meta.enDesc;
  const canonical = base + (prefix + (key === '/' ? '' : key) || '/');
  const zhCanonical = base + (key === '/' ? '/' : key);
  const enCanonical = base + '/en' + (key === '/' ? '' : key);
  const altHref = lang === 'zh' ? enCanonical : zhCanonical;
  const locale = lang === 'zh' ? 'zh_CN' : 'en_US';

  const tags: string[] = [
    `<meta name="description" content="${attr(description)}" />`,
    `<link rel="canonical" href="${attr(canonical)}" />`,
    `<link rel="alternate" hreflang="zh" href="${attr(zhCanonical)}" />`,
    `<link rel="alternate" hreflang="en" href="${attr(enCanonical)}" />`,
    `<link rel="alternate" hreflang="x-default" href="${attr(zhCanonical)}" />`,
    `<meta property="og:type" content="${isHome ? 'website' : 'article'}" />`,
    `<meta property="og:site_name" content="${attr(brand)}" />`,
    `<meta property="og:title" content="${attr(title)}" />`,
    `<meta property="og:description" content="${attr(description)}" />`,
    `<meta property="og:url" content="${attr(canonical)}" />`,
    `<meta property="og:locale" content="${attr(locale)}" />`,
    ogImage ? `<meta property="og:image" content="${attr(ogImage)}" />` : '',
    ogImage ? `<meta name="twitter:image" content="${attr(ogImage)}" />` : '',
    `<meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${attr(title)}" />`,
    `<meta name="twitter:description" content="${attr(description)}" />`,
  ];

  // 站点级实体锚点：此前全站没有任何 Organization 标记
  const organization = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${base}/#organization`,
    name: brand,
    alternateName: lang === 'zh' ? ['MINELINK EQUIPMENT', 'Minelink Equipment'] : ['矿联矿机'],
    url: base + '/',
    description: description,
  };

  const webpage = {
    '@context': 'https://schema.org',
    '@type': isHome ? 'WebSite' : 'WebPage',
    '@id': canonical,
    url: canonical,
    name: title,
    inLanguage: lang === 'zh' ? 'zh-CN' : 'en',
    description,
    ...(isHome
      ? { publisher: { '@id': `${base}/#organization` } }
      : { isPartOf: { '@id': `${base}/#website` }, about: { '@id': `${base}/#organization` } }),
  };

  // 目录页补 ItemList，让设备集合对结构化数据消费者可见
  if (key === '/equipment') {
    (webpage as Record<string, unknown>).mainEntity = { '@type': 'ItemList', name: title, numberOfItems: undefined };
  }

  tags.push(
    `<script type="application/ld+json">${jsonForScript(organization)}</script>`,
    `<script type="application/ld+json">${jsonForScript(webpage)}</script>`
  );

  return { title, head: tags.filter(Boolean).map((t) => '    ' + t).join('\n') };
}

export async function prerenderStaticPage(c: Ctx, path: string): Promise<Response | null> {
  const matched = matchStaticPage(path);
  if (!matched) return null;
  if (c.req.query('_prerender') === '0') return null;

  const { key, lang } = matched;
  const meta = STATIC_PAGES[key];

  const [settings, rows] = await Promise.all([
    c.env.DB.prepare(
      "SELECT key, value FROM site_settings WHERE key IN ('site_name_zh','site_name_en','site_description_zh','site_description_en')"
    ).all<{ key: string; value: string }>(),
    key === '/' || key === '/equipment'
      ? c.env.DB.prepare(
          'SELECT id, name_cn, name_en, category, desc_cn, desc_en FROM equipment WHERE published = 1 ORDER BY sort ASC, id ASC'
        ).all<StaticListItem>()
      : Promise.resolve({ results: [] as StaticListItem[] }),
  ]);

  const tpl = await getTemplate(c);
  if (!tpl) return null;

  const sm = new Map((settings.results ?? []).map((r) => [r.key, String(r.value ?? '')]));
  const brand = (lang === 'zh' ? sm.get('site_name_zh') : sm.get('site_name_en')) || BRAND[lang];
  const fallbackDesc = (lang === 'zh' ? sm.get('site_description_zh') : sm.get('site_description_en')) || '';
  const base = siteUrl(c);

  // 首页分享卡：直接复用模板里已经 preload 的 Hero 图，避免在两处各写一遍路径
  const heroMatch = tpl.match(/<link[^>]+rel="preload"[^>]+href="([^"]+)"/i);
  const heroImage = key === '/' && heroMatch ? absUrl(base, heroMatch[1]) : '';

  const { title, head } = buildStaticHead(key, meta, lang, base, brand, heroImage);
  const body = buildStaticBody(key, meta, lang, base, rows.results ?? []);

  const html = inject(tpl, {
    title,
    head,
    body,
    data: { _static: key, _lang: lang, title, description: lang === 'zh' ? meta.zhDesc : meta.enDesc },
    lang,
  });

  return c.html(html, 200, {
    'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=86400',
    'Content-Language': lang === 'zh' ? 'zh-CN' : 'en',
    'X-Prerender': 'static',
  });
}
