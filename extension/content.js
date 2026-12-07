// ==UserScript==
// @name         YouTube 双字幕（原语言 + 中文）
// @name:en      YouTube Dual Subtitles (Original + Chinese)
// @namespace    https://github.com/yt-dual-subs
// @version      1.3.2
// @description  在 YouTube 上同时显示两行字幕：原语言字幕 + 中文。完全使用 YouTube 自带的字幕轨与官方自动翻译（tlang），不调用任何第三方翻译接口。
// @author       -
// @match        https://www.youtube.com/*
// @icon         https://www.youtube.com/favicon.ico
// @run-at       document-start
// @grant        none
// @inject-into  page
// @noframes
// @license      MIT
// ==/UserScript==

/*
 * 工作原理
 * ---------
 * 1. 从播放器（#movie_player.getPlayerResponse()）读取 captionTracks，得到每语言字幕的 baseUrl。
 *    baseUrl 里的 lang / tlang 参数不在签名范围（sparams）内，所以可以自由替换：
 *      - 原语言：直接用 baseUrl            -> YouTube 提供的原始字幕 / 自动识别字幕
 *      - 中文  ：baseUrl + &tlang=zh-Hans  -> YouTube 官方"自动翻译"字幕
 * 2. 取回的 json3 按时间轴解析成 cue 列表，用 requestAnimationFrame 跟 video.currentTime 对齐，
 *    自己渲染两行字幕，并隐藏 YouTube 原生字幕避免重影。
 * 3. 如果直连返回空（YouTube 对部分 IP / 自动化会话会返回 0 字节），退化为"抓包复用"：
 *    监听页面自己发出的 /api/timedtext 请求，拿到它带签名的 URL 后改 lang/tlang 重放。
 * 4. 全程零外部请求、零账号、零 API Key。
 */

