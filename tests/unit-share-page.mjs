import './bootstrap.cjs';
// 局域网共享页 server/public/share.js 的拉取调度回归测试（v1.6.21，share.js 的第一个单测）。
//
// 背景：旧写法打开页面就整表拉两次——init 拉一次，SSE 连上即发的首帧因 state.version 仍是 -1 又拉一次；
// 拉取没有在途守卫，拉取期间每来一帧 SSE 就再并发一次整表请求；每次响应都整表 JSON 解析、整页重渲染。
// 现在三个入口（打开页面、SSE 版本通告、回到前台）都经 requestTimeline：
//   P1 打开页面只拉 1 次：首帧撞上在途的首次拉取、或拉完才到，都不再重拉；请求带 cache:'no-cache'。
//   P2 在途期间连来两帧新版本：只补拉 1 次；补拉拿到的就是通告版本时不再追加。
//   P3 响应 ETag 与上次渲染的相同（浏览器 304 转成的缓存体）：不解析 JSON、不重渲染，丢弃响应体。
//   P4 回到前台：空闲时拉 1 次、在途时复用；hidden 时不拉。SSE 通告已渲染的版本不拉，坏帧按未知版本拉。
//   P5 在途拉取失败：通告过的新版本在拉完后补拉 1 次，页面恢复；失败后同一 ETag 的响应也重渲染（状态栏换回统计）。
//   P6 SSE 被拦（EventSource 从不出帧）时首次拉取照样发生。
//   L  头部「中 / EN」（v1.8.12）：默认中文、点击切换并重渲染、选择记在 localStorage 的 shareLang、
//      localStorage 不可用时照常从中文开始；share.html 先载 genre-taxonomy 再载 timeline-render，同步服务白名单放行它。
//   S  头部放大镜搜索（v1.8.14，交互照弹窗）：跨站点出结果、source 记作 search、带标亮词；Esc / × 三态、输入法回车不提交、
//      空词提交＝关闭；搜索态下 SSE 来新数据结果跟着重算；没结果换空状态文案；搜索词记在 localStorage 的 shareSearch、
//      点关闭才清，localStorage 不可用照样能搜；share.html 载入顺序与白名单放行 /shared/drama-search.js。
//      判据用真实的 drama-search.js + genre-taxonomy.js（载进同一个 vm），只有 TimelineRender 是桩。
// 页面在 vm 里跑真实的 share.js；DOM 用 tests/dom-fixture.mjs 的元素树（share.js 的 querySelector /
// getElementById 真走选择器），fetch、EventSource、TimelineRender、SiteTabs 为桩。
// 用法：node tests/unit-share-page.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { el } from './dom-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARE_JS = fs.readFileSync(path.join(ROOT, 'server/public/share.js'), 'utf8');
const GENRE_TAXONOMY_JS = fs.readFileSync(path.join(ROOT, 'src/shared/genre-taxonomy.js'), 'utf8');
const DRAMA_SEARCH_JS = fs.readFileSync(path.join(ROOT, 'src/shared/drama-search.js'), 'utf8');

const results = [];
const check = (name, pass, detail = '') => results.push({ name, pass, detail });
// 让 fetch 桩兑现后的 await 链（requestTimeline → loadTimeline → response.json → render）走完
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

