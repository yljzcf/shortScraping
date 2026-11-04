/**
 * ShortScraping 局域网共享页脚本
 *
 * 只读浏览：首次拉取 /api/timeline 渲染，之后由 /api/events（SSE）通知刷新；
 * 页面回到前台时补拉一次，兜底断线期间漏掉的更新。渲染复用共享模块
 * TimelineRender（readOnly 模式，无任何操作按钮；封面点击在新标签页打开原站）。
 * 头部「中 / EN」切换卡片显示语言（v1.8.12），与弹窗同一套规则，选择记在本浏览器。
 * 头部放大镜搜索（v1.8.14）：判据与弹窗同一份（shared/drama-search.js），交互照弹窗；范围是共享页拿到的
 * 全部条目（/api/timeline 只给订阅内的，所以没有「已退订」），搜索词记在本浏览器、点「关闭搜索」才清。
 *
 * 三个入口（打开页面、SSE 版本通告、回到前台）都经 requestTimeline 拉取（v1.6.21）：
 * 同一时间只有一个拉取在途；在途期间 SSE 通告的新版本只记一笔，拉完若已渲染的还不是那个版本
 * 才补拉一次。旧写法打开页面就整表拉两次——init 拉一次，SSE 连上即发的首帧因 version 仍是 -1
 * 又拉一次（整表数 MB）。请求带 cache:'no-cache' 走条件请求，服务端内容未变回 304；
 * 响应 ETag 与上次渲染的相同时连 JSON 都不解析、不重渲染。
 */