(function () {
  'use strict';

  if (window.__ytdsLoaded) return;
  window.__ytdsLoaded = true;

  /* ------------------------------------------------------------------ *
   * 0. 常量与设置
   * ------------------------------------------------------------------ */

  const VERSION = '1.3.2';
  const STORAGE_KEY = 'ytds.settings.v1';

  const DEFAULTS = {
    enabled: true,
    origLang: 'auto',      // 'auto' 或具体语言码
    secondLang: 'zh-Hans', // 'zh-Hans' | 'zh-Hant' | 'en' | ... | 'off'
    missingOrig: 'show',   // 原声语言没有字幕轨时：'show' 显示现有轨 / 'zh' 只显示中文
    size: 26,              // 主字幕字号（px @ 540p 高度基准）
    bottom: 11,            // 距播放器底部百分比
    offset: 0,             // 时间偏移（秒）
    hideNative: true,      // 隐藏 YouTube 原生字幕
    bg: true,              // 字幕背景条
    swap: false,           // 交换上下两行
    showSecond: true
  };

  const SECOND_LANGS = [
    ['zh-Hans', '中文（简体）'],
    ['zh-Hant', '中文（繁體）'],
    ['en', '英语'],
    ['ja', '日语'],
    ['ko', '韩语'],
    ['es', '西班牙语'],
    ['fr', '法语'],
    ['de', '德语'],
    ['ru', '俄语'],
    ['off', '关闭第二行']
  ];

  const LANG_NAMES = {
    'zh-Hans': '中文（简体）', 'zh-Hant': '中文（繁體）', 'zh-CN': '中文（中国）', 'zh-TW': '中文（台灣）',
    en: '英语', ja: '日语', ko: '韩语', es: '西班牙语', fr: '法语', de: '德语', ru: '俄语',
    pt: '葡萄牙语', it: '意大利语', ar: '阿拉伯语', hi: '印地语', th: '泰语', vi: '越南语',
    id: '印尼语', tr: '土耳其语', nl: '荷兰语', pl: '波兰语', sv: '瑞典语', uk: '乌克兰语'
  };

  function loadSettings() {
    const s = Object.assign({}, DEFAULTS);
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) Object.assign(s, JSON.parse(raw) || {});
    } catch (e) { /* ignore */ }
    return s;
  }

  function saveSettings() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
  }

  let settings = loadSettings();

  /* ------------------------------------------------------------------ *
   * 1. 运行时状态
   * ------------------------------------------------------------------ */

  const state = {
    videoId: null,
    loading: false,
    loadToken: 0,
    tracks: [],            // 原始 captionTracks
    firstTrack: null,
    secondLang: null,
    secondSource: '',
    pickWarn: '',
    hideFirst: false,
    firstCues: [],
    secondCues: [],
    firstCursor: null,
    secondCursor: null,
    lastFirst: '',
    lastSecond: '',
    mounted: false,
    controlsOn: null,
    hinted: false,
    status: '',
    retryTimer: 0
  };

  let shadow = null;
  let host = null;
  let elLines = null;
  let elTop = null;
  let elBottom = null;
  let elToast = null;
  let elPanel = null;
  let rafId = 0;

  const debug = (...a) => { if (window.__ytdsDebug) console.log('[ytds]', ...a); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ------------------------------------------------------------------ *
   * 2. 抓包钩子（直连失败时的兜底）
   * ------------------------------------------------------------------ */

  const captured = []; // { videoId, lang, tlang, url, text, ts }

  function parseTimedtextUrl(raw) {
    try {
      const u = new URL(raw, location.origin);
      if (u.pathname.indexOf('/api/timedtext') < 0) return null;
      return {
        raw: u.toString(),
        videoId: u.searchParams.get('v') || '',
        lang: u.searchParams.get('lang') || '',
        tlang: u.searchParams.get('tlang') || ''
      };
    } catch (e) {
      return null;
    }
  }

  function rememberCaptured(rawUrl, text) {
    if (!text || !text.trim()) return;
    const info = parseTimedtextUrl(rawUrl);
    if (!info || !info.videoId) return;
    if (captured.some((c) => c.url === info.raw)) return;
    captured.push({ videoId: info.videoId, lang: info.lang, tlang: info.tlang, url: info.raw, text: text, ts: Date.now() });
    while (captured.length > 40) captured.shift();
    debug('captured', info.videoId, info.lang, info.tlang, text.length);
  }

  (function hookFetch() {
    const orig = window.fetch;
    if (typeof orig !== 'function') return;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const p = orig.apply(this, arguments);
      if (url && url.indexOf('/api/timedtext') >= 0) {
        p.then((res) => {
          try {
            res.clone().text().then((t) => rememberCaptured(url, t)).catch(() => {});
          } catch (e) { /* ignore */ }
        }).catch(() => {});
      }
      return p;
    };
  })();

  (function hookXhr() {
    const XHR = window.XMLHttpRequest;
    if (!XHR || !XHR.prototype) return;
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      try { this.__ytdsUrl = String(url); } catch (e) { /* ignore */ }
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      const url = this.__ytdsUrl;
      if (url && url.indexOf('/api/timedtext') >= 0) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') rememberCaptured(url, this.responseText);
          } catch (e) { /* ignore */ }
        });
      }
      return origSend.apply(this, arguments);
    };
  })();

  /* ------------------------------------------------------------------ *
   * 3. 页面 / 播放器读取
   * ------------------------------------------------------------------ */

  function getPlayer() {
    return document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
  }

  function getVideo() {
    const p = getPlayer();
    const v = p ? p.querySelector('video') : null;
    return v || document.querySelector('video');
  }

  function getPlayerResponse() {
    const p = getPlayer();
    if (p && typeof p.getPlayerResponse === 'function') {
      try {
        const r = p.getPlayerResponse();
        if (r && r.videoDetails && r.videoDetails.videoId) return r;
      } catch (e) { /* ignore */ }
    }
    const g = window.ytInitialPlayerResponse;
    if (g && g.videoDetails && g.videoDetails.videoId) return g;
    return null;
  }

  function getCaptionTracks(pr) {
    const r = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer;
    const list = r && r.captionTracks;
    return Array.isArray(list) ? list : [];
  }

  const normLang = (c) => String(c || '').toLowerCase();
  const isZh = (c) => /^zh(-|$)/i.test(String(c || ''));
  const mainLang = (c) => normLang(c).split('-')[0];

  function sameLang(a, b) {
    if (!a || !b) return false;
    const x = normLang(a), y = normLang(b);
    return x === y || mainLang(x) === mainLang(y);
  }

  function langLabel(code) {
    const c = String(code || '');
    return LANG_NAMES[c] || LANG_NAMES[mainLang(c)] || c || '未知';
  }

  // YouTube 会按界面语言给出字幕轨名称（如"英语""英语（自动生成）"），优先用它
  function trackName(t) {
    if (!t || !t.name) return '';
    if (typeof t.name === 'string') return t.name;
    if (t.name.simpleText) return t.name.simpleText;
    if (Array.isArray(t.name.runs)) {
      return t.name.runs.map((r) => (r && r.text) || '').join('');
    }
    return '';
  }

  function trackLabel(t) {
    return trackName(t) || langLabel(t && t.languageCode);
  }

  function secondLabel(code) {
    for (let i = 0; i < SECOND_LANGS.length; i++) {
      if (SECOND_LANGS[i][0] === code) return SECOND_LANGS[i][1];
    }
    return langLabel(code);
  }

  // 当 YouTube 没有给出音频语言信息（多见于 TED 这类多语字幕视频）时，用标题的书写系统猜一下
  function guessLangFromTitle(title) {
    const t = String(title || '');
    if (!t) return '';
    const tests = [
      ['ja', /[\u3040-\u30ff]/g],
      ['ko', /[\uac00-\ud7af]/g],
      ['zh', /[\u4e00-\u9fff]/g],
      ['ru', /[\u0400-\u04ff]/g],
      ['ar', /[\u0600-\u06ff]/g],
      ['hi', /[\u0900-\u097f]/g],
      ['th', /[\u0e00-\u0e7f]/g],
      ['el', /[\u0370-\u03ff]/g],
      ['he', /[\u0590-\u05ff]/g]
    ];
    for (let i = 0; i < tests.length; i++) {
      const m = t.match(tests[i][1]);
      if (m && m.length >= 1) return tests[i][0];
    }
    return 'en';
  }

  // 同一门语言里优先人工字幕（有标点、断句好），没有再退回自动识别
  function pickByLang(tracks, lang) {
    if (!lang) return null;
    const exact = tracks.filter((t) => normLang(t.languageCode) === normLang(lang));
    if (exact.length) return exact.find((t) => t.kind !== 'asr') || exact[0];
    const main = tracks.filter((t) => mainLang(t.languageCode) === mainLang(lang));
    if (main.length) return main.find((t) => t.kind !== 'asr') || main[0];
    return null;
  }

  // 播放器实际在播的那条音轨的语言。
  // 自动配音的视频（Fox News / TED 这类）会有十几条 asr 轨，第一条往往是阿拉伯语，
  // 只有 audioTrackId（如 "en-US.4"）才说得清到底在说哪门语言。
  function playingAudioTrack(pr) {
    const r = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer;
    const list = (r && r.audioTracks) || [];
    if (!list.length) return null;
    const idx = r && typeof r.defaultAudioTrackIndex === 'number' ? r.defaultAudioTrackIndex : -1;
    if (idx >= 0 && list[idx] && list[idx].audioTrackId) return list[idx];
    return list.find((a) => a && a.audioTrackId && a.hasDefaultTrack) ||
           list.find((a) => a && a.audioTrackId) || null;
  }

  function audioLangOf(pr) {
    const at = playingAudioTrack(pr);
    const id = at && at.audioTrackId ? String(at.audioTrackId) : '';
    const lang = id.split('.')[0];
    if (!lang || lang === 'und') return '';
    return lang;
  }

  // streamingData 里所有音轨（自动配音视频会有十几条），其中 audioIsDefault 的那条就是原声，
  // displayName 通常带「原始」后缀，例如 en-US.4 = "英语 (US)原始"
  function streamingAudioTracks(pr) {
    const af = (pr && pr.streamingData && pr.streamingData.adaptiveFormats) || [];
    const seen = {};
    const out = [];
    for (let i = 0; i < af.length; i++) {
      const at = af[i] && af[i].audioTrack;
      if (!at || !at.id || seen[at.id]) continue;
      seen[at.id] = 1;
      out.push({ id: String(at.id), name: at.displayName || '', isDefault: at.audioIsDefault === true });
    }
    return out;
  }

  // 「原声」的语言：优先 audioIsDefault，其次正在播放的音轨
  function originalAudioLangOf(pr) {
    const list = streamingAudioTracks(pr);
    const def = list.find((a) => a.isDefault);
    if (def) {
      const lang = def.id.split('.')[0];
      if (lang && lang !== 'und') return lang;
    }
    return audioLangOf(pr);
  }

  // 中文简繁归一：zh-Hans / zh-CN / zh 算简体，zh-Hant / zh-TW / zh-HK 算繁体
  function zhVariantOf(code) {
    const c = normLang(code);
    if (c.indexOf('zh') !== 0) return '';
    return /hant|tw|hk|mo/.test(c) ? 'hant' : 'hans';
  }

  // 视频自带的目标语言字幕轨（manualOnly=true 时只要人工字幕）
  function builtinTrackFor(tracks, lang, manualOnly) {
    if (!lang) return null;
    const zhWant = isZh(lang) ? zhVariantOf(lang) : '';
    const cands = tracks.filter((t) => {
      if (manualOnly && t.kind === 'asr') return false;
      if (zhWant) return isZh(t.languageCode) && zhVariantOf(t.languageCode) === zhWant;
      return sameLang(t.languageCode, lang);
    });
    if (!cands.length) return null;
    return cands.find((t) => t.kind !== 'asr') || cands[0];
  }

  function pickOriginalTrack(tracks, pr) {
    if (!tracks.length) return null;

    // 1) 用户在面板里指定
    if (settings.origLang && settings.origLang !== 'auto') {
      const hit = tracks.find((t) => normLang(t.languageCode) === normLang(settings.origLang)) ||
                  tracks.find((t) => sameLang(t.languageCode, settings.origLang));
      if (hit) return hit;
    }

    // 2) 原声的语言（audioIsDefault 那条音轨，自动配音视频里唯一可靠的信号）
    const byOriginal = pickByLang(tracks, originalAudioLangOf(pr));
    if (byOriginal) return byOriginal;

    // 3) videoDetails.defaultAudioLanguage
    const byDefault = pickByLang(tracks, pr && pr.videoDetails ? pr.videoDetails.defaultAudioLanguage : '');
    if (byDefault) return byDefault;

    // 4) 播放器自己标的默认字幕轨
    const at = playingAudioTrack(pr);
    const di = at && typeof at.defaultCaptionTrackIndex === 'number' ? at.defaultCaptionTrackIndex : -1;
    if (di >= 0 && tracks[di]) return tracks[di];

    // 5) 标题书写系统
    const byGuess = pickByLang(tracks, guessLangFromTitle(pr && pr.videoDetails ? pr.videoDetails.title : ''));
    if (byGuess) return byGuess;

    // 6) 实在没线索才盲选
    const asr = tracks.filter((t) => t.kind === 'asr');
    const manual = tracks.filter((t) => t.kind !== 'asr');
    return asr[0] || manual[0] || tracks[0];
  }

  function resolveSecondLang(firstTrack) {
    if (!settings.enabled || !settings.showSecond) return null;
    if (!firstTrack || firstTrack.isTranslatable === false) return null;
    let want = settings.secondLang;
    if (!want || want === 'off') return null;

    if (isZh(firstTrack.languageCode)) {
      // 原语言已经是中文：第二行改为英语，避免中中重复
      if (isZh(want)) want = 'en';
    }
    if (sameLang(want, firstTrack.languageCode) && !(isZh(want) && isZh(firstTrack.languageCode))) return null;
    return want;
  }

  /* ------------------------------------------------------------------ *
   * 4. 字幕解析
   * ------------------------------------------------------------------ */

  function parseJson3(json) {
    const events = Array.isArray(json && json.events) ? json.events : [];
    const cues = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      let text = '';
      for (let j = 0; j < ev.segs.length; j++) {
        const s = ev.segs[j];
        if (s && typeof s.utf8 === 'string') text += s.utf8;
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const start = (Number(ev.tStartMs) || 0) / 1000;
      const dur = (Number(ev.dDurationMs) || 0) / 1000;
      cues.push({ start: start, end: start + (dur > 0 ? dur : 2.5), text: text });
    }
    return finalizeCues(cues);
  }

  function finalizeCues(cues) {
    cues.sort((a, b) => a.start - b.start);
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const n = cues[i + 1];
      if (n && c.end > n.start + 0.35) c.end = n.start;
      if (c.end <= c.start) c.end = n ? Math.max(n.start, c.start + 0.4) : c.start + 2.5;
    }
    return cues;
  }

  function parseXmlTranscript(text) {
    const cues = [];
    let doc;
    try {
      doc = new DOMParser().parseFromString(text, 'text/xml');
    } catch (e) {
      return cues;
    }
    const texts = doc.querySelectorAll('text');
    for (let i = 0; i < texts.length; i++) {
      const el = texts[i];
      const start = parseFloat(el.getAttribute('start')) || 0;
      const dur = parseFloat(el.getAttribute('dur')) || 0;
      const s = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (s) cues.push({ start: start, end: start + (dur > 0 ? dur : 2.5), text: s });
    }
    if (!cues.length) {
      const ps = doc.querySelectorAll('p');
      for (let i = 0; i < ps.length; i++) {
        const el = ps[i];
        const start = (parseInt(el.getAttribute('t'), 10) || 0) / 1000;
        const dur = (parseInt(el.getAttribute('d'), 10) || 0) / 1000;
        const s = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (s) cues.push({ start: start, end: start + (dur > 0 ? dur : 2.5), text: s });
      }
    }
    return finalizeCues(cues);
  }

  function parseVtt(text) {
    const cues = [];
    const blocks = String(text).replace(/\r/g, '').split('\n\n');
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n');
      const tIdx = lines.findIndex((l) => l.indexOf('-->') >= 0);
      if (tIdx < 0) continue;
      const m = lines[tIdx].match(/(\d+:)?(\d{1,2}):(\d{2})\.(\d{3})\s*-->\s*(\d+:)?(\d{1,2}):(\d{2})\.(\d{3})/);
      if (!m) continue;
      const toSec = (h, mm, ss, ms) => (parseInt(h || '0', 10) * 3600) + (parseInt(mm, 10) * 60) + parseInt(ss, 10) + parseInt(ms, 10) / 1000;
      const start = toSec(m[1] ? m[1].replace(':', '') : '0', m[2], m[3], m[4]);
      const end = toSec(m[5] ? m[5].replace(':', '') : '0', m[6], m[7], m[8]);
      const body = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (body) cues.push({ start: start, end: end > start ? end : start + 2.5, text: body });
    }
    return finalizeCues(cues);
  }

  function parseAny(text) {
    const s = String(text || '').trim();
    if (!s) return [];
    if (s.charAt(0) === '{') {
      try { return parseJson3(JSON.parse(s)); } catch (e) { return []; }
    }
    if (s.indexOf('-->') >= 0) return parseVtt(s);
    if (s.indexOf('<') >= 0) return parseXmlTranscript(s);
    return [];
  }

  /* ------------------------------------------------------------------ *
   * 5. 取字幕（直连 -> 复用被抓包的 URL -> 等页面自己加载）
   * ------------------------------------------------------------------ */

  function buildUrl(baseUrl, lang, tlang) {
    const u = new URL(baseUrl, location.origin);
    if (lang) u.searchParams.set('lang', lang);
    else u.searchParams.delete('lang');
    if (tlang) u.searchParams.set('tlang', tlang);
    else u.searchParams.delete('tlang');
    u.searchParams.set('fmt', 'json3');
    return u.toString();
  }

  async function fetchText(url) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 12000) : 0;
    try {
      const res = await fetch(url, { credentials: 'include', signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) return { error: 'HTTP ' + res.status };
      const text = await res.text();
      if (!text || !text.trim()) return { error: 'empty' };
      return { text: text };
    } catch (e) {
      return { error: (e && e.name === 'AbortError') ? 'timeout' : String((e && e.message) || e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function findCapturedFor(videoId) {
    for (let i = captured.length - 1; i >= 0; i--) {
      if (captured[i].videoId === videoId) return captured[i];
    }
    return null;
  }

  function findCapturedExact(videoId, tlang) {
    for (let i = captured.length - 1; i >= 0; i--) {
      const c = captured[i];
      if (c.videoId === videoId && (c.tlang || '') === (tlang || '')) return c;
    }
    return null;
  }

  // 语言必须对得上，否则宁可不用——显示错语言比没有更糟
  function findCapturedCues(videoId, lang, tlang) {
    for (let i = captured.length - 1; i >= 0; i--) {
      const c = captured[i];
      if (c.videoId !== videoId) continue;
      if ((c.tlang || '') !== (tlang || '')) continue;
      if (lang && c.lang && !sameLang(c.lang, lang)) continue;
      if (c.text) return c;
    }
    return null;
  }

  // 同一个 baseUrl 的几种取法：有的环境下"原样追加参数"能过，有的必须重排参数
  function candidateUrls(baseUrl, lang, tlang) {
    const out = [];
    const sep = baseUrl.indexOf('?') >= 0 ? '&' : '?';
    out.push(buildUrl(baseUrl, lang, tlang));
    if (!tlang) {
      out.push(baseUrl + sep + 'fmt=json3');
    } else {
      out.push(baseUrl + sep + 'fmt=json3&tlang=' + encodeURIComponent(tlang));
      if (tlang === 'zh-Hans') out.push(baseUrl + sep + 'fmt=json3&tlang=zh-CN');
    }
    return out;
  }

  async function fetchCuesFrom(urls) {
    for (let i = 0; i < urls.length; i++) {
      const r = await fetchText(urls[i]);
      if (r.text) {
        const cues = parseAny(r.text);
        if (cues.length) return cues;
      }
    }
    return null;
  }

  /**
   * 取一条字幕轨。tlang 为空表示原始字幕，否则是 YouTube 官方自动翻译。
   */
  async function loadTrack(videoId, baseUrl, lang, tlang) {
    // 1) 直连（多种 URL 变体）
    let cues = await fetchCuesFrom(candidateUrls(baseUrl, lang, tlang));
    if (cues) return { cues: cues, via: 'direct' };
    debug('direct failed', lang, tlang);

    // 2) 复用页面自己请求过的、带有效签名的 URL
    const got = findCapturedExact(videoId, tlang) || findCapturedFor(videoId);
    if (got && got.url !== baseUrl) {
      cues = await fetchCuesFrom(candidateUrls(got.url, lang, tlang));
      if (cues) return { cues: cues, via: 'captured' };
      debug('captured failed', lang, tlang);
    }

    // 3) 让 YouTube 自己加载，再从钩子里拿
    const hit = findCapturedCues(videoId, lang, tlang);
    if (hit) {
      cues = parseAny(hit.text);
      if (cues && cues.length) return { cues: cues, via: 'hook' };
    }

    return { cues: [], via: null, error: 'empty' };
  }

  function enableNativeCC() {
    const b = document.querySelector('#movie_player .ytp-subtitles-button');
    if (b && b.getAttribute('aria-pressed') !== 'true') {
      try { b.click(); } catch (e) { /* ignore */ }
    }
  }

  // 从播放器给的 translationLanguages 里取翻译语言名
  function translationName(tlang) {
    const pr = getPlayerResponse();
    const r = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer;
    const list = (r && r.translationLanguages) || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].languageCode !== tlang) continue;
      const n = list[i].languageName;
      if (typeof n === 'string') return n;
      if (n && n.simpleText) return n.simpleText;
      if (n && Array.isArray(n.runs)) return n.runs.map((x) => x.text).join('');
    }
    return '';
  }

  // 让播放器自己去加载指定轨道（它会带上正确的签名/POT），我们从钩子里捡结果。
  // 关键：translationLanguage 必须带 languageName，否则播放器会变成「英语 >> undefined」并卡死。
  function forceNativeTrack(lang, tlang) {
    const p = getPlayer();
    if (!p || typeof p.setOption !== 'function') return false;
    try {
      if (tlang) {
        const name = translationName(tlang) || secondLabel(tlang);
        if (!name) return false;
        p.setOption('captions', 'track', {
          languageCode: lang,
          translationLanguage: { languageCode: tlang, languageName: name }
        });
      } else {
        p.setOption('captions', 'track', { languageCode: lang });
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  // 修复旧版本留下的坏状态（播放器字幕菜单显示 "xx >> undefined"）
  function repairNativeTrack() {
    const p = getPlayer();
    if (!p || typeof p.getOption !== 'function' || typeof p.setOption !== 'function') return;
    let t = null;
    try { t = p.getOption('captions', 'track'); } catch (e) { return; }
    if (!t || !t.translationLanguage) return;
    if (String(t.displayName || '').indexOf('undefined') >= 0) {
      try { p.setOption('captions', 'track', { languageCode: t.languageCode }); } catch (e) { /* ignore */ }
    }
  }

  async function waitForHook(videoId, lang, tlang, ms) {
    const t0 = Date.now();
    enableNativeCC();
    forceNativeTrack(lang, tlang);
    while (Date.now() - t0 < ms) {
      const hit = findCapturedCues(videoId, lang, tlang);
      if (hit) return parseAny(hit.text);
      await sleep(120);
    }
    return [];
  }

  /* ------------------------------------------------------------------ *
   * 6. 主加载流程
   * ------------------------------------------------------------------ */

  async function loadSubtitles() {
    ensureMounted();
    repairNativeTrack();
    const pr = getPlayerResponse();
    const videoId = pr && pr.videoDetails ? pr.videoDetails.videoId : null;
    if (!videoId) return;
    if (state.loading && state.videoId === videoId) return;

    const token = ++state.loadToken;
    state.loading = true;
    state.videoId = videoId;
    state.firstCues = [];
    state.secondCues = [];
    state.firstTrack = null;
    state.secondSource = '';
    state.status = '';
    setStatus('正在获取字幕…');

    const tracks = getCaptionTracks(pr);
    state.tracks = tracks;
    refreshLangOptions();

    if (!tracks.length) {
      state.loading = false;
      if (token !== state.loadToken) return;
      setStatus('此视频没有可用字幕（需要 UP 主上传字幕或 YouTube 自动识别字幕）');
      setNativeHidden(false);
      renderLines('', '');
      return;
    }

    const first = pickOriginalTrack(tracks, pr);
    state.firstTrack = first;
    const secondLang = resolveSecondLang(first);
    state.secondLang = secondLang;

    // 兜底提示：万一原声语言根本没有对应字幕轨，不要静默显示别的语言
    const origAudio = originalAudioLangOf(pr);
    if (origAudio && first && !sameLang(first.languageCode, origAudio)) {
      state.pickWarn = '原声是' + langLabel(origAudio) + '，但没有这条字幕轨，暂用「' +
        trackLabel(first) + '」，可在面板「原语言」里改';
    } else {
      state.pickWarn = '';
    }
    state.hideFirst = !!(state.pickWarn && settings.missingOrig === 'zh');

    const firstRes = await loadTrack(videoId, first.baseUrl, first.languageCode, '');
    if (token !== state.loadToken) return;

    let firstCues = firstRes.cues;
    if (!firstCues.length) {
      firstCues = await waitForHook(videoId, first.languageCode, '', 3000);
      if (token !== state.loadToken) return;
    }
    if (!firstCues.length) {
      state.loading = false;
      setStatus('字幕获取失败：YouTube 返回了空内容。可先手动打开 CC 再点「重试」。');
      setNativeHidden(false);
      renderLines('', '');
      updatePanelStatus();
      return;
    }

    state.firstCues = firstCues;
    state.firstCursor = makeCursor(firstCues);

    let secondCues = [];
    let secondSource = '';
    if (secondLang) {
      // a) 视频自带的目标语言字幕（人工优先，质量比机器翻译好）
      const builtin = builtinTrackFor(tracks, secondLang, true);
      if (builtin && builtin.baseUrl !== first.baseUrl) {
        const rb = await loadTrack(videoId, builtin.baseUrl, builtin.languageCode, '');
        if (token !== state.loadToken) return;
        if (rb.cues.length) { secondCues = rb.cues; secondSource = 'builtin'; }
      }

      // b) YouTube 官方自动翻译
      if (!secondCues.length) {
        const sRes = await loadTrack(videoId, first.baseUrl, first.languageCode, secondLang);
        if (token !== state.loadToken) return;
        secondCues = sRes.cues;
        if (secondCues.length) secondSource = 'tlang';
      }
      if (!secondCues.length) {
        secondCues = await waitForHook(videoId, first.languageCode, secondLang, 2500);
        if (token !== state.loadToken) return;
        if (secondCues.length) secondSource = 'tlang';
      }

      // c) 换同语言的其他轨再试（人工字幕 / 自动识别 的翻译可用性不一定一样）
      if (!secondCues.length) {
        const alts = tracks.filter((t) =>
          t !== first && t.baseUrl && t.baseUrl !== first.baseUrl && sameLang(t.languageCode, first.languageCode)
        );
        for (let i = 0; i < alts.length && i < 2; i++) {
          if (token !== state.loadToken) return;
          const r2 = await loadTrack(videoId, alts[i].baseUrl, alts[i].languageCode, secondLang);
          if (r2.cues.length) { secondCues = r2.cues; secondSource = 'tlang'; break; }
        }
      }

      // d) 目标语言自己的 ASR 轨（例如中文配音自动生成的字幕）
      if (!secondCues.length) {
        const asrAlt = builtinTrackFor(tracks, secondLang, false);
        if (asrAlt && asrAlt.baseUrl !== first.baseUrl) {
          const ra = await loadTrack(videoId, asrAlt.baseUrl, asrAlt.languageCode, '');
          if (token !== state.loadToken) return;
          if (ra.cues.length) { secondCues = ra.cues; secondSource = 'builtin-asr'; }
        }
      }
    }
    state.secondSource = secondSource;

    state.secondCues = secondCues;
    state.secondCursor = makeCursor(secondCues);

    state.loading = false;
    if (!settings.enabled) {
      setNativeHidden(false);
      return;
    }

    setNativeHidden(settings.hideNative);
    ensureMounted();
    applyLayout();
    startLoop();

    if (!secondCues.length && secondLang) {
      setStatus('中文轨没取到。可在 CC 菜单里选「自动翻译 → 中文（简体）」，再点「重试」。');
    } else if (state.pickWarn) {
      setStatus(state.pickWarn);
    } else {
      setStatus('');
    }
    updatePanelStatus();
  }

  /* ------------------------------------------------------------------ *
   * 7. 时间轴游标 + 渲染
   * ------------------------------------------------------------------ */

  function makeCursor(cues) {
    let i = -1;
    return function (t) {
      if (!cues || !cues.length) return null;
      if (i < 0 || i >= cues.length) i = 0;
      if (t < cues[i].start - 0.5) i = 0;
      while (i + 1 < cues.length && cues[i + 1].start <= t) i++;
      while (i > 0 && cues[i].start > t) i--;
      const c = cues[i];
      if (!c) return null;
      return (t >= c.start - 0.06 && t <= c.end + 0.06) ? c : null;
    };
  }

  const STYLE = `
    :host { all: initial; }
    .wrap {
      position: absolute; inset: 0; pointer-events: none;
      font-family: "YouTube Sans", Roboto, "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", sans-serif;
      z-index: 60; overflow: hidden;
    }
    .lines {
      position: absolute; left: 50%; transform: translateX(-50%);
      bottom: var(--bottom, 11%);
      width: 92%; display: flex; flex-direction: column; align-items: center;
      gap: 4px; text-align: center; transition: bottom .18s ease;
    }
    /* 播放器控件出现时整体上抬，避免被进度条挡住（Chrome 不支持 :host-context，用 JS 打标记） */
    :host(.controls-on) .lines { bottom: calc(var(--bottom, 11%) + 6%); }
    .line {
      max-width: 100%; white-space: pre-wrap; word-break: break-word;
      line-height: 1.34; padding: 1px 8px; border-radius: 6px;
      -webkit-box-decoration-break: clone; box-decoration-break: clone;
      text-shadow: 0 1px 2px rgba(0,0,0,.95), 0 0 6px rgba(0,0,0,.75);
      opacity: 0; transition: opacity .12s linear;
    }
    .line.on { opacity: 1; }
    .line.orig { color: rgba(255,255,255,.92); font-size: calc(var(--size) * var(--scale) * 0.82px); font-weight: 500; }
    .line.trans { color: #fff; font-size: calc(var(--size) * var(--scale) * 1px); font-weight: 600; }
    :host(.bg) .line.on { background: rgba(0,0,0,.58); }

    .toast {
      position: absolute; left: 50%; top: 12px; transform: translateX(-50%);
      max-width: 78%; padding: 8px 14px; border-radius: 8px;
      background: rgba(20,20,20,.92); color: #fff; font-size: 13px; line-height: 1.5;
      opacity: 0; pointer-events: none; transition: opacity .2s ease; text-align: center;
    }
    .toast.on { opacity: 1; }

    .fab {
      position: absolute; top: 12px; right: 12px; width: 30px; height: 30px;
      border-radius: 50%; background: rgba(28,28,28,.72); color: #fff;
      border: 1px solid rgba(255,255,255,.22); font-size: 13px; font-weight: 600;
      display: flex; align-items: center; justify-content: center; cursor: pointer;
      pointer-events: auto; opacity: .55; transition: opacity .18s ease; user-select: none;
      backdrop-filter: blur(4px);
    }
    .fab:hover { opacity: 1; }
    .fab.off { color: rgba(255,255,255,.45); }
    .fab.hidden { opacity: 0; pointer-events: none; }

    .panel {
      position: absolute; top: 50px; right: 12px; width: 268px; max-height: calc(100% - 70px);
      overflow-y: auto; padding: 12px 14px 14px; border-radius: 10px;
      background: rgba(22,22,22,.97); color: #eaeaea; font-size: 12.5px;
      border: 1px solid rgba(255,255,255,.13); box-shadow: 0 10px 30px rgba(0,0,0,.55);
      pointer-events: auto; display: none; box-sizing: border-box;
    }
    .panel.on { display: block; }
    .panel * { box-sizing: border-box; }
    .panel .hdr { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
    .panel .hdr b { font-size: 13px; font-weight: 600; letter-spacing: .3px; }
    .panel .hdr span { opacity: .5; font-size: 11px; margin-left: 6px; }
    .panel .x {
      background: none; border: 0; color: #bbb; font-size: 17px; line-height: 1;
      cursor: pointer; padding: 2px 4px; border-radius: 4px;
    }
    .panel .x:hover { background: rgba(255,255,255,.1); color: #fff; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 0; }
    .row > span { flex: 0 0 auto; opacity: .88; }
    .row select {
      flex: 1 1 auto; min-width: 0; background: #2a2a2a; color: #eee;
      border: 1px solid #3d3d3d; border-radius: 6px; padding: 4px 6px; font-size: 12.5px; outline: none;
    }
    .row input[type=range] { flex: 1 1 auto; min-width: 0; accent-color: #3ea6ff; height: 18px; }
    .row b.v { flex: 0 0 40px; text-align: right; font-weight: 500; opacity: .7; font-variant-numeric: tabular-nums; }
    .row input[type=checkbox] { width: 15px; height: 15px; accent-color: #3ea6ff; }
    .panel .foot {
      margin-top: 10px; padding-top: 9px; border-top: 1px solid rgba(255,255,255,.1);
      font-size: 11.5px; line-height: 1.6; opacity: .62;
    }
    .panel .foot button {
      margin-left: 6px; background: #333; color: #ddd; border: 1px solid #454545;
      border-radius: 6px; padding: 2px 8px; font-size: 11.5px; cursor: pointer;
    }
    .panel .foot button:hover { background: #3d3d3d; color: #fff; }
  `;

  // YouTube 启用了 Trusted Types，不能用 innerHTML，全部用 createElement 构建。
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function makeRow(label, controls) {
    const r = el('div', 'row');
    r.appendChild(el('span', null, label));
    for (let i = 0; i < controls.length; i++) r.appendChild(controls[i]);
    return r;
  }

  function makeRange(key, min, max, step) {
    const input = el('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.dataset.k = key;
    return input;
  }

  function makeCheck(key) {
    const input = el('input');
    input.type = 'checkbox';
    input.dataset.k = key;
    return input;
  }

  function makeSelect(key) {
    const s = el('select');
    s.dataset.k = key;
    return s;
  }

  function buildPanelEl() {
    const panel = el('div', 'panel');

    const hdr = el('div', 'hdr');
    const ttl = el('div');
    ttl.appendChild(el('b', null, '双字幕'));
    ttl.appendChild(el('span', null, 'v' + VERSION));
    const x = el('button', 'x', '×');
    x.title = '关闭';
    hdr.appendChild(ttl);
    hdr.appendChild(x);
    panel.appendChild(hdr);

    panel.appendChild(makeRow('启用', [makeCheck('enabled')]));
    panel.appendChild(makeRow('原语言', [makeSelect('origLang')]));
    panel.appendChild(makeRow('第二行', [makeSelect('secondLang')]));
    panel.appendChild(makeRow('原声无字幕时', [makeSelect('missingOrig')]));
    panel.appendChild(makeRow('字号', [makeRange('size', 14, 44, 1), el('b', 'v')]));
    panel.appendChild(makeRow('高度', [makeRange('bottom', 2, 30, 1), el('b', 'v')]));
    panel.appendChild(makeRow('偏移', [makeRange('offset', -2, 2, 0.1), el('b', 'v')]));
    panel.appendChild(makeRow('隐藏原生字幕', [makeCheck('hideNative')]));
    panel.appendChild(makeRow('背景条', [makeCheck('bg')]));
    panel.appendChild(makeRow('交换上下', [makeCheck('swap')]));

    const foot = el('div', 'foot');
    foot.appendChild(el('span', 'st', '等待视频加载…'));
    foot.appendChild(el('button', 'retry', '重试'));
    panel.appendChild(foot);

    return panel;
  }

  function buildUI() {
    host = document.createElement('div');
    host.id = 'ytds-host';
    host.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:60;';

    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLE;
    shadow.appendChild(style);

    const wrap = el('div', 'wrap');

    const lines = el('div', 'lines');
    lines.appendChild(el('div', 'line orig'));
    lines.appendChild(el('div', 'line trans'));

    const toast = el('div', 'toast');
    const fab = el('div', 'fab', '字');
    fab.title = '双字幕设置（Shift+D）';
    const panel = buildPanelEl();

    wrap.appendChild(lines);
    wrap.appendChild(toast);
    wrap.appendChild(fab);
    wrap.appendChild(panel);
    shadow.appendChild(wrap);

    elLines = lines;
    elTop = lines.children[0];
    elBottom = lines.children[1];
    elToast = toast;
    elPanel = panel;
  }

  function ensureMounted() {
    const p = getPlayer();
    if (!p) return;
    if (!host) buildUI();
    if (host.parentNode === p) {
      state.mounted = true;
      applyScale();
      return;
    }
    p.appendChild(host);
    state.mounted = true;
    if (!elPanel.__built) buildPanel();
    applyScale();
    applyLayout();

    // 首次使用提示一次，告诉用户入口在哪
    if (!state.hinted) {
      state.hinted = true;
      let seen = false;
      try { seen = !!sessionStorage.getItem('ytds.hinted'); } catch (e) { /* ignore */ }
      if (!seen && /\/watch|\/shorts/.test(location.pathname)) {
        try { sessionStorage.setItem('ytds.hinted', '1'); } catch (e) { /* ignore */ }
        setTimeout(() => {
          if (!state.status) showToast('双字幕已开启 · 点播放器右上角「字」或按 Shift+D 调整', 6000);
        }, 2500);
      }
    }
  }

  function applyScale() {
    const p = getPlayer();
    const h = (p && p.clientHeight) || 540;
    const scale = Math.max(0.55, Math.min(2.2, h / 540));
    if (!host) return;
    host.style.setProperty('--scale', String(scale));
    host.style.setProperty('--size', String(Number(settings.size) || 26));
  }

  function applyLayout() {
    if (!elLines) return;
    if (host) {
      host.style.setProperty('--bottom', settings.bottom + '%');
      host.classList.toggle('bg', !!settings.bg);
    }

    const topIsTrans = !settings.swap;
    elTop.className = 'line ' + (topIsTrans ? 'trans' : 'orig');
    elBottom.className = 'line ' + (topIsTrans ? 'orig' : 'trans');
    state.lastFirst = '';
    state.lastSecond = '';
  }

  function renderLines(topText, bottomText) {
    state.lastFirst = topText;
    state.lastSecond = bottomText;
    if (!elTop || !elBottom) return;
    if (elTop.textContent !== topText) elTop.textContent = topText;
    if (elBottom.textContent !== bottomText) elBottom.textContent = bottomText;
    elTop.classList.toggle('on', !!topText);
    elBottom.classList.toggle('on', !!bottomText);
  }

  function setNativeHidden(on) {
    const p = getPlayer();
    if (!p) return;
    p.classList.toggle('ytds-hide-native', !!on && !!settings.enabled);
  }

  let toastTimer = 0;
  function showToast(msg, ms) {
    if (!elToast) return;
    if (!msg) {
      clearTimeout(toastTimer);
      elToast.classList.remove('on');
      return;
    }
    elToast.textContent = msg;
    elToast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast && elToast.classList.remove('on'), ms || 6000);
  }

  function setStatus(msg) {
    state.status = msg || '';
    updatePanelStatus();
    showToast(msg);
  }

  function updatePanelStatus() {
    if (!elPanel) return;
    const st = elPanel.querySelector('.st');
    if (!st) return;
    if (!getPlayer()) { st.textContent = '未找到播放器（请打开视频页）'; return; }
    if (state.loading) st.textContent = '加载中…';
    else if (state.status) st.textContent = state.status;
    else if (state.firstCues.length) {
      const a = state.firstTrack ? trackLabel(state.firstTrack) : '?';
      let b = '关闭';
      if (state.secondCues.length) {
        b = secondLabel(state.secondLang) +
          (state.secondSource === 'builtin' ? '（内置字幕）'
            : state.secondSource === 'builtin-asr' ? '（内置·自动）'
              : '（YouTube 自动翻译）');
      }
      st.textContent = '已加载：' + a + ' + ' + b + '（' + state.firstCues.length + ' 条）';
    } else {
      st.textContent = '等待视频加载…';
    }
  }

  /* ------------------------------------------------------------------ *
   * 8. 同步循环
   * ------------------------------------------------------------------ */

  function startLoop() {
    if (rafId) return;
    const step = () => {
      rafId = requestAnimationFrame(step);
      tick();
    };
    rafId = requestAnimationFrame(step);
  }

  function stopLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  let lastVideoEl = null;

  function tick() {
    if (!settings.enabled) return;
    const p = getPlayer();
    if (!p) return;
    if (!host) {
      ensureMounted();
      if (!host) return;
    }
    if (host.parentNode !== p) {
      // 页面切换 / 播放器重建
      p.appendChild(host);
      applyScale();
    }

    const v = getVideo();
    if (!v) return;
    if (v !== lastVideoEl) {
      lastVideoEl = v;
      state.firstCursor = makeCursor(state.firstCues);
      state.secondCursor = makeCursor(state.secondCues);
    }

    // 控件显示时字幕整体上抬
    const controlsOn = !p.classList.contains('ytp-autohide');
    if (controlsOn !== state.controlsOn) {
      state.controlsOn = controlsOn;
      host.classList.toggle('controls-on', controlsOn);
    }

    const t = v.currentTime + Number(settings.offset || 0);
    const c1 = state.firstCursor ? state.firstCursor(t) : null;
    const c2 = state.secondCursor ? state.secondCursor(t) : null;

    const firstText = state.hideFirst ? '' : (c1 ? c1.text : '');
    const secondText = c2 ? c2.text : '';

    // 上行 / 下行
    let top = '', bottom = '';
    if (settings.swap) { top = firstText; bottom = secondText; }
    else { top = secondText; bottom = firstText; }

    if (top !== state.lastFirst || bottom !== state.lastSecond) {
      renderLines(top, bottom);
    }
  }

  /* ------------------------------------------------------------------ *
   * 9. 设置面板
   * ------------------------------------------------------------------ */

  function buildPanel() {
    if (!elPanel || elPanel.__built) return;
    elPanel.__built = true;

    const secSel = elPanel.querySelector('[data-k="secondLang"]');
    SECOND_LANGS.forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v; o.textContent = label;
      secSel.appendChild(o);
    });

    const moSel = elPanel.querySelector('[data-k="missingOrig"]');
    [['show', '显示现有轨（+提示）'], ['zh', '只显示中文']].forEach(([v, label]) => {
      const o = document.createElement('option');
      o.value = v; o.textContent = label;
      moSel.appendChild(o);
    });

    elPanel.addEventListener('click', (e) => e.stopPropagation());
    elPanel.addEventListener('mousedown', (e) => e.stopPropagation());
    elPanel.addEventListener('dblclick', (e) => e.stopPropagation());

    elPanel.querySelector('.x').addEventListener('click', () => elPanel.classList.remove('on'));
    elPanel.querySelector('.retry').addEventListener('click', () => {
      state.videoId = null;
      state.loading = false;
      loadSubtitles();
    });

    const bind = (sel, key, type) => {
      const el = elPanel.querySelector('[data-k="' + key + '"]');
      if (!el) return;
      if (type === 'check') {
        el.checked = !!settings[key];
        el.addEventListener('change', () => { settings[key] = el.checked; onSettingChange(key); });
      } else {
        el.value = String(settings[key]);
        el.addEventListener('input', () => {
          settings[key] = el.type === 'range' ? parseFloat(el.value) : el.value;
          labelOf(key);
          onSettingChange(key);
        });
        el.addEventListener('change', () => {
          settings[key] = el.type === 'range' ? parseFloat(el.value) : el.value;
          labelOf(key);
          onSettingChange(key);
        });
      }
    };

    bind('[data-k="enabled"]', 'enabled', 'check');
    bind('[data-k="origLang"]', 'origLang', 'select');
    bind('[data-k="secondLang"]', 'secondLang', 'select');
    bind('[data-k="missingOrig"]', 'missingOrig', 'select');
    bind('[data-k="size"]', 'size', 'range');
    bind('[data-k="bottom"]', 'bottom', 'range');
    bind('[data-k="offset"]', 'offset', 'range');
    bind('[data-k="hideNative"]', 'hideNative', 'check');
    bind('[data-k="bg"]', 'bg', 'check');
    bind('[data-k="swap"]', 'swap', 'check');

    ['size', 'bottom', 'offset'].forEach(labelOf);
    refreshLangOptions();

    const fab = shadow.querySelector('.fab');
    fab.addEventListener('click', (e) => {
      e.stopPropagation();
      elPanel.classList.toggle('on');
      updatePanelStatus();
    });
    fab.addEventListener('mousedown', (e) => e.stopPropagation());
    updateFab();
  }

  function labelOf(key) {
    const row = elPanel && elPanel.querySelector('[data-k="' + key + '"]');
    if (!row || row.type !== 'range') return;
    const b = row.parentNode.querySelector('b.v');
    if (!b) return;
    if (key === 'offset') b.textContent = (settings.offset > 0 ? '+' : '') + Number(settings.offset).toFixed(1) + 's';
    else if (key === 'bottom') b.textContent = settings.bottom + '%';
    else b.textContent = settings.size + 'px';
  }

  function refreshLangOptions() {
    if (!elPanel) return;
    const sel = elPanel.querySelector('[data-k="origLang"]');
    if (!sel) return;
    const cur = settings.origLang;
    sel.textContent = '';
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = '自动（视频原语言）';
    sel.appendChild(auto);

    const seen = {};
    state.tracks.forEach((t) => {
      const code = t.languageCode;
      if (seen[code]) return;
      seen[code] = 1;
      const o = document.createElement('option');
      o.value = code;
      o.textContent = trackLabel(t) + (t.kind === 'asr' ? '（自动识别）' : '');
      sel.appendChild(o);
    });
    sel.value = cur;
    // 只有拿到完整轨道列表后才允许纠正——否则首屏时列表是空的，会把用户的选择改成"自动"
    if (state.tracks.length && sel.value !== cur) { sel.value = 'auto'; settings.origLang = 'auto'; }
  }

  function updateFab() {
    if (!shadow) return;
    const fab = shadow.querySelector('.fab');
    if (!fab) return;
    fab.classList.toggle('off', !settings.enabled);
  }

  function onSettingChange(key) {
    saveSettings();

    if (key === 'enabled') {
      updateFab();
      setNativeHidden(settings.enabled ? settings.hideNative && state.firstCues.length > 0 : false);
      if (settings.enabled) {
        startLoop();
        if (!state.firstCues.length) { state.videoId = null; loadSubtitles(); }
      } else {
        renderLines('', '');
        stopLoop();
      }
      return;
    }

    if (key === 'size' || key === 'bottom') { applyLayout(); applyScale(); return; }

    if (key === 'bg') { applyLayout(); return; }

    if (key === 'swap') {
      const t1 = state.lastFirst, t2 = state.lastSecond;
      applyLayout();
      renderLines(t2, t1);
      return;
    }

    if (key === 'hideNative') { setNativeHidden(settings.hideNative && state.firstCues.length > 0); return; }

    if (key === 'offset') return;

    // 语言相关：重新加载
    state.videoId = null;
    loadSubtitles();
  }

  /* ------------------------------------------------------------------ *
   * 10. 生命周期
   * ------------------------------------------------------------------ */

  function injectGlobalStyle() {
    if (document.getElementById('ytds-global-style')) return;
    const s = document.createElement('style');
    s.id = 'ytds-global-style';
    s.textContent =
      '#movie_player.ytds-hide-native .ytp-caption-window-container{display:none !important;}' +
      '#movie_player.ytds-hide-native .captions-text{display:none !important;}';
    (document.head || document.documentElement).appendChild(s);
  }

  let navTimer = 0;
  function scheduleLoad(delay) {
    clearTimeout(navTimer);
    navTimer = setTimeout(() => {
      const pr = getPlayerResponse();
      const vid = pr && pr.videoDetails ? pr.videoDetails.videoId : null;
      if (!vid) return;
      if (vid !== state.videoId || !state.firstCues.length) loadSubtitles();
    }, delay);
  }

  function onNavigate() {
    state.videoId = null;
    state.loading = false;
    state.firstCues = [];
    state.secondCues = [];
    state.secondSource = '';
    state.firstCursor = null;
    state.secondCursor = null;
    state.lastFirst = '';
    state.lastSecond = '';
    setNativeHidden(false);
    renderLines('', '');
    stopLoop();
    ensureMounted();
    scheduleLoad(1200);
  }

  function init() {
    injectGlobalStyle();

    document.addEventListener('yt-navigate-finish', () => {
      if (!location.pathname.startsWith('/watch') && !location.pathname.startsWith('/shorts')) return;
      onNavigate();
    }, true);

    document.addEventListener('yt-page-data-updated', () => {
      if (!settings.enabled) return;
      ensureMounted();
      scheduleLoad(800);
    }, true);

    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
      if (e.shiftKey && (e.key === 'D' || e.key === 'd') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        settings.enabled = !settings.enabled;
        if (elPanel) {
          const cb = elPanel.querySelector('[data-k="enabled"]');
          if (cb) cb.checked = settings.enabled;
        }
        onSettingChange('enabled');
      }
    }, true);

    // 播放器尺寸变化 -> 字号跟随
    let ro = null;
    let observed = null;
    function watchPlayerSize(p) {
      if (observed === p) return;
      observed = p;
      if (typeof ResizeObserver !== 'function') return;
      try {
        if (!ro) ro = new ResizeObserver(() => applyScale());
        ro.disconnect();
        ro.observe(p);
      } catch (e) { /* ignore */ }
    }

    // YouTube 的播放器是异步渲染的，早期可能还没有 #movie_player。
    // 必须持续重试挂载，否则会出现"脚本装了但界面上什么都没有"。
    function mountLoop() {
      const p = getPlayer();
      if (!p) return;
      if (!host || host.parentNode !== p) ensureMounted();
      if (host) watchPlayerSize(p);
    }
    setInterval(mountLoop, 400);

    const boot = () => {
      mountLoop();
      scheduleLoad(1000);
      // 兜底轮询：SPA 跳转偶发不触发事件
      let lastHref = location.href;
      setInterval(() => {
        if (location.href !== lastHref) {
          lastHref = location.href;
          if (/\/watch|\/shorts/.test(location.pathname)) onNavigate();
          else mountLoop();
        }
      }, 1200);
    };

    if (document.body) boot();
    else document.addEventListener('DOMContentLoaded', boot, { once: true });
  }

  // 排错用：控制台执行 __ytds() 可以看到到底选了哪条轨道
  window.__ytds = function () {
    const pr = getPlayerResponse();
    return {
      version: VERSION,
      videoId: state.videoId,
      audioLang: audioLangOf(pr),
      audioTrack: (playingAudioTrack(pr) || {}).audioTrackId || null,
      firstTrack: state.firstTrack ? state.firstTrack.languageCode + '/' + (state.firstTrack.kind || 'manual') : null,
      secondLang: state.secondLang,
      secondSource: state.secondSource,
      firstCues: state.firstCues.length,
      secondCues: state.secondCues.length,
      status: state.status,
      tracks: state.tracks.map((t) => t.languageCode + (t.kind === 'asr' ? '(asr)' : ''))
    };
  };

  init();
})();