// share.html 的骨架（只留 share.js 用到的节点）。dom-fixture 的元素只读，share.js 还要写 textContent、
// 切 classList、setAttribute、读写输入框 value、focus / blur：按需补在实例上
function shareDocument() {
  const root = el('body', {}, [
    el('div', { class: 'app' }, [
      el('header', { class: 'header' }, [
        el('div', { class: 'category-tabs', id: 'categoryTabs' }),
        el('div', { class: 'search-bar', id: 'searchBar' }, [
          el('input', { class: 'search-input', id: 'searchInput' }),
          el('button', { class: 'search-submit', id: 'btnSearchSubmit' }, [], '搜索'),
          el('button', { class: 'btn-icon search-cancel', id: 'btnSearchCancel' })
        ]),
        el('div', { class: 'header-actions' }, [
          el('button', { class: 'btn-icon', id: 'btnSearch' }),
          el('button', { class: 'btn-lang', id: 'btnLang' }, [], '中'),
          el('span', { class: 'live-dot', id: 'liveDot' })
        ])
      ]),
      el('main', { class: 'content' }, [
        el('div', { id: 'searchResultBar', class: 'search-result-bar hidden' }, [
          el('span', { id: 'searchResultText', class: 'search-result-text' }),
          el('button', { id: 'btnSearchClose', class: 'search-close' }, [], '关闭搜索')
        ]),
        el('div', { class: 'timeline-container' }),
        el('div', { id: 'emptyState', class: 'empty-state hidden' }, [
          el('h3', { id: 'emptyTitle' }, [], '暂无监控数据'),
          el('p', { id: 'emptyDesc' }, [], '该分类下还没有数据；请在主机的扩展中完成抓取后再来查看')
        ])
      ]),
      el('footer', { class: 'footer' }, [
        el('span', { id: 'statusText' }, [], '连接中…'),
        el('span', { id: 'statsTotal' }, [], '0 部'),
        el('span', { id: 'statsLastUpdate' }, [], '未更新')
      ])
    ])
  ]);
  for (const node of [root, ...root.descendants()]) {
    Object.defineProperty(node, 'textContent', { value: node.ownText, writable: true });
    node.setAttribute = (name, value) => { node.attrs[name] = String(value); };
    node.listeners = {};
    node.addEventListener = (type, fn) => { (node.listeners[type] ||= []).push(fn); };
    node.click = () => { for (const fn of node.listeners.click || []) fn({ type: 'click' }); };
    // 派发键盘 / 失焦等事件：extra 里给 key、isComposing 等字段
    node.fire = (type, extra = {}) => { for (const fn of node.listeners[type] || []) fn({ type, preventDefault() {}, ...extra }); };
    node.focused = false;
    node.focus = () => { node.focused = true; };
    node.blur = () => { if (!node.focused) return; node.focused = false; node.fire('blur'); };
    if (node.tagName === 'input') node.value = '';
    node.classList = {
      contains: name => String(node.attrs.class || '').split(/\s+/).includes(name),
      toggle(name, force) {
        const set = new Set(String(node.attrs.class || '').split(/\s+/).filter(Boolean));
        const on = force === undefined ? !set.has(name) : !!force;
        if (on) set.add(name); else set.delete(name);
        node.attrs.class = [...set].join(' ');
        return on;
      }
    };
  }
  const listeners = {};
  return {
    hidden: false,
    listeners,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type) { for (const fn of listeners[type] || []) fn({ type }); },
    querySelector: selector => root.querySelector(selector),
    getElementById: id => root.querySelector(`[id="${id}"]`)
  };
}

/** 本浏览器的 localStorage 桩：多次 openPage 传同一个就是「刷新页面」。 */
function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: key => (key in data ? data[key] : null),
    setItem: (key, value) => { data[key] = String(value); },
    removeItem: key => { delete data[key]; }
  };
}

