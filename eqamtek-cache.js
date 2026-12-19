/* ================================================================
   إقامتك — طبقة الداتا في متصفح الزائر  (v1)
   ----------------------------------------------------------------
   بيعمل إيه:
   1) بيجيب ملف الـ Payload مرة واحدة، ويخزنه في متصفح الزائر
      تحت مفتاح فيه رقم الإصدار.
   2) أي زيارة تانية: بيقرا من المتصفح على طول، من غير شبكة.
   3) لو رقم الإصدار اتغير: بيمسح النسخة القديمة ويكتب الجديدة.
   4) لو الشبكة وقعت أو المتصفح رافض يخزن: الصفحة بتكمل عادي،
      والدالة بترجّع null بدل ما ترمي خطأ.

   التركيب: في قالب بلوجر، قبل </body> بالظبط (مش في الهيد).
   ================================================================ */
(function (window, document) {
  'use strict';

  try {

    /* ====== الإعدادات: غيّر السطرين دول وبس ====== */
    var PAYLOAD_URL = 'https://eqamtek-data.pages.dev/eqamtek.json';
    var BACKUP_URL  = 'https://script.google.com/macros/s/AKfycbwbV3hY7MuqVZjjHV1AGkY8dVVuIW9yhSN3b2W8MB2CttXyMCBb4ZZLmqJ2QGJawoYGVQ/exec=; /* لينك Apps Script كخطة بديلة — سيبه فاضي لو مش عايزه */
    var TTL_MS      = 6 * 60 * 60 * 1000; /* 6 ساعات، وبعدها يتأكد من الشبكة في الخلفية */
    /* ============================================= */

    var NS = 'eqamtek.payload.';
    var IDX = NS + 'index';
    var TIMEOUT_MS = 6000;    /* أقصى مدة لطلب الداتا نفسها */
    var WAIT_MS = 1500;       /* أقصى مدة نستنى فيها الداتا قبل ما نسيب السؤال للموديل */

    var memory = null;   /* {version, savedAt, data, from, ms} */
    var loading = null;  /* الطلب اللي شغال دلوقتي */
    var subs = [];       /* اللي مستنيين يعرفوا لما الداتا تتحدث */

    if (typeof window.Promise !== 'function') { return; } /* متصفح قديم: منعملش حاجة */

    /* ---------- التخزين ---------- */

    /* بنجرب المتصفح مرة واحدة. لو رافض (تصفح متخفي / إعدادات) بنكمل من غير تخزين. */
    function store() {
      try {
        var s = window.localStorage;
        s.setItem(NS + 'probe', '1');
        s.removeItem(NS + 'probe');
        return s;
      } catch (e) {
        return null;
      }
    }

    function readIndex() {
      var s = store();
      if (!s) { return null; }
      try {
        var raw = s.getItem(IDX);
        if (!raw) { return null; }
        var idx = JSON.parse(raw);
        if (!idx || !idx.version || !idx.savedAt) { return null; }
        return idx;
      } catch (e) {
        return null;
      }
    }

    function readData(version) {
      var s = store();
      if (!s) { return null; }
      try {
        var raw = s.getItem(NS + 'v.' + version);
        if (!raw) { return null; }
        var data = JSON.parse(raw);
        if (!data || !data.meta) { return null; }
        return data;
      } catch (e) {
        /* داتا بايظة أو ناقصة: نمسحها ونرجع للشبكة */
        try { s.removeItem(NS + 'v.' + version); } catch (e2) {}
        return null;
      }
    }

    /* بصمة سريعة — بتتستخدم بس لو الـ Payload جه من غير رقم إصدار */
    function fingerprint(str) {
      var h = 2166136261;
      for (var i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 16777619) >>> 0;
      }
      return 'h' + h.toString(36);
    }

    function versionOf(data) {
      var v = (data && data.meta) ? data.meta.version : null;
      if (v === null || v === undefined || v === '') {
        return fingerprint(JSON.stringify(data));
      }
      return String(v);
    }

    function prune(s, keepVersion) {
      try {
        var keep = NS + 'v.' + keepVersion;
        var dead = [];
        for (var i = 0; i < s.length; i++) {
          var k = s.key(i);
          if (k && k.indexOf(NS + 'v.') === 0 && k !== keep) { dead.push(k); }
        }
        for (var j = 0; j < dead.length; j++) { s.removeItem(dead[j]); }
      } catch (e) {}
    }

    function writeData(data) {
      var version = versionOf(data);
      var savedAt = Date.now();
      var fp = fingerprint(JSON.stringify(data));
      var s = store();
      if (s) {
        try {
          s.setItem(NS + 'v.' + version, JSON.stringify(data));
          s.setItem(IDX, JSON.stringify({ version: version, savedAt: savedAt, fp: fp }));
          prune(s, version);
        } catch (e) {
          /* المساحة مليانة: نفضّي القديم ونحاول تاني، ولو فشل بنكمل من غير تخزين */
          try {
            prune(s, version);
            s.setItem(NS + 'v.' + version, JSON.stringify(data));
            s.setItem(IDX, JSON.stringify({ version: version, savedAt: savedAt, fp: fp }));
          } catch (e2) {}
        }
      }
      return { version: version, savedAt: savedAt, fp: fp };
    }

    function touchIndex(version, fp) {
      var s = store();
      if (!s) { return; }
      try { s.setItem(IDX, JSON.stringify({ version: version, savedAt: Date.now(), fp: fp })); } catch (e) {}
    }

    /* ---------- الشبكة ---------- */

    /* بيرجع Promise دايمًا، ومش بيرمي خطأ أبدًا: يا داتا يا null */
    function request(url, revalidate) {
      return new window.Promise(function (resolve) {
        var settled = false;
        var timer = setTimeout(function () {
          if (!settled) { settled = true; resolve(null); }
        }, TIMEOUT_MS);

        function finish(value) {
          if (settled) { return; }
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }

        try {
          if (typeof window.fetch !== 'function') { return finish(null); }
          /* نفس إعدادات سطر الـ preload في الهيد بالظبط، عشان المتصفح يستخدم التحميل اللي بدأ بدري */
          var opts = { credentials: 'same-origin' };
          if (revalidate) { opts.cache = 'no-cache'; } /* بيخلي السيرفر يرد 304 لو مفيش تغيير */
          window.fetch(url, opts)
            .then(function (res) {
              if (!res || !res.ok) { return null; }
              return res.json();
            })
            .then(function (data) {
              finish(data && data.meta ? data : null);
            })
            .catch(function () { finish(null); });
        } catch (e) {
          finish(null);
        }
      });
    }

    function fetchFresh() {
      var urls = [PAYLOAD_URL];
      if (BACKUP_URL) { urls.push(BACKUP_URL); }
      var i = 0;
      function next() {
        if (i >= urls.length) { return window.Promise.resolve(null); }
        var url = urls[i++];
        return request(url, false).then(function (data) {
          return data || next();
        });
      }
      return next();
    }

    /* ---------- التحميل ---------- */

    function adopt(data, saved, from) {
      memory = {
        version: saved.version,
        savedAt: saved.savedAt,
        data: data,
        from: from,
        fp: saved.fp || fingerprint(JSON.stringify(data))
      };
      return memory.data;
    }

    function load(opts) {
      opts = opts || {};
      if (memory && !opts.force) { return window.Promise.resolve(memory.data); }
      if (loading && !opts.force) { return loading; }

      var t0 = Date.now();
      var idx = readIndex();
      var cached = idx ? readData(idx.version) : null;

      if (cached && !opts.force) {
        adopt(cached, idx, 'cache');
        memory.ms = Date.now() - t0;
        /* الداتا قديمة؟ نحدّثها في الخلفية من غير ما نستنى */
        if (Date.now() - idx.savedAt > TTL_MS) { revalidate(); }
        return window.Promise.resolve(cached);
      }

      loading = fetchFresh().then(function (data) {
        loading = null;
        if (!data) {
          /* الشبكة وقعت: نرجع اللي عندنا (ممكن يكون null) */
          if (cached) { return adopt(cached, idx, 'cache').data; }
          memory = null;
          return null;
        }
        var saved = writeData(data);
        var out = adopt(data, saved, 'network');
        memory.ms = Date.now() - t0;
        return out;
      });

      return loading;
    }

    function revalidate() {
      if (loading) { return; }
      var url = PAYLOAD_URL;
      request(url, true).then(function (data) {
        if (!data) { return; }
        var v = versionOf(data);
        var same = memory && memory.version === v && memory.fp === fingerprint(JSON.stringify(data));
        if (same) {
          /* نفس الإصدار ونفس المحتوى: بنحدّث تاريخ الفحص وبس */
          touchIndex(v, memory.fp);
          memory.savedAt = Date.now();
          return;
        }
        var saved = writeData(data);
        adopt(data, saved, 'network');
        memory.ms = 0;
        fire(data);
      }).catch(function () {});
    }

    function fire(data) {
      for (var i = 0; i < subs.length; i++) {
        try { subs[i](data); } catch (e) {}
      }
      try {
        if (document && document.createEvent) {
          var ev = document.createEvent('Event');
          ev.initEvent('eqamtek:data', true, true);
          document.dispatchEvent(ev);
        }
      } catch (e) {}
    }

    /* ---------- البحث في الداتا ---------- */

    function normalize(s) {
      if (!s) { return ''; }
      s = String(s).toLowerCase();
      s = s.replace(/[\u064B-\u0652\u0670\u0640]/g, '');          /* تشكيل وتطويل */
      s = s.replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي')
           .replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
      s = s.replace(/[^\w\u0600-\u06FF]+/g, ' ');                  /* علامات الترقيم */
      return s.replace(/\s+/g, ' ').trim();
    }

    /* كلمات الزيادة اللي مش بتفرق في المعنى — بتتشال من سؤال الزائر بس */
    var STOP = { 'ايه': 1, 'ايش': 1, 'عايز': 1, 'عاوز': 1, 'محتاج': 1, 'ممكن': 1, 'لو': 1,
      'سمحت': 1, 'بكام': 1, 'كام': 1, 'بكم': 1, 'هو': 1, 'هي': 1, 'يا': 1, 'بقى': 1,
      'في': 1, 'فى': 1, 'من': 1, 'علي': 1, 'عن': 1, 'انا': 1, 'حضرتك': 1, 'اريد': 1,
      'ابغي': 1, 'بدي': 1, 'هنا': 1, 'اللي': 1, 'الذي': 1, 'دلوقتي': 1, 'كمان': 1 };

    /* مرادفات بسيطة — زوّد عليها من تبويب Synonyms لو حبيت */
    var SYN = { 'رخيص': 'ارخص', 'رخيصه': 'ارخص', 'فنادق': 'فندق', 'اغلي': 'غالي',
      'اوض': 'غرف', 'اوضه': 'غرفه', 'عايزين': 'عايز', 'مصري': 'جنيه' };

    function tokens(s, forQuery) {
      var n = normalize(s).split(' ');
      var out = [];
      for (var i = 0; i < n.length; i++) {
        var t = n[i];
        if (!t) { continue; }
        if (forQuery) {
          if (SYN[t]) { t = SYN[t]; }
          if (STOP[t]) { continue; }
        }
        if (t.length > 1) { out.push(t); }
      }
      return out;
    }

    function hitCount(needles, hay) {
      var hit = 0;
      for (var i = 0; i < needles.length; i++) {
        if (hay.indexOf(needles[i]) >= 0) { hit++; }
      }
      return hit;
    }

    function cityGuard(data, q) {
      /* لو الزائر ذكر مدينة، الإجابة لازم تكون لنفس المدينة */
      var found = [];
      var cities = (data && data.cities) || [];
      for (var i = 0; i < cities.length; i++) {
        var name = cities[i] && cities[i].name;
        if (!name) { continue; }
        if (q.indexOf(normalize(name)) >= 0) { found.push(name); }
      }
      return found;
    }

    /* بترجّع null بعد مدة محددة بدل ما تعلّق الصفحة */
    function within(promise, ms) {
      if (!ms) { return promise; }
      return new window.Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () {
          if (!done) { done = true; resolve(null); }
        }, ms);
        promise.then(function (value) {
          if (!done) { done = true; clearTimeout(timer); resolve(value); }
        });
      });
    }

    /* بيجاوب من طبقة الإجابات المحسوبة، من غير شبكة ومن غير موديل */
    function ask(text, maxWaitMs) {
      return within(load(), maxWaitMs === 0 ? 0 : (maxWaitMs || WAIT_MS)).then(function (data) {
        if (!data || !text) { return null; }
        var t0 = Date.now();
        var q = normalize(text);
        if (!q) { return null; }
        var qTok = tokens(text, true);
        if (!qTok.length) { return null; }
        var mentioned = cityGuard(data, q);
        var rows = data.answers || [];
        var best = null;
        var bestScore = 0;

        for (var i = 0; i < rows.length; i++) {
          var row = rows[i];
          if (!row || !row.a) { continue; }
          if (!row.__nq) { row.__nq = normalize(row.q); row.__nt = tokens(row.q, false); }
          if (mentioned.length && row.city && mentioned.indexOf(row.city) < 0) { continue; }

          var score = 0;
          if (row.__nq === q) {
            score = 1;
          } else {
            var cover = hitCount(qTok, row.__nq) / qTok.length;
            var back = row.__nt.length ? hitCount(row.__nt, q) / row.__nt.length : 0;
            score = Math.min(cover, back);
            if (score >= 0.75) { score += 0.001 * back; } /* كسر التعادل */
          }
          if (score > bestScore) { bestScore = score; best = row; }
        }

        if (!best || bestScore < 0.75) { return null; }
        return {
          answer: best.a,
          question: best.q,
          type: best.type,
          city: best.city,
          score: bestScore,
          from: memory ? memory.from : 'network',
          ms: Date.now() - t0
        };
      }).catch(function () { return null; });
    }

    /* بيدور على فندق بالمفتاح: عربي / لاتيني / فرانكو / من غير مسافات */
    function hotel(text, maxWaitMs) {
      return within(load(), maxWaitMs === 0 ? 0 : (maxWaitMs || WAIT_MS)).then(function (data) {
        if (!data || !text) { return null; }
        var q = normalize(text);
        if (q.length < 3) { return null; }
        var qTok = tokens(text, true);
        var rows = data.hotels || [];
        var best = null;
        var bestScore = 0;

        for (var i = 0; i < rows.length; i++) {
          var row = rows[i];
          if (!row) { continue; }
          if (!row.__nk) { row.__nk = normalize((row.key || '') + ' ' + (row.name || '')); }
          if (row.__nk.indexOf(q) >= 0) { return row; }        /* مطابقة مباشرة */
          var cover = qTok.length ? hitCount(qTok, row.__nk) / qTok.length : 0;
          if (cover > bestScore) { bestScore = cover; best = row; }
        }
        return bestScore >= 0.8 ? best : null;
      }).catch(function () { return null; });
    }

    /* ---------- الواجهة ---------- */

    /* بترجع دايمًا كائن، حتى لو مفيش داتا، عشان الكود اللي بيقرا منها ميكسرش */
    function meta() {
      if (!memory) {
        return { ready: false, version: null, savedAt: null, ageMs: null, from: 'none', ms: null };
      }
      return {
        ready: true,
        version: memory.version,
        savedAt: memory.savedAt,
        ageMs: Date.now() - memory.savedAt,
        from: memory.from,
        ms: memory.ms
      };
    }

    function clear() {
      var s = store();
      memory = null;
      loading = null;
      if (!s) { return; }
      try {
        var dead = [];
        for (var i = 0; i < s.length; i++) {
          var k = s.key(i);
          if (k && k.indexOf(NS) === 0) { dead.push(k); }
        }
        for (var j = 0; j < dead.length; j++) { s.removeItem(dead[j]); }
      } catch (e) {}
    }

    function escapeHtml(s) {
      return String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    window.EqamtekData = {
      load: load,
      ask: ask,
      hotel: hotel,
      meta: meta,
      refresh: function () { memory = null; return load({ force: true }); },
      clear: clear,
      onUpdate: function (fn) { if (typeof fn === 'function') { subs.push(fn); } },
      escape: escapeHtml
    };

    /* نبدأ التحميل بعد ما الصفحة ترسم، عشان ميزاحمش الصور والخطوط */
    function warm() {
      load().then(function (data) {
        if (data) { fire(data); }
      }).catch(function () {});
    }

    if (document && document.readyState === 'complete') {
      setTimeout(warm, 300);
    } else if (document && document.addEventListener) {
      document.addEventListener('DOMContentLoaded', function () { setTimeout(warm, 300); });
    }

  } catch (e) {
    /* أي خطأ غير متوقع: الصفحة تكمل، وبنحط واجهة فاضية عشان أي كود تاني ميكسرش */
    try {
      window.EqamtekData = window.EqamtekData || {
        load: function () { return null; }, ask: function () { return null; },
        hotel: function () { return null; },
        meta: function () { return { ready: false, version: null, from: 'none' }; },
        refresh: function () { return null; }, clear: function () {},
        onUpdate: function () {}, escape: function (s) { return String(s || ''); }
      };
    } catch (e2) {}
  }

})(window, document);