(function () {
  'use strict';

  const state = {
    dramas: [],
    activeSource: null,
    // 卡片显示语言（v1.8.12）：'zh' | 'en'，头部「中 / EN」切换，记在本浏览器的 localStorage
    lang: 'zh',
    // 搜索（v1.8.14）：query 为生效中的词（空＝不在搜索态，记在 localStorage 的 shareSearch，用户点关闭才清）；
    // editing＝头部输入框展开但还没提交
    search: { editing: false, query: '' },
    version: -1,
    etag: null // 上次渲染所用响应的 ETag（服务端 W/"<内容指纹>-<版本>"）
  };

  // 拉取调度：inFlight 为在途拉取（含随后的补拉）；stale / staleVersion 记下在途期间 SSE 通告的
  // 最新版本（null＝帧解析失败、版本未知，拉完必补拉）
  const loader = { inFlight: null, stale: false, staleVersion: null };

  const elements = {};

  function init() {
    elements.container = document.querySelector('.timeline-container');
    elements.empty = document.getElementById('emptyState');
    elements.statusText = document.getElementById('statusText');
    elements.statsTotal = document.getElementById('statsTotal');
    elements.statsLastUpdate = document.getElementById('statsLastUpdate');
    elements.liveDot = document.getElementById('liveDot');
    elements.langButton = document.getElementById('btnLang');
    elements.header = document.querySelector('.header');
    elements.searchButton = document.getElementById('btnSearch');
    elements.search = {
      input: document.getElementById('searchInput'),
      submit: document.getElementById('btnSearchSubmit'),
      cancel: document.getElementById('btnSearchCancel'),
      resultBar: document.getElementById('searchResultBar'),
      resultText: document.getElementById('searchResultText'),
      close: document.getElementById('btnSearchClose')
    };
    // 空状态的默认文案以 share.html 为准，搜索没结果时换掉、关闭搜索再换回
    const emptyTitle = document.getElementById('emptyTitle');
    const emptyDesc = document.getElementById('emptyDesc');
    elements.emptyText = {
      title: emptyTitle,
      desc: emptyDesc,
      defaults: { title: emptyTitle.textContent, desc: emptyDesc.textContent }
    };
    // 标签条内容由 SiteTabs 动态渲染（分组折叠），这里只缓存容器
    elements.categoryTabs = document.getElementById('categoryTabs');

    state.lang = readLang();
    syncLangButton();
    elements.langButton.addEventListener('click', toggleLang);
    restoreSearch();
    bindSearchEvents();

    // 回到前台：断线期间可能漏了 SSE 通告，版本未知，空闲就拉一次（多半是 304）；在途则复用那次拉取
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) requestTimeline();
    });

    // 首次拉取不等 SSE 首帧：代理 / 企业网关拦掉 SSE 长连接时页面照样有数据
    requestTimeline();
    connectEvents();
  }

  /** 拉取入口：空闲就开拉；已有拉取在途则直接复用它（在途拉取本就是最新的请求）。 */
  function requestTimeline() {
    if (loader.inFlight) return loader.inFlight;
    loader.inFlight = (async () => {
      try {
        for (;;) {
          loader.stale = false;
          await loadTimeline();
          // 在途期间没有新通告，或通告的版本正是刚渲染的这版：不补拉
          if (!loader.stale || loader.staleVersion === state.version) break;
        }
      } finally {
        loader.inFlight = null;
      }
    })();
    return loader.inFlight;
  }

  /** SSE 通告了版本（null＝未知）：在途时只记下，拉完再比；空闲时与已渲染版本不同才拉。 */
  function onVersionAnnounced(version) {
    if (loader.inFlight) {
      loader.stale = true;
      loader.staleVersion = version;
      return;
    }
    if (version === null || version !== state.version) requestTimeline();
  }

  async function loadTimeline() {
    try {
      // no-cache：浏览器带 If-None-Match 回源校验，内容没变服务端只回 304（fetch 看到的仍是 200 + 缓存体）
      const response = await fetch('/api/timeline', { cache: 'no-cache' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const etag = response.headers.get('ETag');
      if (etag && etag === state.etag) {
        // 与已渲染的是同一份内容：整表 JSON 不解析、不重渲染，未读的响应体直接丢弃
        if (response.body) response.body.cancel().catch(() => {});
        return;
      }
      const data = await response.json();
      if (!data.ok) throw new Error(data.error || '接口返回失败');

      state.version = data.version;
      state.dramas = Array.isArray(data.dramas) ? data.dramas : [];
      state.etag = etag;
      render();
    } catch (e) {
      console.error('[ShortScraping Share] 数据加载失败:', e);
      elements.statusText.textContent = '数据加载失败，等待自动重试';
      // 状态栏已换成失败提示：下一次成功即使 ETag 没变也要重渲染一次，把统计文案换回来
      state.etag = null;
    }
  }

  // 显示语言记在本浏览器（每台手机各记各的）。无痕窗口、禁用站点数据时 localStorage 读写会抛错，
  // 那就每次都从中文开始，页面照常可用
  const LANG_STORAGE_KEY = 'shareLang';

  function readLang() {
    try {
      return TimelineRender.normalizeLang(localStorage.getItem(LANG_STORAGE_KEY));
    } catch (e) {
      return 'zh';
    }
  }

  function syncLangButton() {
    const label = TimelineRender.LANG_LABELS[state.lang];
    elements.langButton.textContent = label.text;
    elements.langButton.title = label.title;
  }

  function toggleLang() {
    state.lang = state.lang === 'zh' ? 'en' : 'zh';
    syncLangButton();
    try {
      localStorage.setItem(LANG_STORAGE_KEY, state.lang);
    } catch (e) {
      // 存不下只影响刷新后的默认值
    }
    render();
  }

  function setActiveSource(source) {
    if (!TimelineRender.CATEGORY_SOURCES.includes(source)) return;
    state.activeSource = source;
    render();
  }

  function render() {
    // 分组折叠标签条：同一时间只展开一组，收起组压成「‹ 代表 logo ›」胶囊。
    // 共享页读不到扩展存储，所以没有「固定 logo」，代表站点恒按「最近有更新」；
    // 也不做展开状态记忆（刷新即回到默认短剧组）。站点显隐同样不做过滤：
    // site-registry 登记的站点全部列出（共享页没有订阅信息，不传 visibleSites）。
    const layout = SiteTabs.resolveLayout({
      activeSource: state.activeSource,
      latestBySite: SiteTabs.latestUpdateBySite(state.dramas)
    });
    state.activeSource = layout.activeSource;

    SiteTabs.render(elements.categoryTabs, layout, {
      assetsBase: '/assets/icons',
      onSelectSite: setActiveSource,
      onExpandGroup: (group, representative) => setActiveSource(representative)
    });

    // 搜索结果跨站混排：source 记作 'search'，不套任何站点专属版式（Steam 双列等）
    const searching = isSearchActive();
    const visible = searching
      ? DramaSearch.searchDramas(state.dramas, state.search.query)
      : state.dramas.filter(d => TimelineRender.dramaSource(d) === state.activeSource);
    const hasData = TimelineRender.renderTimeline(elements.container, visible, {
      source: searching ? 'search' : state.activeSource,
      readOnly: true,
      lang: state.lang,
      // 命中词标亮：标签经同义词、跨语言命中的整枚标亮，命中另一种语言时卡片改双语，都由 timeline-render 按词判断
      highlightTerms: searching ? DramaSearch.parseQuery(state.search.query) : null,
      assetsBase: '/assets/icons',
      onOpenUrl: (url) => window.open(url, '_blank', 'noopener')
    });
    renderSearchChrome(visible.length);
    elements.empty.classList.toggle('hidden', hasData);
    updateStats(visible);
  }

  // —— 搜索（v1.8.14）：头部放大镜 → 输入框顶替标签条 → 提交后内容区换成全部订阅的搜索结果。
  // 交互照弹窗（src/popup/popup.js 的搜索段），匹配判据在 shared/drama-search.js ——
  const SEARCH_STORAGE_KEY = 'shareSearch';
  // 进搜索前看到的位置：关闭搜索时回到那里（共享页是整页滚动）
  let scrollBeforeSearch = 0;

  function isSearchActive() {
    return Boolean(state.search.query);
  }

  function bindSearchEvents() {
    const { input, submit, cancel, close } = elements.search;
    elements.searchButton.addEventListener('click', openSearchEditor);
    submit.addEventListener('click', submitSearch);
    cancel.addEventListener('click', cancelSearch);
    close.addEventListener('click', closeSearch);
    input.addEventListener('keydown', (e) => {
      // 中文输入法选字时的回车属于输入法，不是提交
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        submitSearch();
      } else if (e.key === 'Escape') {
        // type=search 的 Esc 默认清空输入框，这里接管成「取消」
        e.preventDefault();
        cancelSearch();
      }
    });
    // 还没搜过、输入框是空的就点到别处：当作取消，标签条回来
    input.addEventListener('blur', () => {
      if (state.search.editing && !isSearchActive() && !input.value.trim()) cancelSearch();
    });
  }

  /** 头部形态：编辑中或结果态时搜索条顶替标签条（CSS 按 .header.is-searching 切换）。 */
  function syncSearchHeader() {
    elements.header.classList.toggle('is-searching', state.search.editing || isSearchActive());
  }

  function openSearchEditor() {
    state.search.editing = true;
    elements.search.input.value = state.search.query;
    syncSearchHeader();
    elements.search.input.focus();
  }

  function submitSearch() {
    const { input } = elements.search;
    const query = String(input.value || '').trim();
    if (!query) {
      // 清空了再按搜索＝不搜了
      if (isSearchActive()) closeSearch();
      else cancelSearch();
      return;
    }
    state.search.editing = false;
    const changed = query !== state.search.query;
    if (changed) {
      if (!isSearchActive()) scrollBeforeSearch = window.scrollY;
      state.search.query = query;
      persistSearch(query);
    }
    input.value = query;
    // 手机上收起软键盘，结果不被挡住
    input.blur();
    syncSearchHeader();
    render();
    if (changed) window.scrollTo(0, 0); // 换了词从头看
  }

  /**
   * 取消（× / Esc）：
   * - 还没搜过：收起输入框，标签条回来；
   * - 结果态下改了一半的词：先退回当前词，结果不动（再按一次才关闭搜索）；
   * - 结果态、词没改：关闭搜索。
   */
  function cancelSearch() {
    const { input } = elements.search;
    if (isSearchActive()) {
      if (String(input.value || '').trim() !== state.search.query) {
        input.value = state.search.query;
        state.search.editing = false;
        return;
      }
      closeSearch();
      return;
    }
    state.search.editing = false;
    input.value = '';
    syncSearchHeader();
  }

  /** 关闭搜索：清掉记下的词，回到当前站点的时间线和进搜索前的位置。 */
  function closeSearch() {
    state.search.query = '';
    state.search.editing = false;
    elements.search.input.value = '';
    persistSearch('');
    syncSearchHeader();
    render();
    window.scrollTo(0, scrollBeforeSearch);
    scrollBeforeSearch = 0;
  }

  /** 打开页面时恢复上次没关的搜索。读不到（无痕 / 禁用站点数据）就当没有。 */
  function restoreSearch() {
    let query = '';
    try {
      query = String(localStorage.getItem(SEARCH_STORAGE_KEY) || '').trim();
    } catch (e) {
      return;
    }
    if (!query) return;
    state.search.query = query;
    elements.search.input.value = query;
    syncSearchHeader();
  }

  /** 搜索词记在本浏览器（每台设备各记各的），刷新、锁屏回来还在。 */
  function persistSearch(query) {
    try {
      if (query) localStorage.setItem(SEARCH_STORAGE_KEY, query);
      else localStorage.removeItem(SEARCH_STORAGE_KEY);
    } catch (e) {
      // 无痕 / 禁用站点数据：这次照常能搜，只是刷新后不记得
    }
  }

  /** 结果条与空状态文案跟着搜索态切换。 */
  function renderSearchChrome(count) {
    const searching = isSearchActive();
    const { resultBar, resultText } = elements.search;
    resultBar.classList.toggle('hidden', !searching);
    if (searching) {
      resultText.textContent = `搜索“${state.search.query}” · 共 ${count.toLocaleString()} 部`;
      resultText.title = '搜索全部订阅：标题、简介、标签与题材，中英文均可；多个词用空格隔开，须全部命中';
    }
    const { title, desc, defaults } = elements.emptyText;
    title.textContent = searching ? '没有找到匹配的条目' : defaults.title;
    desc.textContent = searching
      ? `订阅里没有同时包含「${DramaSearch.parseQuery(state.search.query).join('」「')}」的条目，换个词试试`
      : defaults.desc;
  }

  function updateStats(visible) {
    const total = visible.length;
    const translated = visible.filter(d => d.status === 'trans').length;
    const pending = total - translated;

    elements.statsTotal.textContent = `${total} 部`;

    let lastScrapeMs = 0;
    for (const drama of visible) {
      const ms = drama.scrapedAt ? new Date(drama.scrapedAt).getTime() : 0;
      if (ms > lastScrapeMs) lastScrapeMs = ms;
    }
    elements.statsLastUpdate.textContent = lastScrapeMs
      ? `抓取于 ${TimelineRender.formatRelativeTime(new Date(lastScrapeMs).toISOString())}`
      : '未抓取';

    elements.statusText.textContent = total === 0
      ? '暂无数据'
      : pending > 0
        ? `${translated} 已翻译, ${pending} 待翻译`
        : '全部已翻译';
  }

  function connectEvents() {
    const source = new EventSource('/api/events');

    // 连上即发的首帧与 init 的首次拉取撞车时：拉取在途只记下版本，拉完发现已渲染的就是它，不再重拉
    source.addEventListener('update', (event) => {
      let version = null;
      try {
        const payload = JSON.parse(event.data || '{}');
        if (Number.isInteger(payload.version)) version = payload.version;
      } catch (e) {
        // 帧坏了：版本未知，按「可能有更新」处理
      }
      onVersionAnnounced(version);
    });

    source.onopen = () => setLive(true);
    source.onerror = () => setLive(false); // EventSource 会按 retry 自动重连
  }

  function setLive(on) {
    elements.liveDot.classList.toggle('is-on', on);
    elements.liveDot.classList.toggle('is-off', !on);
    const text = on ? '实时同步已连接' : '连接中断，自动重连中…';
    elements.liveDot.title = text;
    elements.liveDot.setAttribute('aria-label', text); // 状态点无文本内容，屏读靠 aria-label
  }

  document.addEventListener('DOMContentLoaded', init);
})();