/** 打开一页：跑 share.js、派发 DOMContentLoaded。返回可观测的桩与操纵手柄。 */
function openPage({ eventSource = true, localStorage = memoryStorage() } = {}) {
  const page = { fetches: [], sources: [], renders: [], scrolls: [], jsonCalls: 0, cancels: 0, errors: [] };
  const document = shareDocument();
  page.document = document;
  // 共享页整页滚动：scrollTo 记下来供断言，scrollWindow 模拟用户翻页
  const win = { open() {}, scrollY: 0, scrollTo(x, y) { page.scrolls.push(y); win.scrollY = y; } };
  page.scrollWindow = y => { win.scrollY = y; };

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      page.sources.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(data) {
      const text = typeof data === 'string' ? data : JSON.stringify(data);
      for (const fn of this.listeners.update || []) fn({ data: text });
    }
  }

  const context = vm.createContext({
    document,
    window: win,
    console: { log() {}, warn() {}, error: (...args) => page.errors.push(args.map(String).join(' ')) },
    fetch: (url, init) => new Promise((resolve, reject) => page.fetches.push({ url, init, resolve, reject })),
    EventSource: eventSource ? FakeEventSource : class { addEventListener() {} },
    localStorage,
    TimelineRender: {
      CATEGORY_SOURCES: ['imdb', 'reelshort'],
      dramaSource: drama => (drama.source === 'reelshort' ? 'reelshort' : 'imdb'),
      LANG_LABELS: { zh: { text: '中', title: '当前中文' }, en: { text: 'EN', title: '当前英文' } },
      normalizeLang: lang => (lang === 'en' ? 'en' : 'zh'),
      renderTimeline: (container, visible, opts) => {
        page.renders.push({ count: visible.length, source: opts.source, lang: opts.lang, ids: visible.map(d => d.id), terms: opts.highlightTerms });
        return visible.length > 0;
      },
      formatRelativeTime: () => '刚刚'
    },
    SiteTabs: {
      resolveLayout: ({ activeSource }) => ({ activeSource: activeSource || 'imdb' }),
      latestUpdateBySite: () => ({}),
      render() {}
    }
  });
  // 搜索判据用真的（share.html 同样先载 genre-taxonomy 再载 drama-search）
  vm.runInContext(GENRE_TAXONOMY_JS, context, { filename: 'src/shared/genre-taxonomy.js' });
  vm.runInContext(DRAMA_SEARCH_JS, context, { filename: 'src/shared/drama-search.js' });
  vm.runInContext(SHARE_JS, context, { filename: 'server/public/share.js' });
  document.fire('DOMContentLoaded');

  page.sse = () => page.sources[page.sources.length - 1];
  // 兑现第 i 次 fetch：version / etag / 条数可控；ETag 为 null 时不带该头；给了 dramas 就用它代替生成的 rows 条
  page.respond = async (i, { version, etag = `W/"${'a'.repeat(16)}-${version}"`, rows = 1, dramas: given = null }) => {
    const dramas = given || Array.from({ length: rows }, (_, n) => ({ id: `id${n}`, itemId: `tt${n}`, source: 'imdb', status: 'new', scrapedAt: '' }));
    page.fetches[i].resolve({
      ok: true,
      status: 200,
      headers: { get: name => (name.toLowerCase() === 'etag' ? etag : null) },
      json: async () => { page.jsonCalls++; return { ok: true, version, updatedAt: null, dramas }; },
      body: { cancel: async () => { page.cancels++; } }
    });
    await settle();
  };
  page.fail = async (i) => {
    page.fetches[i].reject(new TypeError('Failed to fetch'));
    await settle();
  };
  page.statusText = () => document.getElementById('statusText').textContent;
  return page;
}

// ---------- P1 打开页面只拉 1 次 ----------
{
  const page = openPage();
  const beforeFrame = page.fetches.length;
  page.sse().emit({ version: 3 });                 // 首帧撞上在途的首次拉取
  await settle();
  const whileInFlight = page.fetches.length;
  await page.respond(0, { version: 3 });
  check('P1a 打开页面（首帧在首次拉取途中到达）全程只拉 1 次', beforeFrame === 1 && whileInFlight === 1 && page.fetches.length === 1,
    JSON.stringify({ beforeFrame, whileInFlight, total: page.fetches.length }));
  check('P1b 拉的是 /api/timeline，带 cache:\'no-cache\'（条件请求，服务端可回 304）',
    page.fetches[0].url === '/api/timeline' && page.fetches[0].init?.cache === 'no-cache', JSON.stringify(page.fetches[0].init));
  check('P1c 渲染 1 次，SSE 连接照常建立', page.renders.length === 1 && page.sources.length === 1 && page.sse().url === '/api/events',
    JSON.stringify(page.renders));

  const late = openPage();
  await late.respond(0, { version: 5 });
  late.sse().emit({ version: 5 });                 // 首帧在首次拉取完成之后才到
  await settle();
  check('P1d 首帧在首次拉取完成后才到、版本相同：不再重拉', late.fetches.length === 1 && late.renders.length === 1,
    JSON.stringify({ fetches: late.fetches.length, renders: late.renders.length }));
}

// ---------- P2 在途期间连来两帧：只补拉 1 次 ----------
{
  const page = openPage();
  page.sse().emit({ version: 7 });
  page.sse().emit({ version: 8 });                 // 首次拉取途中又来两帧，且都比它拿到的新
  await settle();
  const whileInFlight = page.fetches.length;
  await page.respond(0, { version: 6 });
  const afterFirst = page.fetches.length;
  await page.respond(1, { version: 8 });
  check('P2a 首次拉取途中来两帧新版本：途中不并发，拉完只补拉 1 次', whileInFlight === 1 && afterFirst === 2 && page.fetches.length === 2,
    JSON.stringify({ whileInFlight, afterFirst, total: page.fetches.length }));
  check('P2b 补拉拿到通告的版本后不再追加，两次各渲染一次', page.renders.length === 2, JSON.stringify(page.renders));

  // 空闲后来一帧开拉，途中再来两帧：同样只补拉 1 次
  page.sse().emit({ version: 9 });
  await settle();
  page.sse().emit({ version: 10 });
  page.sse().emit({ version: 11 });
  await settle();
  const midway = page.fetches.length;
  await page.respond(2, { version: 9 });
  await page.respond(3, { version: 11 });
  check('P2c 空闲时收到新版本立即拉；途中再来两帧只补拉 1 次', midway === 3 && page.fetches.length === 4 && page.renders.length === 4,
    JSON.stringify({ midway, total: page.fetches.length, renders: page.renders.length }));
}

// ---------- P3 ETag 相同：不解析、不重渲染 ----------
{
  const page = openPage();
  const etag = `W/"${'b'.repeat(16)}-4"`;
  await page.respond(0, { version: 4, etag, rows: 3 });
  const jsonAfterFirst = page.jsonCalls;
  page.sse().emit({ version: 5 });                 // 版本通告变了，但响应还是同一份内容（如代理缓存 / 浏览器 304）
  await settle();
  await page.respond(1, { version: 4, etag, rows: 3 });
  check('P3a 响应 ETag 与上次渲染的相同：不解析 JSON、不重渲染', page.fetches.length === 2 && page.renders.length === 1
    && page.jsonCalls === jsonAfterFirst && jsonAfterFirst === 1, JSON.stringify({ renders: page.renders.length, json: page.jsonCalls }));
  check('P3b 未读的响应体被丢弃（不留着整表下载）', page.cancels === 1, String(page.cancels));

  page.document.fire('visibilitychange');          // hidden 缺省 false＝回到前台
  await settle();
  await page.respond(2, { version: 4, etag, rows: 3 });
  check('P3c 回到前台的补拉命中同一 ETag：照样不重渲染', page.fetches.length === 3 && page.renders.length === 1 && page.jsonCalls === 1,
    JSON.stringify({ fetches: page.fetches.length, renders: page.renders.length }));

  const changed = `W/"${'c'.repeat(16)}-6"`;
  page.sse().emit({ version: 6 });
  await settle();
  await page.respond(3, { version: 6, etag: changed, rows: 4 });
  check('P3d ETag 变了照常解析并渲染', page.renders.length === 2 && page.renders[1].count === 4 && page.jsonCalls === 2,
    JSON.stringify(page.renders));

  const noEtag = openPage();
  await noEtag.respond(0, { version: 1, etag: null });
  noEtag.document.fire('visibilitychange');
  await settle();
  await noEtag.respond(1, { version: 1, etag: null });
  check('P3e 响应没有 ETag（旧服务端）时不跳过，照旧渲染', noEtag.renders.length === 2, String(noEtag.renders.length));
}

// ---------- P4 回到前台与 SSE 的其他分支 ----------
{
  const page = openPage();
  page.document.fire('visibilitychange');          // 首次拉取还在途：复用它
  await settle();
  const joined = page.fetches.length;
  await page.respond(0, { version: 2 });
  check('P4a 回到前台时已有拉取在途：复用，不另发请求', joined === 1 && page.fetches.length === 1, String(page.fetches.length));

  page.document.hidden = true;
  page.document.fire('visibilitychange');
  await settle();
  check('P4b 切到后台（hidden）不拉', page.fetches.length === 1, String(page.fetches.length));

  page.document.hidden = false;
  page.document.fire('visibilitychange');
  await settle();
  check('P4c 回到前台且空闲：拉 1 次', page.fetches.length === 2, String(page.fetches.length));
  await page.respond(1, { version: 2 });

  page.sse().emit({ version: 2 });                 // 断线重连后的首帧：就是已渲染的版本
  await settle();
  check('P4d SSE 通告已渲染的版本：不拉', page.fetches.length === 2, String(page.fetches.length));

  page.sse().emit('not json');
  await settle();
  check('P4e 坏帧（版本未知）：按可能有更新拉 1 次', page.fetches.length === 3, String(page.fetches.length));
  page.sse().emit({ version: 2 });                 // 坏帧触发的拉取在途时，又来一帧已渲染的版本
  await settle();
  await page.respond(2, { version: 2, etag: `W/"${'a'.repeat(16)}-2"` });
  check('P4f 在途期间通告的版本与拉完渲染的一致：不补拉', page.fetches.length === 3, String(page.fetches.length));
}

// ---------- P5 在途拉取失败 ----------
{
  const page = openPage();
  page.sse().emit({ version: 3 });
  await settle();
  await page.fail(0);
  const afterFail = page.fetches.length;
  check('P5a 首次拉取失败：状态栏提示，途中通告过的版本拉完后补拉 1 次', afterFail === 2 && /数据加载失败/.test(page.statusText()),
    JSON.stringify({ afterFail, status: page.statusText() }));
  await page.respond(1, { version: 3 });
  check('P5b 补拉成功后页面恢复渲染，不再追加', page.fetches.length === 2 && page.renders.length === 1, String(page.renders.length));

  const lonely = openPage();
  await lonely.fail(0);
  check('P5c 失败且途中无通告：不自己死循环重试（等 SSE / 回到前台）', lonely.fetches.length === 1, String(lonely.fetches.length));

  // 已渲染过的页面某次补拉失败（状态栏换成失败提示），下一次拿回的还是同一份内容：要重渲染把统计文案换回来
  page.document.fire('visibilitychange');
  await settle();
  await page.fail(2);
  const failedText = page.statusText();
  page.document.fire('visibilitychange');
  await settle();
  await page.respond(3, { version: 3, etag: `W/"${'a'.repeat(16)}-3"` });
  check('P5d 失败之后同一 ETag 的响应照样重渲染，状态栏回到统计文案',
    /数据加载失败/.test(failedText) && page.renders.length === 2 && !/数据加载失败/.test(page.statusText()),
    JSON.stringify({ failedText, renders: page.renders.length, now: page.statusText() }));
}

// ---------- P6 SSE 被拦 ----------
{
  const page = openPage({ eventSource: false });
  await page.respond(0, { version: 1 });
  check('P6 EventSource 从不出帧（代理拦掉 SSE）：首次拉取照样发生并渲染', page.fetches.length === 1 && page.renders.length === 1,
    JSON.stringify({ fetches: page.fetches.length, renders: page.renders.length }));
}

// ---------- L 头部「中 / EN」显示语言（v1.8.12） ----------
{
  const storage = memoryStorage();
  const page = openPage({ localStorage: storage });
  const button = page.document.getElementById('btnLang');
  await page.respond(0, { version: 1 });
  check('L1 默认中文：按钮显示「中」，渲染传 lang:zh', button.textContent === '中' && button.title === '当前中文'
    && page.renders.at(-1).lang === 'zh', JSON.stringify({ text: button.textContent, renders: page.renders }));

  button.click();
  check('L2 点击切到英文：按钮换成「EN」、立即重渲染、写入 localStorage 的 shareLang',
    button.textContent === 'EN' && page.renders.length === 2 && page.renders.at(-1).lang === 'en' && storage.data.shareLang === 'en',
    JSON.stringify({ text: button.textContent, renders: page.renders, stored: storage.data }));

  const reopened = openPage({ localStorage: storage });
  await reopened.respond(0, { version: 1 });
  check('L3 刷新页面：沿用上次的英文', reopened.document.getElementById('btnLang').textContent === 'EN'
    && reopened.renders.at(-1).lang === 'en', JSON.stringify(reopened.renders));

  const odd = openPage({ localStorage: memoryStorage({ shareLang: 'fr' }) });
  await odd.respond(0, { version: 1 });
  check('L4 存的值不认识：当中文', odd.renders.at(-1).lang === 'zh', JSON.stringify(odd.renders));

  const throwing = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('SecurityError'); } };
  const locked = openPage({ localStorage: throwing });
  await locked.respond(0, { version: 1 });
  locked.document.getElementById('btnLang').click();
  check('L5 localStorage 读写都抛错（无痕 / 禁用站点数据）：从中文开始，照样能切换、页面不报错',
    locked.renders[0].lang === 'zh' && locked.renders.at(-1).lang === 'en' && locked.errors.length === 0,
    JSON.stringify({ renders: locked.renders, errors: locked.errors }));
}
{
  const html = fs.readFileSync(path.join(ROOT, 'server/public/share.html'), 'utf8');
  const at = needle => html.indexOf(needle);
  check('L6 share.html：语言按钮在头部右侧、状态灯前；先载 genre-taxonomy 再载 timeline-render',
    at('id="btnLang"') > at('class="header-actions"') && at('id="btnLang"') < at('id="liveDot"')
      && at('src="/shared/genre-taxonomy.js"') > 0 && at('src="/shared/genre-taxonomy.js"') < at('src="/shared/timeline-render.js"'), '');
  check('L7 同步服务静态白名单放行 /shared/genre-taxonomy.js（漏了共享页的中文标签会退回英文）',
    /'\/shared\/genre-taxonomy\.js': \{ file: path\.join\(SHARED_DIR, 'genre-taxonomy\.js'\), type: 'text\/javascript; charset=utf-8' \}/
      .test(fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8')), '');
}

// ---------- S 头部放大镜搜索（v1.8.14） ----------
const SEARCH_DRAMAS = [
  { id: 'a', source: 'imdb', title: 'The Revenge of Alpha', titleZh: '阿尔法的复仇', description: 'Love and revenge.', genres: ['Revenge'], status: 'trans', scrapedAt: '' },
  { id: 'b', source: 'reelshort', title: 'Billionaire Bride', titleZh: '亿万新娘', description: 'A love contract.', genres: ['Billionaire'], status: 'trans', scrapedAt: '' },
  { id: 'c', source: 'reelshort', title: 'Moonlight Pack', titleZh: '月光狼群', description: 'Wolves.', genres: [], status: 'new', scrapedAt: '' },
  { id: 'd', source: 'imdb', title: 'Global Story', description: 'Around the world.', genres: [], status: 'new', scrapedAt: '' }
];
const isOn = (node, cls) => node.classList.contains(cls);
const press = (input, key, extra = {}) => input.fire('keydown', { key, ...extra });
{
  const storage = memoryStorage();
  const page = openPage({ localStorage: storage });
  const $ = id => page.document.getElementById(id);
  const header = page.document.querySelector('.header');
  const input = $('searchInput');
  await page.respond(0, { version: 1, dramas: SEARCH_DRAMAS });
  check('S0 平时按站点显示：渲染 imdb 的 2 部，结果条隐藏、头部不在搜索态',
    page.renders.at(-1).source === 'imdb' && page.renders.at(-1).ids.join() === 'a,d'
      && isOn($('searchResultBar'), 'hidden') && !isOn(header, 'is-searching'), JSON.stringify(page.renders));

  // 点放大镜：搜索条顶替标签条、输入框聚焦，还不重渲染
  const rendersBefore = page.renders.length;
  $('btnSearch').click();
  check('S1a 点放大镜：头部进 is-searching、输入框聚焦，不重渲染',
    isOn(header, 'is-searching') && input.focused && page.renders.length === rendersBefore, '');

  // 输入法选字的回车不提交
  input.value = 'Love';
  press(input, 'Enter', { isComposing: true });
  check('S1b 输入法选字中的回车（isComposing）不提交', page.renders.length === rendersBefore && !storage.data.shareSearch, '');

  press(input, 'Enter');
  const hit = page.renders.at(-1);
  check('S1c 回车提交：跨站点出结果（imdb + reelshort），source 记作 search，带归一后的标亮词',
    hit.source === 'search' && hit.ids.join() === 'a,b' && JSON.stringify(hit.terms) === '["love"]', JSON.stringify(hit));
  check('S1d 结果条显示「搜索“Love” · 共 2 部」，输入框收起软键盘（失焦），搜索词记进 shareSearch，回到顶部',
    !isOn($('searchResultBar'), 'hidden') && $('searchResultText').textContent === '搜索“Love” · 共 2 部'
      && !input.focused && isOn(header, 'is-searching') && storage.data.shareSearch === 'Love' && page.scrolls.at(-1) === 0,
    JSON.stringify({ text: $('searchResultText').textContent, stored: storage.data, scrolls: page.scrolls }));

  // 搜索态下 SSE 来了新数据：结果按新数据重算
  page.sse().emit({ version: 2 });
  await settle();
  await page.respond(1, { version: 2, dramas: [...SEARCH_DRAMAS, { id: 'e', source: 'reelshort', title: 'New Love', description: '', genres: [], status: 'new', scrapedAt: '' }] });
  check('S3 搜索态下 SSE 通告新版本：重拉后结果按新数据重算（多出新卡），仍是搜索结果',
    page.renders.at(-1).source === 'search' && page.renders.at(-1).ids.join() === 'a,b,e'
      && $('searchResultText').textContent === '搜索“Love” · 共 3 部', JSON.stringify(page.renders.at(-1)));

  // 改了一半按 Esc：退回当前词，结果不动；再按 Esc：关闭搜索
  const beforeEsc = page.renders.length;
  input.value = 'lov';
  press(input, 'Escape');
  check('S2a 结果态下改了一半按 Esc：输入框退回当前词，结果不动、仍在搜索态',
    input.value === 'Love' && page.renders.length === beforeEsc && isOn(header, 'is-searching') && storage.data.shareSearch === 'Love', input.value);
  press(input, 'Escape');
  check('S2b 词没改再按 Esc：关闭搜索，回到站点时间线、结果条隐藏、shareSearch 删掉',
    page.renders.at(-1).source === 'imdb' && page.renders.at(-1).terms === null && !isOn(header, 'is-searching')
      && isOn($('searchResultBar'), 'hidden') && !('shareSearch' in storage.data) && input.value === '',
    JSON.stringify({ last: page.renders.at(-1), stored: storage.data }));

  // 还没搜过：点放大镜再按 ×，只收起输入框
  const beforeCancel = page.renders.length;
  $('btnSearch').click();
  $('btnSearchCancel').click();
  check('S2c 还没搜过点 ×：收起输入框、标签条回来，不重渲染', !isOn(header, 'is-searching') && page.renders.length === beforeCancel, '');

  // 还没搜过、输入框空着就点到别处：当作取消
  $('btnSearch').click();
  input.blur();
  check('S2d 还没搜过、空输入框失焦：当作取消', !isOn(header, 'is-searching') && page.renders.length === beforeCancel, '');

  // 用「搜索」按钮提交；结果态下清空再提交＝关闭
  $('btnSearch').click();
  input.value = '总裁';
  $('btnSearchSubmit').click();
  check('S2e 点「搜索」按钮提交：中文同义词「总裁」经类型标签体系命中 Billionaire 那部',
    page.renders.at(-1).source === 'search' && page.renders.at(-1).ids.join() === 'b', JSON.stringify(page.renders.at(-1)));
  $('btnSearch').click();
  input.value = '   ';
  $('btnSearchSubmit').click();
  check('S2f 结果态下清空再提交：关闭搜索', page.renders.at(-1).source === 'imdb' && !isOn(header, 'is-searching')
    && !('shareSearch' in storage.data), JSON.stringify(page.renders.at(-1)));
}
{
  // 关闭搜索回到进搜索前的位置
  const page = openPage();
  const $ = id => page.document.getElementById(id);
  await page.respond(0, { version: 1, dramas: SEARCH_DRAMAS });
  page.scrollWindow(420);
  $('btnSearch').click();
  $('searchInput').value = 'love';
  $('btnSearchSubmit').click();
  page.scrollWindow(900);                          // 在结果里往下翻
  $('btnSearchClose').click();
  check('S2g 新搜一个词回到顶部；点「关闭搜索」回到进搜索前的位置',
    JSON.stringify(page.scrolls) === '[0,420]', JSON.stringify(page.scrolls));
}
{
  // 没结果：空状态换文案；关闭后换回默认
  const page = openPage();
  const $ = id => page.document.getElementById(id);
  await page.respond(0, { version: 1, dramas: SEARCH_DRAMAS });
  $('btnSearch').click();
  $('searchInput').value = 'love zzz';
  press($('searchInput'), 'Enter');
  check('S4a 没有结果：显示空状态，标题与说明换成搜索口径（列出全部词）',
    !isOn($('emptyState'), 'hidden') && $('emptyTitle').textContent === '没有找到匹配的条目'
      && $('emptyDesc').textContent === '订阅里没有同时包含「love」「zzz」的条目，换个词试试'
      && $('searchResultText').textContent === '搜索“love zzz” · 共 0 部', $('emptyDesc').textContent);
  $('btnSearchClose').click();
  check('S4b 关闭搜索：空状态文案换回 share.html 的默认', $('emptyTitle').textContent === '暂无监控数据'
    && $('emptyDesc').textContent.startsWith('该分类下还没有数据') && isOn($('emptyState'), 'hidden'), $('emptyTitle').textContent);
}
{
  // 刷新页面：上次没关的搜索还在
  const storage = memoryStorage({ shareSearch: ' love ' });
  const page = openPage({ localStorage: storage });
  const header = page.document.querySelector('.header');
  const restoredBeforeData = isOn(header, 'is-searching') && page.document.getElementById('searchInput').value === 'love';
  await page.respond(0, { version: 1, dramas: SEARCH_DRAMAS });
  check('S5a 刷新页面：打开即是上次的搜索（头部搜索态、输入框带词），数据到了直接渲染结果',
    restoredBeforeData && page.renders.length === 1 && page.renders[0].source === 'search' && page.renders[0].ids.join() === 'a,b',
    JSON.stringify(page.renders));

  const throwing = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('SecurityError'); },
    removeItem() { throw new Error('SecurityError'); }
  };
  const locked = openPage({ localStorage: throwing });
  const $ = id => locked.document.getElementById(id);
  await locked.respond(0, { version: 1, dramas: SEARCH_DRAMAS });
  $('btnSearch').click();
  $('searchInput').value = 'love';
  $('btnSearchSubmit').click();
  const searched = locked.renders.at(-1);
  $('btnSearchClose').click();
  check('S5b localStorage 读写删都抛错：照样能搜、能关，页面不报错',
    searched.source === 'search' && searched.ids.join() === 'a,b' && locked.renders.at(-1).source === 'imdb' && locked.errors.length === 0,
    JSON.stringify({ searched, errors: locked.errors }));
}
{
  const html = fs.readFileSync(path.join(ROOT, 'server/public/share.html'), 'utf8');
  const at = needle => html.indexOf(needle);
  check('S6a share.html：搜索条在标签条后、头部按钮前；放大镜在「中 / EN」前；结果条在时间线容器前',
    at('id="searchBar"') > at('id="categoryTabs"') && at('id="searchBar"') < at('class="header-actions"')
      && at('id="btnSearch"') > at('class="header-actions"') && at('id="btnSearch"') < at('id="btnLang"')
      && at('id="searchResultBar"') > 0 && at('id="searchResultBar"') < at('class="timeline-container"'), '');
  check('S6b share.html 载入顺序：genre-taxonomy → drama-search → share.js',
    at('src="/shared/genre-taxonomy.js"') > 0 && at('src="/shared/genre-taxonomy.js"') < at('src="/shared/drama-search.js"')
      && at('src="/shared/drama-search.js"') < at('src="/public/share.js"'), '');
  check('S6c 同步服务静态白名单放行 /shared/drama-search.js（漏了共享页一搜就报错）',
    /'\/shared\/drama-search\.js': \{ file: path\.join\(SHARED_DIR, 'drama-search\.js'\), type: 'text\/javascript; charset=utf-8' \}/
      .test(fs.readFileSync(path.join(ROOT, 'server/sync-server.js'), 'utf8')), '');
}

console.log(results.map(r => `${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `   [${r.detail}]`}`).join('\n'));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
