import puppeteer from "puppeteer-core";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));

const CHROME = process.env.ECL_CHROME ||
  (process.platform === "win32"
    ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
    : "/usr/bin/google-chrome");
const THEME = process.env.ECL_THEME || "dark";
const BASE = process.env.ECL_BASE || path.join(here, "fixtures", THEME); // fixture dir
const OUT = process.env.ECL_OUT || path.join(here, "shots", THEME);      // screenshots

function fileUrl(p){
  let s = path.resolve(p).replace(/\\/g, "/");
  if(!s.startsWith("/")) s = "/" + s;
  return "file://" + s;
}

fs.mkdirSync(OUT, { recursive: true });

const pages = ["index.html","top.html","forum.html","teacher.html","conta.html","auth.html","admin.html","perfil.html","fechado.html"];
const widths = [[1440,900],[834,1112],[390,844]];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--no-sandbox","--allow-file-access-from-files"]
});

const results = [];
const consoleErrors = [];

async function shot(page, name){
  const side = await page.evaluate(() => {
    const s = document.getElementById("side");
    if(!s) return null;
    const c = s.querySelector(".sideCard");
    return { cls: s.className, op: c ? getComputedStyle(c).opacity : null, vis: c ? getComputedStyle(c).visibility : null };
  });
  if(side && side.cls.includes("open")){
    console.log("SIDE-SNAPSHOT " + name + " " + JSON.stringify(side));
  }
  await page.screenshot({ path: path.join(OUT, name + ".png"), fullPage: true });
  const after = await page.evaluate(() => {
    const s = document.getElementById("side");
    if(!s) return null;
    const c = s.querySelector(".sideCard");
    return { cls: s.className, op: c ? getComputedStyle(c).opacity : null };
  });
  if(after && after.cls.includes("open")){
    console.log("SIDE-AFTER " + name + " " + JSON.stringify(after));
  }
}

function log(name, ok, detail){
  results.push({ name, ok, detail: detail || "" });
  console.log((ok ? "PASS" : "FAIL") + " " + name + (detail ? " — " + detail : ""));
}

// helper to open a page
async function open(p, file, w, h){
  await p.setViewport({ width: w, height: h });
  const url = fileUrl(path.join(BASE, file));
  const errs = [];
  p.on("console", m => {
    if(m.type() !== "error") return;
    const t = m.text();
    // pre-migration noise: forum_feed (and later news_count) RPCs not
    // yet applied on the live DB (client falls back / skips). Remove
    // after running setup.sql. user_tags: M8 table, same story.
    const u = (m.location() && m.location().url) || "";
    if(/\/rpc\/(forum_feed|news_count)/.test(u) && /404/.test(t)) return;
    if(/\/rest\/v1\/user_tags/.test(u) && /404/.test(t)) return;
    errs.push(t);
  });
  p.on("pageerror", e => errs.push(String(e)));
  await p.goto(url, { waitUntil: "networkidle2", timeout: 60000 });
  // wait for data / ECL
  await new Promise(r => setTimeout(r, 3500));
  return errs;
}

const browserPage = await browser.newPage();

// stale theme from a prior run must not leak into fixtures
{
  await open(browserPage, "index.html", 1440, 900);
  await browserPage.evaluate(() => {
    try{ localStorage.removeItem("ecl-theme"); }catch(e){}
    // pre-accept the cookie bar so it never overlays clicks below;
    // block 10 re-tests it from a clean state
    localStorage.setItem("ecl-consent", "all");
    // site-closure redirect is off during QA (block 11 tests it);
    // real visitors have no flag → everything except admin redirects
    localStorage.setItem("ecl-open", "1");
  });
}

// ── Gate B: visual captures all pages × themes × widths ──
for(const [w,h] of widths){
  for(const file of pages){
    const errs = await open(browserPage, file, w, h);
    consoleErrors.push(...errs.map(e => file + "@" + w + ": " + e));
    await shot(browserPage, file.replace(".html","") + "-" + w + "-" + THEME);
    // mobile overflow check
    if(w === 390){
      const ov = await browserPage.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth
      }));
      log("overflow " + file + "@" + w + " " + THEME, ov.sw <= ov.iw, JSON.stringify(ov));
    }
  }
}

// ── Gate C: functional flows ──
// 1. index: load, count cards, accent search, filter, empty, clear
{
  const errs = await open(browserPage, "index.html", 1440, 900);
  const r = await browserPage.evaluate(() => ({
    ecl: typeof window.ECL === "object" && !!window.ECL.configured,
    cards: document.querySelectorAll(".tcard").length,
    rcount: (document.getElementById("rcount")||{}).textContent || "",
    navAcct: !!document.getElementById("acct"),
    acctHtml: (document.getElementById("acct")||{}).innerHTML || ""
  }));
  log("index ECL+data", r.ecl && r.cards > 0, JSON.stringify(r));
  log("index no page errors", errs.length === 0, errs.join("; "));

  // accent-insensitive search
  await browserPage.type("#q", "rosario");
  await new Promise(r => setTimeout(r, 400));
  const search = await browserPage.evaluate(() => ({
    cards: document.querySelectorAll(".tcard").length,
    rcount: (document.getElementById("rcount")||{}).textContent || ""
  }));
  log("index search rosario", search.cards >= 1, JSON.stringify(search));

  // clear + filter Docente
  await browserPage.evaluate(() => { document.getElementById("q").value = ""; });
  const fnOpts = await browserPage.evaluate(() => {
    const sel = document.getElementById("fn");
    return Array.from(sel.options).map(o => o.textContent);
  });
  log("index fn options built", fnOpts.length > 1, fnOpts.slice(0,5).join(" | "));
}

// 1b. index: loading skeleton + localStorage cache (slow stubs)
{
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  const cTeachers = [{ id: 1, name: "Helga Duarte", subject: "Matemática", fn: "Docente" }];
  for(let i = 2; i <= 30; i++) cTeachers.push({ id: i, name: "Professor " + i, subject: "Disciplina " + (i % 4), fn: "Docente" });
  const cRatings = [
    { id: 11, teacher_id: 1, user_id: "u2", clareza: 5, apoio: 5, justica: 3, comment: "", created_at: "2026-10-10T10:00:00Z" }
  ];
  let delay = 1200;
  const onReq = req => {
    const u = req.url();
    const json = body => {
      setTimeout(() => {
        try { req.respond({ status: 200, headers: CORS, contentType: "application/json", body }); } catch(e){}
      }, delay);
    };
    if(u.includes("/rest/v1/teachers")) return json(JSON.stringify(cTeachers));
    if(u.includes("/rest/v1/ratings")) return json(JSON.stringify(cRatings));
    if(u.includes("/rest/v1/rpc/")) return json(JSON.stringify({}));
    return req.continue();
  };
  await browserPage.evaluate(() => {
    localStorage.removeItem("ecl-cache");
    localStorage.removeItem("ecl-session");
  });
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);
  try {
    await browserPage.setViewport({ width: 1440, height: 900 });
    await browserPage.goto(
      "file:///" + path.join(BASE, "index.html").replace(/\\/g, "/"),
      { waitUntil: "domcontentloaded", timeout: 60000 });
    await new Promise(r => setTimeout(r, 300));
    const sk = await browserPage.evaluate(() => ({
      sk: document.querySelectorAll("#list .sk").length,
      tcards: document.querySelectorAll(".tcard").length
    }));
    log("index skeleton while loading", sk.sk >= 3 && sk.tcards === 0, JSON.stringify(sk));

    await new Promise(r => setTimeout(r, 2500));
    const done = await browserPage.evaluate(() => ({
      sk: document.querySelectorAll("#list .sk").length,
      tcards: document.querySelectorAll(".tcard").length,
      rcount: (document.getElementById("rcount")||{}).textContent || ""
    }));
    log("index skeleton hides after load",
      done.sk === 0 && done.tcards === 30 && /^30 professores$/.test(done.rcount),
      JSON.stringify(done));

    // reload with an even slower network — cache must serve instantly
    delay = 5000;
    await browserPage.goto(
      "file:///" + path.join(BASE, "index.html").replace(/\\/g, "/"),
      { waitUntil: "domcontentloaded", timeout: 60000 });
    await new Promise(r => setTimeout(r, 600));
    const cached = await browserPage.evaluate(() => ({
      tcards: document.querySelectorAll(".tcard").length,
      sk: document.querySelectorAll("#list .sk").length
    }));
    log("index cache serves on reload",
      cached.tcards === 30 && cached.sk === 0,
      JSON.stringify(cached));

    // cache stored under ecl-cache with the shared key
    const ck = await browserPage.evaluate(() => {
      try {
        const all = JSON.parse(localStorage.getItem("ecl-cache") || "{}");
        return { keys: Object.keys(all), has: !!(all["d-index"] && all["d-index"].v) };
      } catch(e){ return { keys: [], has: false }; }
    });
    log("index cache key d-index", ck.has && ck.keys.indexOf("d-index") >= 0, JSON.stringify(ck));
  } finally {
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
    // stub data must not leak into the live top/index checks below
    await browserPage.evaluate(() => localStorage.removeItem("ecl-cache"));
  }
}

// 2. top: load list, modes, criteria, chips
{
  const errs = await open(browserPage, "top.html", 1440, 900);
  const r = await browserPage.evaluate(() => ({
    rows: document.querySelectorAll(".rrow").length,
    ranked: document.querySelectorAll(".rrow:not(.norank)").length,
    few: document.querySelectorAll(".rrow.norank").length,
    fewHdr: (document.getElementById("list").textContent || "").includes("Avaliados poucas vezes"),
    hdr: (document.getElementById("rankHdr")||{}).textContent || "",
    segGone: !document.querySelector(".seg"),
    avgDefault: /Ordenado por m\u00e9dia/.test((document.getElementById("rankHdr")||{}).textContent || ""),
    chips: document.querySelectorAll("[data-role]").length,
    crits: document.querySelectorAll("[data-crit]").length,
    nota: !!document.getElementById("nota"),
    podium: document.querySelectorAll(".podium .p-card").length,
    podiumPos: Array.from(document.querySelectorAll(".podium .p-card")).map(c => c.getAttribute("data-pos")).join(""),
    podiumOrder: Array.from(document.querySelectorAll(".podium .p-card")).map(c => getComputedStyle(c).order).join(""),
    podiumFirst: !!document.querySelector('.podium .p-card.first[data-pos="1"]'),
    podiumState: (document.getElementById("list").textContent || "").indexOf("Ainda não há professores com 3") >= 0,
    restRank: ((document.querySelector(".rrow:not(.norank) .rrank") || {}).textContent || "").trim()
  }));
  log("top list (avg-only, no count mode)", r.rows > 0 && r.segGone && r.avgDefault && r.chips > 1 && r.crits === 4 && !r.nota, JSON.stringify(r));
  log("top honesty (n>=3 ranked + few section)",
    r.rows > 0 && r.ranked + r.few === r.rows && /mínimo de 3/.test(r.hdr) && (r.few === 0 || r.fewHdr),
    JSON.stringify({ ranked: r.ranked, few: r.few, fewHdr: r.fewHdr, hdr: r.hdr.slice(0,80) }));
  log("top podium (2-1-3) + list from 4th",
    r.podium >= 1 && r.podium <= 3 && r.podiumFirst && !(r.podium > 0 && r.podiumState) &&
      (r.podium < 3 || (r.restRank === "4" && r.podiumOrder === "213" && r.podiumPos === "123")),
    JSON.stringify({ podium: r.podium, pos: r.podiumPos, order: r.podiumOrder, first: r.podiumFirst, restRank: r.restRank }));

  // criterion tab changes header
  await browserPage.click('[data-crit="c"]');
  await new Promise(r2 => setTimeout(r2, 300));
  const cl = await browserPage.evaluate(() => ({
    on: !!document.querySelector('[data-crit="c"].on'),
    hdr: (document.getElementById("rankHdr")||{}).textContent || ""
  }));
  log("top crit clareza", cl.on && /Ordenado por clareza/.test(cl.hdr), JSON.stringify(cl));

  // role chip filter
  const chipSel = await browserPage.evaluate(() => {
    const chips = Array.from(document.querySelectorAll("[data-role]"));
    return chips.length > 1 ? chips[1].getAttribute("data-role") : null;
  });
  if(chipSel){
    await browserPage.click('[data-role="' + chipSel + '"]');
    await new Promise(r2 => setTimeout(r2, 300));
    const f = await browserPage.evaluate(() => ({
      on: !!document.querySelector('[data-role].on'),
      empty: (document.getElementById("list").textContent || "").indexOf("Nenhum professor") >= 0,
      rows: document.querySelectorAll(".rrow").length
    }));
    log("top role chip filter", f.on && (f.empty || f.rows > 0), JSON.stringify(f));
  }

  log("top no page errors", errs.length === 0, errs.join("; "));
}

// 3. forum: classic 3-view layout (home / list / thread), stubbed fixture
{
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  const fTeachers = [{ id: 1, name: "Helga Duarte", subject: "Matemática" }];
  const fBranches = [
    { id: 5, name: "Sala dos Professores", access_view: "all",
      access_publish: "user", access_reply: "user" }
  ];
  const fPosts = [
    { id: 1, parent_id: null, title: "Dúvida sobre horários", content: "Conteúdo do tópico",
      author_name: "Ana", user_id: "u2", teacher_id: 1, branch_id: null,
      pinned: false, score: 5, created_at: "2026-10-12T10:00:00Z" },
    { id: 2, parent_id: null, title: "Regras da comunidade", content: "Lê antes de publicar",
      author_name: "gate", user_id: "u1", teacher_id: null, branch_id: null,
      pinned: true, score: 0, created_at: "2026-10-10T09:00:00Z" },
    { id: 3, parent_id: null, title: "Tópico na sala", content: "Só aqui",
      author_name: "Ana", user_id: "u2", teacher_id: null, branch_id: 5,
      pinned: false, score: 0, created_at: "2026-10-13T08:00:00Z" },
    { id: 4, parent_id: 1, content: "Resposta directa",
      author_name: "Ana", user_id: "u2", branch_id: null,
      created_at: "2026-10-12T11:00:00Z" },
    { id: 5, parent_id: 4, content: "Resposta aninhada",
      author_name: "Carlos", user_id: null, branch_id: null,
      created_at: "2026-10-12T12:00:00Z" },
    { id: 6, parent_id: null, title: "Tópico novo", content: "Texto novo para o feed",
      author_name: "Ana", user_id: "u2", teacher_id: null, branch_id: null,
      pinned: false, score: 0, created_at: "2026-10-14T09:00:00Z" }
  ];
  const fProfiles = [
    { id: "u1", username: "gate", role: "owner" },
    { id: "u2", username: "ana", role: "user", country: "PT",
      muted_until: null, banned: false }
  ];
  const fSession = {
    token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "owner", id: "u1", email: "gate@eclisboa.net",
    created_at: "2026-01-01T00:00:00Z"
  };
  const voteHits = [];
  const voteState = {};
  fPosts.forEach(function(p){
    voteState[String(p.id)] = { mine: 0, score: p.score || 0 };
  });
  const reportHits = [];
  const onReq = req => {
    const u = req.url();
    const json = body => req.respond({ status: 200, headers: CORS, contentType: "application/json", body });
    if(u.includes("/rest/v1/teachers")) return json(JSON.stringify(fTeachers));
    if(u.includes("/rest/v1/forum_posts")) return json(JSON.stringify(fPosts));
    if(u.includes("/rest/v1/profiles")) return json(JSON.stringify(fProfiles));
    if(u.includes("/rest/v1/user_tags")) return json(JSON.stringify([
      { user_id: "u2", tag_id: 1, tags: { label: "Aveniggers Clan" } }
    ]));
    if(u.includes("/rest/v1/rpc/")){
      const fn = u.split("/rpc/")[1].split("?")[0];
      if(fn === "session_info" || fn === "login") return json(JSON.stringify(fSession));
      if(fn === "forum_feed") return json(JSON.stringify({ branches: fBranches, posts: fPosts }));
      if(fn === "news_count") return json(JSON.stringify({ count: 2 }));
      if(fn === "my_votes") return json(JSON.stringify({}));
      if(fn === "forum_vote"){
        let b = {};
        try{ b = JSON.parse(req.postData() || "{}"); }catch(e){}
        voteHits.push(b);
        const pid = String(b.p_id);
        const st = voteState[pid] || { mine: 0, score: 0 };
        let mine = b.p_value;
        let score;
        if(st.mine === 0){
          score = st.score + b.p_value;
        }else if(st.mine === b.p_value){
          score = st.score - b.p_value;
          mine = 0;
        }else{
          score = st.score + 2 * b.p_value;
        }
        voteState[pid] = { mine, score };
        return json(JSON.stringify({ score, mine }));
      }
      if(fn === "report_create"){
        let b = {};
        try{ b = JSON.parse(req.postData() || "{}"); }catch(e){}
        reportHits.push(b);
        return json(JSON.stringify({ ok: true }));
      }
      if(fn === "post_edit"){
        let body = {};
        try{ body = JSON.parse(req.postData() || "{}"); }catch(e){}
        return json(JSON.stringify({ id: body.p_id, content: body.p_content }));
      }
      return json(JSON.stringify({}));
    }
    return req.continue();
  };
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);

  try {
  // ensure anonymous baseline (clear any stub session from a prior run)
  await open(browserPage, "forum.html", 1440, 900);
  await browserPage.evaluate(() => {
    localStorage.removeItem("ecl-session");
    // last visit "before" the fixture posts (2026-10-12/13) → newdots
    localStorage.setItem("ecl-seen", "2026-10-11T00:00:00.000Z");
  });
  const errs = await open(browserPage, "forum.html", 1440, 900);
  const r = await browserPage.evaluate(() => {
    const vHome = document.getElementById("vHome");
    const vList = document.getElementById("vList");
    const vThread = document.getElementById("vThread");
    return {
      feedCards: document.querySelectorAll("#feedRows .postcard").length,
      feedPin: !!document.querySelector("#feedRows .pinchip"),
      feedVotes: document.querySelectorAll("#feedRows .vote").length,
      commRows: document.querySelectorAll("#commList .commrow").length,
      commText: (document.getElementById("commList") || {}).textContent || "",
      homeVisible: vHome && !vHome.classList.contains("hide"),
      listHidden: vList ? vList.classList.contains("hide") : false,
      threadHidden: vThread ? vThread.classList.contains("hide") : false,
      ntCardHidden: document.getElementById("ntCard").classList.contains("hide"),
      ntOpenHidden: document.getElementById("ntOpen").classList.contains("hide"),
      ntAnonShown: !document.getElementById("ntAnon").classList.contains("hide"),
      emoji: /💬/.test(document.body.textContent || ""),
      truncHidden: document.getElementById("truncWarn") ?
        document.getElementById("truncWarn").classList.contains("hide") : false,
      noCreate: !document.getElementById("createWrap")
    };
  });
  log("forum home feed + sidebar",
    r.feedCards >= 2 && r.feedPin && r.feedVotes >= 2 && r.commRows >= 2 &&
      r.homeVisible && r.listHidden && r.threadHidden && r.truncHidden &&
      r.noCreate && /tópico/.test(r.commText),
    JSON.stringify(r));
  log("forum composer gated (anon)", r.ntCardHidden && r.ntOpenHidden && r.ntAnonShown,
    JSON.stringify({ ntCardHidden: r.ntCardHidden, ntOpenHidden: r.ntOpenHidden, ntAnonShown: r.ntAnonShown }));
  log("forum no emoji", !r.emoji, String(r.emoji));

  // M8: author tag chips from stubbed user_tags
  const ftag = await browserPage.evaluate(() => ({
    tags: Array.from(document.querySelectorAll(".tag")).map(t => t.textContent).slice(0, 3)
  }));
  log("forum author tag chip", ftag.tags.some(t => t === "Aveniggers Clan"), JSON.stringify(ftag));

  log("forum no page errors", errs.length === 0, errs.join("; "));

  // M2: unread nav badge (stubbed news_count) + dots since last visit
  const news = await browserPage.evaluate(() => {
    const dot = document.querySelector('nav a[href="forum.html"] .navdot');
    return {
      newdots: document.querySelectorAll("#feedRows .newdot").length,
      badge: dot ? dot.textContent.trim() : null,
      badgeHidden: dot ? dot.classList.contains("hide") : true
    };
  });
  log("forum unread badge (stub news_count)",
    news.badge === "2" && !news.badgeHidden, JSON.stringify(news));
  log("forum newdot since last visit",
    news.newdots >= 2, JSON.stringify(news));

  // M2: grouped global search (topics / branches / teachers / people)
  await browserPage.type("#gq", "sala");
  await new Promise(r2 => setTimeout(r2, 300));
  const gs1 = await browserPage.evaluate(() => ({
    resultsShown: !document.getElementById("gResults").classList.contains("hide"),
    homeHidden: document.getElementById("gHome").classList.contains("hide"),
    topics: Array.from(document.querySelectorAll("#gTopics .tlink")).map(a => a.textContent),
    branches: Array.from(document.querySelectorAll("#gBranches .tlink")).map(a => a.textContent)
  }));
  log("forum global search topics+branches",
    gs1.resultsShown && gs1.homeHidden &&
      gs1.topics.some(t => t.indexOf("Tópico na sala") >= 0) &&
      gs1.branches.some(b => b.indexOf("Sala dos Professores") >= 0),
    JSON.stringify(gs1));

  await browserPage.evaluate(() => { document.getElementById("gq").value = ""; });
  await browserPage.type("#gq", "helga");
  await new Promise(r2 => setTimeout(r2, 300));
  const gs2 = await browserPage.evaluate(() => ({
    teachers: Array.from(document.querySelectorAll("#gTeachers .tlink")).map(a => a.textContent),
    peopleHidden: document.getElementById("gSecPeople").classList.contains("hide")
  }));
  log("forum global search teachers",
    gs2.teachers.some(t => t.indexOf("Helga Duarte") >= 0) && gs2.peopleHidden,
    JSON.stringify(gs2));

  await browserPage.evaluate(() => { document.getElementById("gq").value = ""; });
  await browserPage.type("#gq", "ana");
  await new Promise(r2 => setTimeout(r2, 300));
  const gs3 = await browserPage.evaluate(() => ({
    people: Array.from(document.querySelectorAll("#gPeople td")).map(td => td.textContent.trim())
  }));
  log("forum global search people",
    gs3.people.some(p => p.indexOf("ana") >= 0), JSON.stringify(gs3));

  await browserPage.evaluate(() => { document.getElementById("gq").value = ""; });
  await browserPage.type("#gq", "zzzzzqq");
  await new Promise(r2 => setTimeout(r2, 300));
  const gs4 = await browserPage.evaluate(() => ({
    state: (document.getElementById("gState").textContent || "").trim(),
    topicsHidden: document.getElementById("gSheetTopics").classList.contains("hide")
  }));
  log("forum global search empty state",
    /Nada corresponde/.test(gs4.state) && gs4.topicsHidden, JSON.stringify(gs4));

  await browserPage.evaluate(() => {
    const g = document.getElementById("gq");
    g.value = "";
    g.dispatchEvent(new Event("input"));
  });
  await new Promise(r2 => setTimeout(r2, 200));
  const gs5 = await browserPage.evaluate(() => ({
    homeVisible: !document.getElementById("gHome").classList.contains("hide"),
    resultsHidden: document.getElementById("gResults").classList.contains("hide")
  }));
  log("forum global search clears",
    gs5.homeVisible && gs5.resultsHidden, JSON.stringify(gs5));

  // navigation: sidebar comunidade → lista
  await browserPage.click('#commList a.tlink');
  await new Promise(r2 => setTimeout(r2, 350));
  const nav = await browserPage.evaluate(() => ({
    hash: location.hash,
    listVisible: !document.getElementById("vList").classList.contains("hide"),
    homeHidden: document.getElementById("vHome").classList.contains("hide"),
    rows: document.querySelectorAll("#listRows .postcard").length,
    title: (document.getElementById("lTitle")||{}).textContent || "",
    counts: (document.getElementById("lCounts")||{}).textContent || ""
  }));
  log("forum navigation home to list",
    nav.hash === "#comunidade-0" && nav.listVisible && nav.homeHidden &&
      nav.rows === 3 && nav.title === "Geral" && /tópicos/.test(nav.counts),
    JSON.stringify(nav));

  // cartões + ordenação Reddit (Atividade / Novos / Top)
  const lst = await browserPage.evaluate(() => {
    const firstNonPin = () => {
      const card = Array.from(document.querySelectorAll("#listRows .postcard"))
        .find(c => !c.querySelector(".pinchip"));
      const a = card ? card.querySelector(".tlink") : null;
      return a ? a.textContent : "";
    };
    const on = () => {
      const b = document.querySelector('#listSort [data-sort].on');
      return b ? b.getAttribute("data-sort") : "";
    };
    return {
      cards: document.querySelectorAll("#listRows .postcard").length,
      votes: document.querySelectorAll("#listRows .vote").length,
      pin: !!document.querySelector("#listRows .pinchip"),
      firstIsPinned: !!document.querySelector("#listRows .postcard:first-child .pinchip"),
      on: on(),
      firstNonPin: firstNonPin(),
      sorts: Array.from(document.querySelectorAll("#listSort [data-sort]"))
        .map(b => b.getAttribute("data-sort")).join(",")
    };
  });
  log("forum list cards + default sort",
    lst.cards === 3 && lst.votes === 3 && lst.pin && lst.firstIsPinned &&
      lst.on === "atividade" && lst.sorts === "atividade,novos,top" &&
      lst.firstNonPin === "Tópico novo",
    JSON.stringify(lst));

  await browserPage.click('#listSort [data-sort="top"]');
  await new Promise(r2 => setTimeout(r2, 250));
  const topState = await browserPage.evaluate(() => {
    const card = Array.from(document.querySelectorAll("#listRows .postcard"))
      .find(c => !c.querySelector(".pinchip"));
    const a = card ? card.querySelector(".tlink") : null;
    const on = document.querySelector('#listSort [data-sort].on');
    return { on: on ? on.getAttribute("data-sort") : "", first: a ? a.textContent : "" };
  });
  log("forum sort top by score",
    topState.on === "top" && topState.first === "Dúvida sobre horários",
    JSON.stringify(topState));

  await browserPage.click('#listSort [data-sort="novos"]');
  await new Promise(r2 => setTimeout(r2, 250));
  const novState = await browserPage.evaluate(() => {
    const card = Array.from(document.querySelectorAll("#listRows .postcard"))
      .find(c => !c.querySelector(".pinchip"));
    const a = card ? card.querySelector(".tlink") : null;
    const on = document.querySelector('#listSort [data-sort].on');
    return { on: on ? on.getAttribute("data-sort") : "", first: a ? a.textContent : "" };
  });
  log("forum sort novos by date",
    novState.on === "novos" && novState.first === "Tópico novo",
    JSON.stringify(novState));

  // part of the topic text shown under each title
  const exq = await browserPage.evaluate(() =>
    Array.from(document.querySelectorAll("#listRows .texsum"))
      .map(e => e.textContent.trim()));
  log("forum topic text under title",
    exq.length >= 2 && exq.every(t => t.length > 0) &&
      exq.some(t => t.indexOf("Conteúdo do tópico") === 0),
    JSON.stringify(exq));

  // open thread (anon): OP + login CTA, no reply textarea
  await browserPage.click('#listRows a[href="#topico-1"]');
  await new Promise(r2 => setTimeout(r2, 400));
  const th = await browserPage.evaluate(() => ({
    threadVisible: !document.getElementById("vThread").classList.contains("hide"),
    op: !!document.querySelector("#threadMount .op"),
    back: (document.querySelector("#threadMount .backlink")||{}).textContent || "",
    anonCta: !!document.querySelector('#threadMount a[href^="auth.html"]'),
    textarea: !!document.querySelector("#threadMount textarea"),
    cmts: document.querySelectorAll("#threadMount .cmt").length
  }));
  log("forum thread open (anon)",
    th.threadVisible && th.op && th.anonCta && !th.textarea && th.back.indexOf("Geral") >= 0 && th.cmts >= 2,
    JSON.stringify(th));

  // Reddit-style: comentário aninhado dentro do pai + votos + denúncia
  const fl = await browserPage.evaluate(() => {
    const flag = document.querySelector("#threadMount .op .flag");
    return {
      nested: !!document.querySelector(
        '#threadMount [data-post="4"] .kids [data-post="5"]'),
      kidsLine: !!document.querySelector('#threadMount [data-post="4"] .kids'),
      opVote: !!document.querySelector("#threadMount .op .vote"),
      cmtVote: !!document.querySelector("#threadMount .cmt .vote"),
      opScore: ((document.querySelector("#threadMount .op .vnum") || {}).textContent || ""),
      opReport: !!document.querySelector('#threadMount .op [data-report="post:1"]'),
      flagSrc: flag ? flag.getAttribute("src") : "",
      flagAlt: flag ? flag.getAttribute("alt") : ""
    };
  });
  log("forum thread nested tree + votes + report",
    fl.nested && fl.kidsLine && fl.opVote && fl.cmtVote &&
      fl.opScore === "5" && fl.opReport,
    JSON.stringify(fl));
  log("forum flag next to name",
    /flagcdn\.com\/20x15\/pt\.png/.test(fl.flagSrc) && fl.flagAlt === "PT",
    JSON.stringify({ flagSrc: fl.flagSrc, flagAlt: fl.flagAlt }));

  // mobile: sidebar comunidades em fluxo, sem tabelas antigas
  await open(browserPage, "forum.html", 390, 844);
  const m = await browserPage.evaluate(() => ({
    sideGone: !document.getElementById("side"),
    commRows: document.querySelectorAll("#commList .commrow").length,
    feedCards: document.querySelectorAll("#feedRows .postcard").length,
    homeVis: !document.getElementById("vHome").classList.contains("hide")
  }));
  log("forum mobile home feed",
    m.sideGone && m.commRows >= 2 && m.feedCards >= 2 && m.homeVis,
    JSON.stringify(m));

  // logged-in pass: composer button + create form hidden for plain users
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake",
    exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate",
    role: "user",
    email: "gate@eclisboa.net"
    })));
    await open(browserPage, "forum.html", 1440, 900);
  await new Promise(r2 => setTimeout(r2, 700));
  const lg = await browserPage.evaluate(() => ({
    ntOpenShown: !document.getElementById("ntOpen").classList.contains("hide"),
    ntAnonHidden: document.getElementById("ntAnon").classList.contains("hide"),
    ntCardHidden: document.getElementById("ntCard").classList.contains("hide"),
    acctOk: ((document.getElementById("acct")||{}).innerHTML||"").includes("Olá"),
    noCreateWrap: !document.getElementById("createWrap"),
    noScForm: !document.getElementById("scForm")
  }));
  log("forum composer button (logged in)",
    lg.ntOpenShown && lg.ntAnonHidden && lg.ntCardHidden && lg.acctOk && lg.noCreateWrap && lg.noScForm,
    JSON.stringify(lg));

  await browserPage.click("#ntOpen");
  await new Promise(r2 => setTimeout(r2, 250));
  const comp = await browserPage.evaluate(() => ({
    cardShown: !document.getElementById("ntCard").classList.contains("hide"),
    openHidden: document.getElementById("ntOpen").classList.contains("hide")
  }));
  log("forum composer opens", comp.cardShown && comp.openHidden, JSON.stringify(comp));

  await browserPage.click("#ntCancel");
  await new Promise(r2 => setTimeout(r2, 250));
  const comp2 = await browserPage.evaluate(() => ({
    cardHidden: document.getElementById("ntCard").classList.contains("hide"),
    openShown: !document.getElementById("ntOpen").classList.contains("hide")
  }));
  log("forum composer cancels", comp2.cardHidden && comp2.openShown, JSON.stringify(comp2));

  // thread view: static reply box at the end of the thread
  await browserPage.evaluate(() => { location.hash = "#topico-1"; });
  await new Promise(r2 => setTimeout(r2, 400));
  const th2 = await browserPage.evaluate(() => {
    const rb = document.querySelector("#threadMount .rbox");
    return {
      rbox: !!rb,
      rboxPos: rb ? getComputedStyle(rb).position : "",
      textarea: !!document.querySelector("#threadMount textarea")
    };
  });
  log("forum thread reply box",
    th2.rbox && th2.rboxPos === "static" && th2.textarea,
    JSON.stringify(th2));

  // owner pass: pin controls on the topic (goto of the identical URL is a
  // same-document no-op — force a real reload so the thread re-renders)
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake",
    exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate",
    role: "owner",
    id: "u1",
    email: "gate@eclisboa.net"
    })));
  await browserPage.setViewport({ width: 1440, height: 900 });
  await browserPage.reload({ waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r2 => setTimeout(r2, 3500));
  const ow = await browserPage.evaluate(() => {
    const pin = document.querySelector("#threadMount [data-pin]");
    return {
      threadVisible: !document.getElementById("vThread").classList.contains("hide"),
      pin: pin ? pin.textContent.trim() : "",
      del: !!document.querySelector("#threadMount [data-del]")
    };
  });
  log("forum owner pin controls",
    ow.threadVisible && ow.pin === "fixar" && ow.del, JSON.stringify(ow));

  // votos no OP (Reddit-style): UI, payload, score
  const v0 = await browserPage.evaluate(() => ({
    num: ((document.querySelector("#threadMount .op .vnum") || {}).textContent || ""),
    up: !!document.querySelector("#threadMount .op .votebtn.up"),
    down: !!document.querySelector("#threadMount .op .votebtn.down")
  }));
  log("forum vote UI on OP",
    v0.up && v0.down && v0.num === "5", JSON.stringify(v0));

  await browserPage.click("#threadMount .op .votebtn.up");
  await new Promise(r2 => setTimeout(r2, 400));
  const v1 = await browserPage.evaluate(() => ({
    num: ((document.querySelector("#threadMount .op .vnum") || {}).textContent || ""),
    on: document.querySelector("#threadMount .op .votebtn.up").classList.contains("on")
  }));
  const vote1 = voteHits[voteHits.length - 1];
  log("forum vote up payload + score",
    vote1 && vote1.p_id === 1 && vote1.p_value === 1 &&
      vote1.p_token === "gate-fake" && v1.num === "6" && v1.on,
    JSON.stringify({ vote1, v1 }));

  // clique repetido → anula o voto
  await browserPage.click("#threadMount .op .votebtn.up");
  await new Promise(r2 => setTimeout(r2, 400));
  const v2 = await browserPage.evaluate(() => ({
    num: ((document.querySelector("#threadMount .op .vnum") || {}).textContent || ""),
    on: document.querySelector("#threadMount .op .votebtn.up").classList.contains("on")
  }));
  log("forum vote toggle off", v2.num === "5" && !v2.on, JSON.stringify(v2));

  // downvote
  await browserPage.click("#threadMount .op .votebtn.down");
  await new Promise(r2 => setTimeout(r2, 400));
  const v3 = await browserPage.evaluate(() => ({
    num: ((document.querySelector("#threadMount .op .vnum") || {}).textContent || ""),
    on: document.querySelector("#threadMount .op .votebtn.down").classList.contains("on")
  }));
  const vote3 = voteHits[voteHits.length - 1];
  log("forum vote down",
    vote3 && vote3.p_value === -1 && v3.num === "4" && v3.on,
    JSON.stringify({ vote3, v3 }));

  // denúncia em tópico alheio → askPick; cancelar não envia nada
  const repN = reportHits.length;
  await browserPage.click('#threadMount .op [data-report="post:1"]');
  await new Promise(r2 => setTimeout(r2, 300));
  const pk = await browserPage.evaluate(() => ({
    open: !!document.querySelector("dialog.ecl-dialog .ecl-pick"),
    opts: Array.from(
      document.querySelectorAll("dialog.ecl-dialog .ecl-pick button"))
      .map(b => b.textContent)
  }));
  log("forum report askPick",
    pk.open && pk.opts.length === 4 && pk.opts[0] === "Spam",
    JSON.stringify(pk));
  await browserPage.click("dialog.ecl-dialog .ecl-actions .logout");
  await new Promise(r2 => setTimeout(r2, 250));
  const repAfter = await browserPage.evaluate(() =>
    !!document.querySelector("dialog.ecl-dialog"));
  log("forum report cancel sends nothing",
    !repAfter && reportHits.length === repN,
    JSON.stringify({ dlg: repAfter, hits: reportHits.length, repN }));

  // M2: edit is author-only — the owner did not write topic 1 (u2 did)
  const noEd = await browserPage.evaluate(() => ({
    opEdit: !!document.querySelector("#threadMount .op [data-edit]"),
    anyEdit: document.querySelectorAll("#threadMount [data-edit]").length
  }));
  log("forum edit button only for author",
    !noEd.opEdit && noEd.anyEdit === 0, JSON.stringify(noEd));

  // topic 2 is authored by the stub session (u1) → inline editor flow
  await browserPage.evaluate(() => { location.hash = "#topico-2"; });
  await new Promise(r2 => setTimeout(r2, 400));
  const own = await browserPage.evaluate(() => ({
    edit: !!document.querySelector("#threadMount .op [data-edit]"),
    del: !!document.querySelector("#threadMount [data-del]"),
    noReport: !document.querySelector("#threadMount .op [data-report]")
  }));
  log("forum edit button on own topic",
    own.edit && own.del && own.noReport, JSON.stringify(own));

  await browserPage.click("#threadMount .op [data-edit]");
  await new Promise(r2 => setTimeout(r2, 300));
  const ed0 = await browserPage.evaluate(() => {
    const ta = document.querySelector("#threadMount .op [data-editta]");
    return {
      ta: !!ta,
      val: ta ? ta.value : "",
      save: !!document.querySelector("[data-editsave]"),
      cancel: !!document.querySelector("[data-editcancel]")
    };
  });
  log("forum edit opens textarea with content",
    ed0.ta && ed0.val.indexOf("Lê antes de publicar") === 0, JSON.stringify(ed0));

  await browserPage.evaluate(() => {
    const ta = document.querySelector("#threadMount .op [data-editta]");
    ta.value = "Conteudo editado pelo gate";
    ta.dispatchEvent(new Event("input"));
  });
  await browserPage.click("#threadMount [data-editsave]");
  await new Promise(r2 => setTimeout(r2, 500));
  const ed1 = await browserPage.evaluate(() => ({
    body: (document.querySelector("#threadMount .op .pbody") || {}).textContent || "",
    taGone: !document.querySelector("#threadMount [data-editta]"),
    toast: (document.getElementById("eclToasts") || {}).textContent || ""
  }));
  log("forum edit saves (stub post_edit)",
    ed1.body === "Conteudo editado pelo gate" && ed1.taGone &&
      /editada/.test(ed1.toast),
    JSON.stringify(ed1));

  // create form moved out of the forum (admin panel only)
  await open(browserPage, "forum.html", 1440, 900);
  await new Promise(r2 => setTimeout(r2, 700));
  const moved = await browserPage.evaluate(() => ({
    noCreateWrap: !document.getElementById("createWrap"),
    noScForm: !document.getElementById("scForm"),
    noScRestrict: !document.getElementById("scRestrict"),
    commRows: document.querySelectorAll("#commList .commrow").length
  }));
  log("forum create form moved to admin",
    moved.noCreateWrap && moved.noScForm && moved.noScRestrict && moved.commRows >= 2,
    JSON.stringify(moved));
  await browserPage.screenshot({ path: path.join(OUT, "forum-home-" + THEME + ".png"), fullPage: false });

  } finally {
    // cleanup: back to anonymous for later blocks
    await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
  }
}

// 3b. forum: flagged reply → pending toast (stubbed RPC)
{
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  const fPosts2 = [
    { id: 1, parent_id: null, title: "Dúvida", content: "Conteúdo",
      author_name: "Ana", user_id: "u2", pinned: false, score: 0,
      created_at: "2026-10-12T10:00:00Z" },
    { id: 4, parent_id: 1, content: "Resposta limpa",
      author_name: "Ana", user_id: "u2",
      created_at: "2026-10-12T11:00:00Z" }
  ];
  const replyHits = [];
  const onReq = req => {
    const u = req.url();
    const json = body => req.respond({ status: 200, headers: CORS,
      contentType: "application/json", body });
    if(u.includes("/rpc/forum_reply")){
      if(req.method() !== "POST"){
        req.respond({ status: 204, headers: CORS });
        return;
      }
      replyHits.push(JSON.parse(req.postData() || "{}"));
      return json(JSON.stringify({ pending: true }));
    }
    if(u.includes("/rpc/forum_feed"))
      return json(JSON.stringify({ branches: [], posts: fPosts2 }));
    if(u.includes("/rest/v1/forum_posts")) return json(JSON.stringify(fPosts2));
    if(u.includes("/rest/v1/teachers")) return json(JSON.stringify([]));
    if(u.includes("/rest/v1/profiles")) return json(JSON.stringify([
      { id: "u2", username: "ana", role: "user" }]));
    if(u.includes("/rest/v1/rpc/") || u.includes("/rpc/")){
      if(req.method() !== "POST"){
        req.respond({ status: 204, headers: CORS });
        return;
      }
      return json(JSON.stringify({}));
    }
    return req.continue();
  };
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "user", id: "u1", email: "gate@eclisboa.net"
    })));
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);
  try {
    await open(browserPage, "forum.html#topico-1", 1440, 900);
    await browserPage.evaluate(() => { location.hash = "#topico-1"; });
    await new Promise(r => setTimeout(r, 500));
    const ta = await browserPage.waitForSelector("#threadMount textarea", { timeout: 8000 });
    if(ta){
      await ta.type("resposta com fds aqui");
      const btn = await browserPage.$("#threadMount [data-rpsend]");
      if(btn) await btn.click();
      await new Promise(r => setTimeout(r, 500));
      const st = await browserPage.evaluate(() => ({
        msg: ((document.querySelector("#threadMount [data-rpmsg]") || {}).textContent || "")
      }));
      log("forum flagged reply pending msg",
        /aguarda moderação/.test(st.msg) && replyHits.length === 1 &&
          /fds/.test(replyHits[0].p_content || ""),
        JSON.stringify({ msg: st.msg, rpc: replyHits.length }));
    } else {
      log("forum flagged reply pending msg", false, "no reply textarea");
    }
  } finally {
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
    await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
  }
}

// 4. teacher: known id=1
{
  const errs = await open(browserPage, "teacher.html?id=1", 1440, 900);
  const r = await browserPage.evaluate(() => ({
    content: !document.getElementById("content").classList.contains("hide"),
    name: (document.getElementById("tName")||{}).textContent || "",
    stars: document.querySelectorAll(".stars span").length,
    rateGate: !document.getElementById("rateGate").classList.contains("hide"),
    rateFormHidden: document.getElementById("rateForm").classList.contains("hide"),
    acctLogin: ((document.getElementById("acct")||{}).innerHTML||"").includes("auth.html?next=")
  }));
  log("teacher load", r.content && r.name.length > 0, JSON.stringify(r));
  log("teacher rate gate (anon)", r.rateGate && r.rateFormHidden && r.acctLogin, JSON.stringify(r));

  // M4: collapsible histogram (collapsed by default) + comment sort controls
  const h = await browserPage.evaluate(() => {
    const card = document.getElementById("histCard");
    const body = document.getElementById("tHist");
    const tog = document.getElementById("histToggle");
    const rows = document.querySelectorAll("#tHist .hrow");
    let sum = 0;
    rows.forEach(row => {
      row.querySelectorAll(".hcount").forEach(c => { sum += Number(c.textContent) || 0; });
    });
    return {
      hidden: card.classList.contains("hide"),
      collapsed: body.classList.contains("hide"),
      expanded: tog.getAttribute("aria-expanded"),
      rows: rows.length,
      sum: sum,
      labels: Array.from(document.querySelectorAll("#tHist .hlabel")).map(l => l.textContent).join(","),
      bars: Array.from(document.querySelectorAll("#tHist .hbar")).map(b => b.style.height).filter(Boolean).length
    };
  });
  log("teacher histogram (collapsed by default)",
    h.hidden ? h.rows === 0 && h.collapsed : (h.collapsed && h.expanded === "false" && h.bars > 0),
    JSON.stringify(h));

  if(!h.hidden){
    await browserPage.click("#histToggle");
    await new Promise(r2 => setTimeout(r2, 200));
    const h2 = await browserPage.evaluate(() => {
      const body = document.getElementById("tHist");
      const tog = document.getElementById("histToggle");
      const rows = document.querySelectorAll("#tHist .hrow");
      let sum = 0;
      rows.forEach(row => {
        row.querySelectorAll(".hcount").forEach(c => { sum += Number(c.textContent) || 0; });
      });
      const bars = Array.from(document.querySelectorAll("#tHist .hbar"));
      return {
        collapsed: body.classList.contains("hide"),
        expanded: tog.getAttribute("aria-expanded"),
        rows: rows.length,
        sum: sum,
        labels: Array.from(document.querySelectorAll("#tHist .hlabel")).map(l => l.textContent).join(","),
        maxBar: Math.max.apply(null, bars.map(b => parseInt(b.style.height, 10) || 0))
      };
    });
    log("teacher histogram expands on click",
      !h2.collapsed && h2.expanded === "true" && h2.rows === 4 && h2.sum >= 1 &&
        h2.labels === "Clareza,Apoio,Justiça,Média" && h2.maxBar >= 40,
      JSON.stringify(h2));
  } else {
    log("teacher histogram expands on click (skipped: no ratings)", true, "");
  }

  const cs = await browserPage.evaluate(() => {
    const btns = Array.from(document.querySelectorAll("#cmSort .sortbtn"));
    const dates = Array.from(document.querySelectorAll("#comments .cm .meta")).map(m => m.textContent);
    return {
      btns: btns.length,
      on: (btns.find(b => b.classList.contains("on")) || {}).dataset?.csort,
      pressed: (btns.find(b => b.getAttribute("aria-pressed") === "true") || {}).dataset?.csort,
      cms: document.querySelectorAll("#comments .cm").length,
      firstTxt: ((document.querySelector("#comments .cm .txt") || {}).textContent || "").slice(0, 40)
    };
  });
  log("teacher comment sort default",
    cs.btns === 3 && cs.on === "new" && cs.pressed === "new",
    JSON.stringify({ btns: cs.btns, on: cs.on, pressed: cs.pressed, cms: cs.cms }));

  await browserPage.click('#cmSort [data-csort="old"]');
  await new Promise(r2 => setTimeout(r2, 150));
  const csOld = await browserPage.evaluate(() => {
    const btns = Array.from(document.querySelectorAll("#cmSort .sortbtn"));
    return {
      on: (btns.find(b => b.classList.contains("on")) || {}).dataset?.csort,
      pressed: (btns.find(b => b.getAttribute("aria-pressed") === "true") || {}).dataset?.csort,
      firstTxt: ((document.querySelector("#comments .cm .txt") || {}).textContent || "").slice(0, 40)
    };
  });
  log("teacher comment sort antigos",
    csOld.on === "old" && csOld.pressed === "old" &&
      (cs.cms < 2 || csOld.firstTxt !== cs.firstTxt),
    JSON.stringify(csOld));

  await browserPage.click('#cmSort [data-csort="best"]');
  await new Promise(r2 => setTimeout(r2, 150));
  const csBest = await browserPage.evaluate(() => {
    const btns = Array.from(document.querySelectorAll("#cmSort .sortbtn"));
    return {
      on: (btns.find(b => b.classList.contains("on")) || {}).dataset?.csort,
      pressed: (btns.find(b => b.getAttribute("aria-pressed") === "true") || {}).dataset?.csort
    };
  });
  log("teacher comment sort melhores",
    csBest.on === "best" && csBest.pressed === "best",
    JSON.stringify(csBest));

  log("teacher no page errors", errs.length === 0, errs.join("; "));
}

// 4c. teacher: 1/5 comment rule + flagged→pending message (stubbed RPC)
{
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "user", id: "u1", email: "gate@eclisboa.net"
    })));
  // sem cache vivo: os stubs abaixo têm de servir teacher+comentários
  await browserPage.evaluate(() => localStorage.removeItem("ecl-cache"));
  const rpcHits = [];
  const reportHits = [];
  const onReq = req => {
    const u = req.url();
    if(u.includes("/rpc/rating_create")){
      if(req.method() === "POST"){
        rpcHits.push(JSON.parse(req.postData() || "{}"));
        req.respond({ status: 200, headers: CORS,
          contentType: "application/json",
          body: JSON.stringify({ pending: true }) });
      } else {
        req.respond({ status: 204, headers: CORS });
      }
      return;
    }
    if(u.includes("/rpc/report_create")){
      if(req.method() === "POST"){
        reportHits.push(JSON.parse(req.postData() || "{}"));
        req.respond({ status: 200, headers: CORS,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }) });
      } else {
        req.respond({ status: 204, headers: CORS });
      }
      return;
    }
    if(u.includes("/rest/v1/teachers")){
      req.respond({ status: 200, headers: CORS,
        contentType: "application/json",
        body: JSON.stringify([{ id: 1, name: "Helga Duarte",
          subject: "Matemática" }]) });
      return;
    }
    if(u.includes("/rest/v1/ratings")){
      req.respond({ status: 200, headers: CORS,
        contentType: "application/json",
        body: JSON.stringify([
          { id: 101, teacher_id: 1, user_id: "u2", clareza: 5, apoio: 4,
            justica: 3, comment: "Comentário de outra pessoa",
            created_at: "2026-10-10T10:00:00Z" },
          { id: 102, teacher_id: 1, user_id: "u1", clareza: 3, apoio: 3,
            justica: 4, comment: "Meu próprio comentário",
            created_at: "2026-10-11T10:00:00Z" }
        ]) });
      return;
    }
    if(u.includes("/rest/v1/") || u.includes("/rpc/")){
      if(req.method() !== "POST"){
        req.respond({ status: 204, headers: CORS });
        return;
      }
      req.respond({ status: 200, headers: CORS,
        contentType: "application/json", body: "[]" });
      return;
    }
    req.continue();
  };
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);
  try {
    await open(browserPage, "teacher.html?id=1", 1440, 900);

    // score 1 (others valid) + no comment → inline error, no RPC fired
    await browserPage.evaluate(() => {
      const set = (k, idx) => {
        document.querySelectorAll('#rateForm .stars[data-k="' + k + '"] span')[idx].click();
      };
      set("c", 0); set("a", 2); set("j", 2);
      const cm = document.getElementById("cm");
      cm.value = "";
      cm.dispatchEvent(new Event("input"));
    });
    await browserPage.click("#send");
    await new Promise(r => setTimeout(r, 300));
    const v1 = await browserPage.evaluate(() => ({
      msg: (document.getElementById("msg") || {}).textContent || ""
    }));
    log("teacher 1/5 needs comment",
      /Comentário obrigatório quando a nota é 1 ou 5/.test(v1.msg) &&
        rpcHits.length === 0,
      JSON.stringify({ msg: v1.msg, rpc: rpcHits.length }));

    // valid scores + comment → pending message from RPC
    await browserPage.evaluate(() => {
      ["c","a","j"].forEach(k => {
        const spans = document.querySelectorAll('#rateForm .stars[data-k="' + k + '"] span');
        spans[2].click();
      });
      const cm = document.getElementById("cm");
      cm.value = "que merda de aula";
      cm.dispatchEvent(new Event("input"));
    });
    await browserPage.click("#send");
    await new Promise(r => setTimeout(r, 500));
    const v2 = await browserPage.evaluate(() => ({
      msg: (document.getElementById("msg") || {}).textContent || "",
      cleared: document.getElementById("cm").value === ""
    }));
    log("teacher pending message",
      /aguarda moderação/.test(v2.msg) && v2.cleared && rpcHits.length === 1 &&
        rpcHits[0].p_comment === "que merda de aula",
      JSON.stringify({ msg: v2.msg, rpc: rpcHits.length,
        comments: rpcHits.map(h => h.p_comment) }));

    // denúncia: botão só em comentário alheio (o meu fica oculto)
    const rb = await browserPage.evaluate(() => ({
      all: document.querySelectorAll("#comments [data-report]").length,
      other: document.querySelectorAll('#comments [data-report="rating:101"]').length,
      own: document.querySelectorAll('#comments [data-report="rating:102"]').length
    }));
    log("teacher report button (own hidden)",
      rb.all === 1 && rb.other === 1 && rb.own === 0, JSON.stringify(rb));

    // askPick com os 4 motivos
    await browserPage.click('#comments [data-report="rating:101"]');
    await new Promise(r2 => setTimeout(r2, 300));
    const pick = await browserPage.evaluate(() => {
      const d = document.querySelector("dialog.ecl-dialog .ecl-pick");
      return {
        open: !!document.querySelector("dialog.ecl-dialog"),
        opts: d ? Array.from(d.querySelectorAll("button")).map(b => b.textContent) : []
      };
    });
    log("teacher report askPick reasons",
      pick.open && pick.opts.length === 4 &&
        pick.opts[0] === "Spam" && /Ofensas/.test(pick.opts[1]) &&
        /Fora do tema/.test(pick.opts[2]) && pick.opts[3] === "Outro",
      JSON.stringify(pick));

    // escolher "Spam" → payload report_create
    await browserPage.click("dialog.ecl-dialog .ecl-pick button");
    await new Promise(r2 => setTimeout(r2, 400));
    const rep = reportHits[reportHits.length - 1];
    log("teacher report_create payload",
      rep && rep.p_target_type === "rating" && rep.p_target_id === 101 &&
        rep.p_reason === "spam" && rep.p_token === "gate-fake",
      JSON.stringify(rep));
  } finally {
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
    await browserPage.evaluate(() => {
      localStorage.removeItem("ecl-session");
      // stub responses must not poison the teacher cache for later blocks
      localStorage.removeItem("ecl-cache");
    });
  }
}

// 4b. perfil: public profile page (stubbed)
{
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  const pProfiles = [
    { id: "u1", username: "gate", role: "owner", country: null,
      muted_until: null, banned: false, created_at: "2026-01-01T00:00:00Z" },
    { id: "u2", username: "ana", role: "user", country: "PT",
      muted_until: "2099-01-01T00:00:00Z", banned: false,
      created_at: "2026-02-02T00:00:00Z" }
  ];
  const pRatings = [
    { id: 21, teacher_id: 1, user_id: "u1", clareza: 5, apoio: 4, justica: 3,
      comment: "Boa explicação", created_at: "2026-10-09T09:00:00Z" },
    { id: 22, teacher_id: 2, user_id: "u1", clareza: 2, apoio: 2, justica: 5,
      comment: "", created_at: "2026-10-08T09:00:00Z" }
  ];
  const pTeachers = [
    { id: 1, name: "Helga Duarte", subject: "Matemática" },
    { id: 2, name: "Professor 2", subject: "Disciplina 2" }
  ];
  const onReq = req => {
    const u = req.url();
    const json = body => req.respond({ status: 200, headers: CORS, contentType: "application/json", body });
    if(u.includes("/rest/v1/profiles")) return json(JSON.stringify(pProfiles));
    if(u.includes("/rest/v1/ratings"))
      return json(JSON.stringify(u.includes("user_id=eq.u2") ? [] : pRatings));
    if(u.includes("/rest/v1/teachers")) return json(JSON.stringify(pTeachers));
    if(u.includes("/rest/v1/user_tags"))
      return json(JSON.stringify(u.includes("user_id=eq.u2")
        ? [{ tag_id: 1, tags: { label: "Aveniggers Clan" } }]
        : []));
    if(u.includes("/rest/v1/rpc/")) return json(JSON.stringify({ count: 0 }));
    return req.continue();
  };
  await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);
  try {
    // public view (anon): u1 owner with 2 ratings
    const errs = await open(browserPage, "perfil.html?id=u1", 1440, 900);
    const pf = await browserPage.evaluate(() => ({
      content: !document.getElementById("content").classList.contains("hide"),
      name: (document.getElementById("pfName")||{}).textContent || "",
      badge: /CEO/.test((document.getElementById("pfBadge")||{}).textContent || ""),
      since: /Membro desde/.test((document.getElementById("pfSince")||{}).textContent || ""),
      stats: (document.getElementById("pfStats")||{}).textContent || "",
      rows: document.querySelectorAll("#pfList .cm").length,
      teacherLinks: document.querySelectorAll('#pfList a[href^="teacher.html"]').length,
      ownHidden: document.getElementById("pfOwn").classList.contains("hide"),
      chipsHidden: document.getElementById("pfChips").classList.contains("hide")
    }));
    log("perfil public view",
      pf.content && pf.name === "gate" && pf.badge && pf.since &&
        pf.rows === 2 && pf.teacherLinks === 2 && pf.ownHidden && pf.chipsHidden &&
        /2 avaliações/.test(pf.stats) && /1 com comentário/.test(pf.stats),
      JSON.stringify(pf));
    log("perfil no page errors", errs.length === 0, errs.join("; "));

    // own view (session u2): "Gerir conta" shown + mute chip
    await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
      token: "gate-fake",
      exp: Math.floor(Date.now() / 1000) + 3600,
    username: "ana",
    role: "user",
    id: "u2",
    email: "ana@eclisboa.net"
    })));
    const errs2 = await open(browserPage, "perfil.html?id=u2", 1440, 900);
    const own = await browserPage.evaluate(() => ({
      name: (document.getElementById("pfName")||{}).textContent || "",
      ownShown: !document.getElementById("pfOwn").classList.contains("hide"),
      manage: !!document.querySelector('#pfOwn a[href="conta.html"]'),
      chipsShown: !document.getElementById("pfChips").classList.contains("hide"),
      muted: /Silenciado até/.test((document.getElementById("pfChips")||{}).textContent || ""),
      empty: /Ainda não há avaliações/.test((document.getElementById("pfList")||{}).textContent || "")
    }));
    log("perfil own view + mute chip",
      own.name === "ana" && own.ownShown && own.manage &&
        own.chipsShown && own.muted && own.empty,
      JSON.stringify(own));

    // M8: tag chips in profile hero
    const ptag = await browserPage.evaluate(() =>
      Array.from(document.querySelectorAll("#pfTags .tag")).map(t => t.textContent));
    log("perfil hero tag chip",
      ptag.some(t => t === "Aveniggers Clan"), JSON.stringify(ptag));
    log("perfil own no page errors", errs2.length === 0, errs2.join("; "));

    // missing profile
    await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
    const errs3 = await open(browserPage, "perfil.html?id=zzz", 1440, 900);
    const miss = await browserPage.evaluate(() => ({
      missing: !document.getElementById("missing").classList.contains("hide"),
      contentHidden: document.getElementById("content").classList.contains("hide")
    }));
    log("perfil missing profile", miss.missing && miss.contentHidden, JSON.stringify(miss));
    log("perfil missing no page errors", errs3.length === 0, errs3.join("; "));

    // entry links from teacher comments (errors covered by section 4 live run)
    await browserPage.setViewport({ width: 1440, height: 900 });
    await browserPage.goto(
      "file:///" + path.join(BASE, "teacher.html").replace(/\\/g, "/") + "?id=1",
      { waitUntil: "networkidle2", timeout: 60000 });
    await new Promise(r2 => setTimeout(r2, 3500));
    const elinks = await browserPage.evaluate(() => ({
      cms: document.querySelectorAll("#comments .cm").length,
      links: document.querySelectorAll('#comments .who a[href^="perfil.html"]').length
    }));
    log("teacher comments link to perfil",
      elinks.cms === 0 || elinks.links >= 1, JSON.stringify(elinks));

    // mobile overflow (current page: teacher entry)
    await browserPage.setViewport({ width: 390, height: 844 });
    await new Promise(r2 => setTimeout(r2, 250));
    const mov = await browserPage.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth
    }));
    log("teacher entry mobile no overflow", mov.sw <= mov.iw, JSON.stringify(mov));
    await browserPage.setViewport({ width: 1440, height: 900 });
  } finally {
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
    await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
  }
}

// 5. auth: login-only (registo removido — só Google cria contas)
{
  const errs = await open(browserPage, "auth.html?next=top.html", 1440, 900);
  const r = await browserPage.evaluate(() => ({
    title: (document.getElementById("authTitle") || {}).textContent || "",
    btn: (document.getElementById("auBtn") || {}).textContent || "",
    cfgHidden: document.getElementById("cfgWarn").classList.contains("hide"),
    rulesShown: getComputedStyle(document.getElementById("auRules")).display !== "none",
    lenShown: getComputedStyle(document.querySelector('[data-rule="len"]')).display !== "none",
    google: !!document.getElementById("auGoogle"),
    googleTxt: ((document.getElementById("auGoogle") || {}).textContent || "").trim(),
    placeholder: document.getElementById("auUser").placeholder,
    warn: (document.body.textContent || "").includes("Não há recuperação por email"),
    noMode: !document.getElementById("modeReg") && !document.getElementById("modeLogin"),
    noEmailField: !document.getElementById("auEmail"),
    noPass2: !document.getElementById("auPass2"),
    noMatchRule: !document.querySelector('[data-rule="match"]'),
    googleOnly: /Conta nova/.test(document.body.textContent || "") &&
      /apenas com Google/.test(document.body.textContent || "")
  }));
  log("auth login screen (no register UI)",
    r.title === "Entrar" && r.btn === "Entrar" && r.cfgHidden &&
      r.noMode && r.noEmailField && r.noPass2 && r.noMatchRule && r.googleOnly,
    JSON.stringify(r));
  log("auth google button",
    r.google && /Google/.test(r.googleTxt), JSON.stringify({ google: r.google, googleTxt: r.googleTxt }));
  log("auth checklist + no-reset warn",
    r.rulesShown && r.lenShown && r.warn &&
      /Email ou username/.test(r.placeholder),
    JSON.stringify(r));

  // live len rule: short then valid password
  await browserPage.evaluate(() => { const p = document.getElementById("auPass"); p.value = ""; p.dispatchEvent(new Event("input")); });
  await browserPage.type("#auPass", "abc");
  await new Promise(r2 => setTimeout(r2, 100));
  const short = await browserPage.evaluate(() => document.querySelector('[data-rule="len"]').classList.contains("ok"));
  await browserPage.evaluate(() => { const p = document.getElementById("auPass"); p.value = ""; p.dispatchEvent(new Event("input")); });
  await browserPage.type("#auPass", "abcdefgh");
  await new Promise(r2 => setTimeout(r2, 100));
  const valid = await browserPage.evaluate(() => document.querySelector('[data-rule="len"]').classList.contains("ok"));
  log("auth live len rule", !short && valid, JSON.stringify({ short, valid }));

  // ident com domínio errado → erro inline, nenhum RPC
  await browserPage.evaluate(() => {
    const u = document.getElementById("auUser");
    u.value = "x@gmail.com";
    u.dispatchEvent(new Event("input"));
  });
  await browserPage.click("#auBtn");
  await new Promise(r2 => setTimeout(r2, 300));
  const domErr = await browserPage.evaluate(() => ({
    msg: (document.getElementById("auMsg") || {}).textContent || ""
  }));
  log("auth ident domain validation",
    /@eclisboa\.net/.test(domErr.msg), JSON.stringify(domErr));

  // username inválido → erro inline, inputs preservados
  await browserPage.evaluate(() => { const u = document.getElementById("auUser"); u.value = "x"; u.dispatchEvent(new Event("input")); });
  await browserPage.click("#auBtn");
  await new Promise(r2 => setTimeout(r2, 300));
  const err = await browserPage.evaluate(() => ({
    msg: (document.getElementById("auMsg") || {}).textContent || "",
    user: (document.getElementById("auUser") || {}).value || "",
    pass: (document.getElementById("auPass") || {}).value || ""
  }));
  log("auth inline error keeps input",
    err.msg.length > 0 && err.user === "x" && err.pass === "abcdefgh",
    JSON.stringify(err));

  // código: Google é o único caminho de registo (sem register/p_email)
  const aSrc = fs.readFileSync(path.join(BASE, "auth.html"), "utf8");
  log("auth google-only wiring",
    /signInWithOAuth/.test(aSrc) && /login_google/.test(aSrc) &&
      /p_ident/.test(aSrc) && !/"register"/.test(aSrc) &&
      !/p_email/.test(aSrc),
    "");

  log("auth no page errors", errs.length === 0, errs.join("; "));
}

// 6. conta: redirect anon + edit flow (stub session, stubbed API)
{
  await browserPage.setViewport({ width: 1440, height: 900 });
  const url = fileUrl(path.join(BASE, "conta.html"));
  await browserPage.goto(url, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 2500));
  const loc = browserPage.url();
  log("conta redirects anon", loc.includes("auth.html"), loc);

  // email lock: sem email associado → qualquer página cai na conta
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "user", id: "u1"
  })));
  await browserPage.goto(fileUrl(path.join(BASE, "index.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const lockUrl = browserPage.url();
  log("email lock redirects to conta", lockUrl.includes("conta.html"), lockUrl);

  // com email associado → fica na página
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "user", id: "u1", email: "gate@eclisboa.net"
  })));
  await browserPage.goto(fileUrl(path.join(BASE, "index.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 500));
  const openUrl = browserPage.url();
  log("bound session stays on index", openUrl.includes("index.html"), openUrl);

  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake",
    exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate",
    role: "user",
    id: "u1",
    email: "gate@eclisboa.net",
    created_at: "2026-01-05T00:00:00Z"
  })));

  let updCalled = false;
  let updBody = null;
  let ctvCalled = false;
  let ctvBody = null;
  let emCalled = false;
  let emBody = null;
  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  const onReq = req => {
    const u = req.url();
    if(u.includes("/rest/v1/teachers")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify([{ id: 1, name: "Helga Duarte", subject: "Matemática", branch: "CFE-1" }]) });
    } else if(u.includes("/rest/v1/profiles")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify([{ id: "u1", username: "gate", role: "user", country: "PT" }]) });
    } else if(u.includes("/rpc/my_ratings")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify([{ id: 7, teacher_id: 1, clareza: 4, apoio: 5, justica: 3,
          comment: "Bom professor", created_at: "2026-10-10T10:00:00.000Z" }]) });
    } else if(u.includes("/rpc/my_pending")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify({ rows: [{ id: 3, kind: "rating",
          payload: { teacher_id: 1, clareza: 1, apoio: 3, justica: 4,
            comment: "que merda de aula" },
          created_at: "2026-10-11T10:00:00.000Z" }] }) });
    } else if(u.includes("/rpc/rating_update")){
      updCalled = true;
      updBody = req.postData();
      req.respond({ status: 200, headers: CORS, contentType: "application/json", body: JSON.stringify({}) });
    } else if(u.includes("/rpc/user_set_country")){
      ctvCalled = true;
      ctvBody = req.postData();
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify({ country: "FR" }) });
    } else if(u.includes("/rpc/user_set_email")){
      emCalled = true;
      emBody = req.postData();
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify({ ok: true, email: "novo@eclisboa.net" }) });
    } else if(u.includes("/auth/v1/")){
      // endpoints do Supabase Auth (signOut pós-associação etc.)
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify({}) });
    } else if(u.includes("/rest/v1/user_tags")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify([{ user_id: "u1", tag_id: 1, tags: { label: "Aveniggers Clan" } }]) });
    } else if(u.includes("/rest/v1/tags")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify([{ id: 1, label: "Aveniggers Clan" }, { id: 2, label: "QA Tag" }]) });
    } else if(u.includes("/rpc/logout")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json", body: JSON.stringify({}) });
    } else if(u.includes("/rpc/")){
      // genéricas (ex.: news_count com o JWT plantado) — não sair para a API real
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify({}) });
    } else if(u.includes("/rest/v1/")){
      req.respond({ status: 200, headers: CORS, contentType: "application/json",
        body: JSON.stringify([]) });
    } else {
      req.continue();
    }
  };
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);

  try {
    const errs = await open(browserPage, "conta.html", 1440, 900);
    const r = await browserPage.evaluate(() => ({
      name: (document.getElementById("cName")||{}).textContent || "",
      rows: document.querySelectorAll(".mrow").length,
      meta: (document.querySelector(".mrow .meta")||{}).textContent || "",
      cmt: (document.querySelector(".mrow .cmt")||{}).textContent || ""
    }));
    log("conta session + rows", r.name === "gate" && r.rows === 1 && /Clareza 4/.test(r.meta) && r.cmt === "Bom professor", JSON.stringify(r));
    log("conta row date", /10\/10\/2026/.test(r.meta), r.meta);

    // admin button: hidden for plain users, shown for moderators+
    const admHidden = await browserPage.evaluate(() => {
      const a = document.getElementById("cAdmin");
      return { exists: !!a, href: a ? a.getAttribute("href") : "",
        hidden: a ? a.classList.contains("hide") : null };
    });
    log("conta admin btn hidden (user)",
      admHidden.exists && admHidden.href === "admin.html" && admHidden.hidden,
      JSON.stringify(admHidden));

    await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "moderator", id: "u1", email: "gate@eclisboa.net", created_at: "2026-01-05T00:00:00Z"
    })));
    const errsMod = await open(browserPage, "conta.html", 1440, 900);
    const admShown = await browserPage.evaluate(() => {
      const a = document.getElementById("cAdmin");
      return { hidden: a ? a.classList.contains("hide") : null,
        visible: a ? getComputedStyle(a).display !== "none" : false };
    });
    log("conta admin btn shown (moderator)",
      !admShown.hidden && admShown.visible,
      JSON.stringify({ admShown, errs: errsMod }));
    // restore the user session the rest of the block expects
    await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "user", id: "u1", email: "gate@eclisboa.net", created_at: "2026-01-05T00:00:00Z"
    })));
    await open(browserPage, "conta.html", 1440, 900);

    // open edit: score inputs populated (scores now editable)
    await browserPage.click('[data-edit-btn="7"]');
    await new Promise(r2 => setTimeout(r2, 250));
    const ed = await browserPage.evaluate(() => {
      const c = document.querySelector('[data-rid="7"][data-sc="c"]');
      const a = document.querySelector('[data-rid="7"][data-sc="a"]');
      const j = document.querySelector('[data-rid="7"][data-sc="j"]');
      const ta = document.querySelector('[data-edit="7"]');
      return {
        has: !!(c && a && j && ta),
        c: c ? c.value : "", a: a ? a.value : "", j: j ? j.value : "",
        ta: ta ? ta.value : ""
      };
    });
    log("conta edit scores enabled", ed.has && ed.c === "4" && ed.a === "5" && ed.j === "3" && ed.ta === "Bom professor", JSON.stringify(ed));

    // invalid score → inline error, no rpc fired
    await browserPage.evaluate(() => {
      const c = document.querySelector('[data-rid="7"][data-sc="c"]');
      c.value = "9";
      c.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await browserPage.click('[data-save="7"]');
    await new Promise(r2 => setTimeout(r2, 300));
    const bad = await browserPage.evaluate(() => ({
      msg: (document.querySelector('[data-msg="7"]')||{}).textContent || "",
      stillOpen: !!document.querySelector('[data-rid="7"][data-sc="c"]')
    }));
    log("conta score validation", /1 e 5/.test(bad.msg) && bad.stillOpen && !updCalled, JSON.stringify({ bad, updCalled }));

    // valid save → identical payload shape, edit closes, toast
    await browserPage.evaluate(() => {
      const c = document.querySelector('[data-rid="7"][data-sc="c"]');
      c.value = "3";
      c.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await browserPage.click('[data-save="7"]');
    await new Promise(r2 => setTimeout(r2, 600));
    let body = null;
    try { body = updBody ? JSON.parse(updBody) : null; } catch(e) {}
    const saved = await browserPage.evaluate(() => ({
      closed: !document.querySelector('[data-rid="7"][data-sc="c"]'),
      meta: (document.querySelector(".mrow .meta")||{}).textContent || "",
      toast: !!document.querySelector("#eclToasts .toast")
    }));
    log("conta save payload",
      updCalled && body && body.p_id === 7 && body.p_clareza === 3 && body.p_apoio === 5 && body.p_justica === 3 && body.p_comment === "Bom professor" && body.p_token === "gate-fake",
      JSON.stringify({ updCalled, body }));
    log("conta edit closes + toast", saved.closed && /Clareza 3/.test(saved.meta) && saved.toast, JSON.stringify(saved));

    // pending chip from my_pending (stubbed row above)
    const pend = await browserPage.evaluate(() => {
      const el = document.getElementById("pendList");
      return {
        shown: !!el && !el.classList.contains("hide"),
        chip: el ? /Aguarda moderação/.test(el.textContent) : false,
        txt: el ? el.textContent.slice(0, 120) : ""
      };
    });
    log("conta pending chip", pend.shown && pend.chip, JSON.stringify(pend));

    // 1/5 edit rule: reopen edit, apoio=5 + empty comment → inline error
    await browserPage.click('[data-edit-btn="7"]');
    await new Promise(r2 => setTimeout(r2, 250));
    await browserPage.evaluate(() => {
      const a = document.querySelector('[data-rid="7"][data-sc="a"]');
      a.value = "5";
      a.dispatchEvent(new Event("input", { bubbles: true }));
      const ta = document.querySelector('[data-edit="7"]');
      ta.value = "";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await browserPage.click('[data-save="7"]');
    await new Promise(r2 => setTimeout(r2, 300));
    const bad5 = await browserPage.evaluate(() => ({
      msg: (document.querySelector('[data-msg="7"]')||{}).textContent || "",
      stillOpen: !!document.querySelector('[data-rid="7"][data-sc="c"]')
    }));
    log("conta 1/5 needs comment",
      /Comentário obrigatório/.test(bad5.msg) && bad5.stillOpen,
      JSON.stringify(bad5));

    // email: com conta associada não há banner de bloqueio
    const bnd = await browserPage.evaluate(() => ({
      bannerHidden: document.getElementById("bindWarn").classList.contains("hide"),
      now: (document.getElementById("cEmailNow") || {}).textContent || ""
    }));
    log("conta no bind banner when bound",
      bnd.bannerHidden && /gate@eclisboa\.net/.test(bnd.now),
      JSON.stringify(bnd));

    // conta sem email → banner + botão Google (sem campo manual)
    await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "user", id: "u1", created_at: "2026-01-05T00:00:00Z"
    })));
    await open(browserPage, "conta.html", 1440, 900);
    const unb = await browserPage.evaluate(() => ({
      banner: !document.getElementById("bindWarn").classList.contains("hide"),
      now: (document.getElementById("cEmailNow") || {}).textContent || "",
      googleBtn: !!document.getElementById("cEmailGoogle"),
      googleTxt: ((document.getElementById("cEmailGoogle") || {}).textContent || "").trim(),
      noManualInput: !document.getElementById("cEmail") &&
        !document.getElementById("cEmailSave")
    }));
    log("conta bind banner + google button when unbound",
      unb.banner && /Sem email associado/.test(unb.now) &&
        unb.googleBtn && /Google/.test(unb.googleTxt) && unb.noManualInput,
      JSON.stringify(unb));

    // troca automática: planta uma sessão Supabase (retorno do OAuth) e
    // verifica que user_set_email dispara só com p_token (sem p_email)
    await browserPage.evaluate(() => {
      localStorage.setItem(
        "sb-qsnncbwoybwkhwyepaai-auth-token",
        JSON.stringify({
          access_token: "fake-google-jwt",
          refresh_token: "fake-refresh",
          token_type: "bearer",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          expires_in: 3600,
          user: { id: "u1", email: "novo@eclisboa.net",
                  email_verified: true, role: "authenticated",
                  app_metadata: { provider: "google" },
                  user_metadata: { email: "novo@eclisboa.net" } }
        }));
    });
    await browserPage.goto(fileUrl(path.join(BASE, "conta.html")),
      { waitUntil: "domcontentloaded", timeout: 60000 });
    // espera a troca automática (rpc → toast dura ~3.4s: assert rápido)
    for(let i = 0; i < 40 && !emCalled; i++)
      await new Promise(r2 => setTimeout(r2, 100));
    await new Promise(r2 => setTimeout(r2, 150));
    let emObj = null;
    try { emObj = emBody ? JSON.parse(emBody) : null; } catch(e) {}
    const okEm = await browserPage.evaluate(() => ({
      banner: document.getElementById("bindWarn").classList.contains("hide"),
      now: (document.getElementById("cEmailNow") || {}).textContent || "",
      sess: (JSON.parse(localStorage.getItem("ecl-session") || "{}").email) || "",
      toast: !!document.querySelector("#eclToasts .toast"),
      supabaseGone: !localStorage.getItem("sb-qsnncbwoybwkhwyepaai-auth-token")
    }));
    log("conta google bind exchange (p_token only)",
      emCalled && emObj && emObj.p_token === "gate-fake" &&
        !("p_email" in (emObj || {})) && okEm.banner &&
        okEm.sess === "novo@eclisboa.net" && okEm.toast && okEm.supabaseGone,
      JSON.stringify({ emCalled, emObj, okEm }));

    // repor a sessão "bound" que o resto do bloco espera
    await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "user", id: "u1", email: "gate@eclisboa.net",
      created_at: "2026-01-05T00:00:00Z"
    })));
    await open(browserPage, "conta.html", 1440, 900);

    // country picker: preselected from own profile row + preview flag
    const ctv = await browserPage.evaluate(() => {
      const sel = document.getElementById("cCountry");
      const prev = document.querySelector("#cFlagPrev .flag");
      return {
        sel: !!sel,
        opts: sel ? sel.options.length : 0,
        val: sel ? sel.value : "",
        prev: !!prev,
        prevSrc: prev ? prev.src : ""
      };
    });
    log("conta country picker",
      ctv.sel && ctv.opts > 200 && ctv.val === "PT" && ctv.prev &&
        /flagcdn\.com\/20x15\/pt\.png/.test(ctv.prevSrc),
      JSON.stringify(ctv));

    // country save → user_set_country payload + preview updates
    await browserPage.evaluate(() => {
      const sel = document.getElementById("cCountry");
      sel.value = "FR";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await browserPage.click("#cCountrySave");
    await new Promise(r2 => setTimeout(r2, 500));
    let ctvBodyObj = null;
    try { ctvBodyObj = ctvBody ? JSON.parse(ctvBody) : null; } catch(e) {}
    const ctvSaved = await browserPage.evaluate(() => ({
      toast: !!document.querySelector("#eclToasts .toast"),
      prevSrc: (document.querySelector("#cFlagPrev .flag")||{}).src || ""
    }));
    log("conta country save payload",
      ctvCalled && ctvBodyObj && ctvBodyObj.p_country === "FR" &&
        ctvBodyObj.p_token === "gate-fake" && ctvSaved.toast &&
        /flagcdn\.com\/20x15\/fr\.png/.test(ctvSaved.prevSrc),
      JSON.stringify({ ctvCalled, ctvBodyObj, ctvSaved }));

    // M8: tags are owner-assigned — conta shows read-only chips, no picker
    const tg = await browserPage.evaluate(() => ({
      chips: document.querySelectorAll("#tagChips .chip").length,
      chipTxt: (document.getElementById("tagChips") || {}).textContent || "",
      noPicker: !document.querySelector("#tagChips [data-tag]") && !document.getElementById("tagSave"),
      ownerNote: /CEO atribui/i.test(document.getElementById("tagChips").closest(".card").textContent)
    }));
    log("conta tags read-only (owner-assigned)",
      tg.chips === 1 && tg.chipTxt.indexOf("Aveniggers Clan") >= 0 && tg.noPicker && tg.ownerNote,
      JSON.stringify(tg));

    // profile theme switch (claro/escuro)
    const pth = await browserPage.evaluate(async () => {
      const btns = Array.from(document.querySelectorAll("[data-themeswitch]"));
      const doc = document.documentElement;
      const cur = doc.getAttribute("data-theme") ||
        (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      const other = cur === "dark" ? "light" : "dark";
      const otherBtn = btns.find(b => b.getAttribute("data-themeswitch") === other);
      if(!otherBtn) return { has: false, count: btns.length };
      otherBtn.click();
      await new Promise(r => setTimeout(r, 120));
      const out = {
        has: true, cur: cur, count: btns.length,
        pressed: otherBtn.getAttribute("aria-pressed"),
        cls: otherBtn.classList.contains("on"),
        attr: doc.getAttribute("data-theme"),
        stored: localStorage.getItem("ecl-theme")
      };
      const back = document.querySelector('[data-themeswitch="' + cur + '"]');
      if(back) back.click();
      await new Promise(r => setTimeout(r, 80));
      return out;
    });
    log("conta theme switch claro/escuro",
      pth.has && pth.count === 2 && pth.pressed === "true" && pth.cls &&
        (pth.attr === "light" || pth.attr === "dark") && pth.stored === pth.attr,
      JSON.stringify(pth));

    log("conta no page errors", errs.length === 0, errs.join("; "));
  } finally {
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
    await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
  }
}

// 7. admin: login screen (anon) + full panel flow (stub session + stubbed API)
{
  // anonymous login screen
  const errs0 = await open(browserPage, "admin.html", 1440, 900);
  const anon = await browserPage.evaluate(() => ({
    login: !document.getElementById("loginScreen").classList.contains("hidden"),
    adminHidden: document.getElementById("adminScreen").classList.contains("hidden"),
    btn: !!document.getElementById("loginBtn")
  }));
  log("admin login screen",     anon.login && anon.adminHidden && anon.btn, JSON.stringify(anon));
  log("admin anon no page errors", errs0.length === 0, errs0.join("; "));

  // establish origin, then inject owner session
  await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
    token: "gate-fake",
    exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate",
    role: "owner",
    id: "u1",
    email: "gate@eclisboa.net",
    created_at: "2026-01-01T00:00:00Z"
  })));

  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Expose-Headers": "*"
  };
  const stubTeachers = [{ id: 1, name: "Helga Duarte", subject: "Matemática" }];
  for(let i = 2; i <= 30; i++) stubTeachers.push({ id: i, name: "Professor " + i, subject: "Disciplina " + (i % 4) });
  const stubRatings = [
    { id: 11, teacher_id: 1, user_id: "u2", clareza: 5, apoio: 5, justica: 3, comment: "Excelente", created_at: "2026-10-10T10:00:00Z" },
    { id: 12, teacher_id: 2, user_id: null, clareza: 4, apoio: 4, justica: 4, comment: "", created_at: "2026-10-11T10:00:00Z" }
  ];
  const stubForum = [
    { id: 1, parent_id: null, title: "Dúvida sobre horários", content: "Conteúdo do tópico", author_name: "Ana", user_id: "u2", teacher_id: 1, branch_id: null, created_at: "2026-10-12T10:00:00Z" }
  ];
  const stubBranches = [
    { id: 5, name: "Sala dos Professores", access_view: "all", access_publish: "user", access_reply: "user", created_at: "2026-10-12T09:00:00Z" }
  ];
  const stubProfiles = [
    { id: "u1", username: "gate", role: "owner",
      created_at: "2026-01-01T00:00:00Z" },
    { id: "u2", username: "ana", role: "user",
      muted_until: "2099-01-01T00:00:00Z", banned: false,
      created_at: new Date(Date.now() - 3 * 86400000).toISOString() }
  ];
  const stubAudit = [
    { id: 2, ts: "2026-10-13T10:05:00Z", actor: "gate", action: "user_set_role",
      target: "u2", detail: { username: "ana", role: "moderator" } },
    { id: 1, ts: "2026-10-12T10:00:00Z", actor: "ana", action: "post_edit",
      target: "1", detail: { chars: 42 } }
  ];
  const stubQueue = [
    { id: 1, kind: "rating", author: "ana",
      payload: { teacher_id: 1, clareza: 1, apoio: 3, justica: 4,
        comment: "que merda de aula", author: "ana" },
      created_at: "2026-10-14T09:00:00Z" },
    { id: 2, kind: "post", author: "ana",
      payload: { op: "create", title: "Tópico sujo",
        content: "conteudo com fds", author: "ana" },
      created_at: "2026-10-14T10:00:00Z" }
  ];
  const decided = [];
  const reportDecided = [];
  const stubReports = [
    { id: 1, target_type: "rating", target_id: 11, reason: "spam",
      created_at: "2026-10-15T09:00:00Z", reporter: "ana",
      rating: { teacher: "Helga Duarte", teacher_id: 1, author: "gate",
        author_id: "u1", clareza: 5, apoio: 5, justica: 3,
        comment: "Excelente" },
      post: null },
    { id: 2, target_type: "post", target_id: 1, reason: "ofensas",
      created_at: "2026-10-15T10:00:00Z", reporter: "ana",
      rating: null,
      post: { content: "mensagem ofensiva no tópico", title: "Dúvida",
        parent_id: null, author: "gate", author_id: "u1" } }
  ];
  const sessionData = {
    token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "owner", id: "u1", email: "gate@eclisboa.net",
    created_at: "2026-01-01T00:00:00Z"
  };
  const rpcCalls = null; // payload capture moved to in-page sb.rpc spy
  const onReq = req => {
    const u = req.url();
    const json = body => req.respond({ status: 200, headers: CORS, contentType: "application/json", body });
    if(u.includes("/rest/v1/teachers")) return json(JSON.stringify(stubTeachers));
    if(u.includes("/rest/v1/ratings")) return json(JSON.stringify(stubRatings));
    if(u.includes("/rest/v1/forum_posts")) return json(JSON.stringify(stubForum));
    if(u.includes("/rest/v1/profiles")) return json(JSON.stringify(stubProfiles));
    if(u.includes("/rest/v1/user_tags"))
      return json(JSON.stringify(u.includes("user_id=eq.u2")
        ? [{ tag_id: 1, tags: { label: "Aveniggers Clan" } }]
        : []));
    if(u.includes("/rest/v1/tags"))
      return json(JSON.stringify([{ id: 1, label: "Aveniggers Clan" }, { id: 2, label: "QA Tag" }, { id: 3, label: "Terceira" }]));
    if(u.includes("/rest/v1/rpc/")){
      const fn = u.split("/rpc/")[1].split("?")[0];
      if(fn === "session_info" || fn === "login") return json(JSON.stringify(sessionData));
      if(fn === "forum_feed") return json(JSON.stringify({ branches: stubBranches, posts: stubForum }));
      if(fn === "mod_log_list") return json(JSON.stringify({ rows: stubAudit }));
      if(fn === "mod_queue_list") return json(JSON.stringify({ rows: stubQueue }));
      if(fn === "mod_queue_decide"){
        let body = {};
        try{ body = JSON.parse(req.postData() || "{}"); }catch(e){}
        decided.push(body);
        return json(JSON.stringify({ id: 99, action: body.p_content
          ? "post_edit_publish" : "post_publish" }));
      }
      if(fn === "report_list") return json(JSON.stringify({ rows: stubReports }));
      if(fn === "report_decide"){
        let body = {};
        try{ body = JSON.parse(req.postData() || "{}"); }catch(e){}
        reportDecided.push(body);
        return json(JSON.stringify({ ok: true, action: body.p_action }));
      }
      return json(JSON.stringify({}));
    }
    return req.continue();
  };
  await browserPage.setRequestInterception(true);
  browserPage.on("request", onReq);

  const rpcCount = fn => browserPage.evaluate(
    f => (window.__rpcLog || []).filter(c => c.fn === f).length, fn
  );
  const rpcArg = (fn, i) => browserPage.evaluate(
    (f, idx) => {
      const hits = (window.__rpcLog || []).filter(c => c.fn === f);
      return hits.length > idx ? JSON.parse(JSON.stringify(hits[idx].args)) : null;
    }, fn, i || 0
  );

  try {
    const errs = await open(browserPage, "admin.html", 1440, 900);
    // spy on sb.rpc (admin script is global-scope; sb resolves via window at call time)
    await browserPage.evaluate(() => {
      window.__rpcLog = [];
      if(window.sb && window.sb.rpc){
        const orig = window.sb.rpc.bind(window.sb);
        window.sb.rpc = function(fn, args){
          window.__rpcLog.push({ fn: fn, args: args });
          return orig(fn, args);
        };
      }
    });
    const panel = await browserPage.evaluate(() => ({
      admin: !document.getElementById("adminScreen").classList.contains("hidden"),
      loginHidden: document.getElementById("loginScreen").classList.contains("hidden"),
      noPermsHidden: document.getElementById("noPerms").classList.contains("hide"),
      tabs: document.querySelectorAll(".tab").length,
      tabsVisible: getComputedStyle(document.querySelector(".tabs")).display !== "none",
      stats: [
        document.getElementById("statTeachers").textContent,
        document.getElementById("statRatings").textContent,
        document.getElementById("statComments").textContent,
        document.getElementById("statForum").textContent
      ]
    }));
    log("admin panel enters (owner)",
      panel.admin && panel.loginHidden && panel.noPermsHidden && panel.tabs === 10 && panel.tabsVisible,
      JSON.stringify(panel));
    log("admin stats", panel.stats.join(",") === "30,2,1,1", panel.stats.join(","));

    // user stats: separate dialog with new-users range + role breakdown
    await browserPage.click("#userStatsBtn");
    await new Promise(r => setTimeout(r, 250));
    const us = await browserPage.evaluate(() => {
      const d = document.getElementById("userStatsDlg");
      return {
        open: !!d && d.open,
        title: (document.getElementById("userStatsTitle") || {}).textContent || "",
        total: (document.getElementById("usTotal") || {}).textContent || "",
        news: (document.getElementById("usNew") || {}).textContent || "",
        range: (document.getElementById("usRange") || {}).value || "",
        roles: Array.from(document.querySelectorAll("#usRoles .us-row")).map(r => r.textContent)
      };
    });
    log("admin user stats dialog opens",
      us.open && /Estatísticas de utilizadores/.test(us.title) &&
        us.total === "2" && us.range === "7" && us.news === "1" &&
        us.roles.some(r => /CEO/.test(r)) && us.roles.some(r => /USER/.test(r)),
      JSON.stringify(us));

    // u2 registered 3 days ago → 7d window yes, 24h window no
    await browserPage.evaluate(() => {
      const sel = document.getElementById("usRange");
      sel.value = "1";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const us24 = await browserPage.evaluate(() => ({
      news: (document.getElementById("usNew") || {}).textContent
    }));
    log("admin user stats 24h filter", us24.news === "0", JSON.stringify(us24));

    await browserPage.click("#usClose");
    await new Promise(r => setTimeout(r, 150));
    const usClosed = await browserPage.evaluate(() =>
      !document.getElementById("userStatsDlg").open);
    log("admin user stats dialog closes", usClosed, String(usClosed));

    // open teachers tab before table checks
    await browserPage.click('[onclick*="openTab(\'teachers\'"]');
    await new Promise(r => setTimeout(r, 300));

    // teachers table + sticky header
    const t = await browserPage.evaluate(() => {
      const w = document.querySelector("#teacherList .twrap");
      const ths = document.querySelectorAll("#teacherList thead th");
      const rows = document.querySelectorAll("#teacherList tbody tr");
      let sticky = null;
      if(w){
        w.scrollTop = 200;
        const wr = w.getBoundingClientRect();
        const tr = w.querySelector("thead th").getBoundingClientRect();
        sticky = { diff: Math.round(tr.top - wr.top), scrolled: w.scrollTop, scrollable: w.scrollHeight > w.clientHeight };
        w.scrollTop = 0;
      }
      return { wrap: !!w, ths: ths.length, rows: rows.length, sticky };
    });
    log("admin teachers table", t.wrap && t.ths === 4 && t.rows === 30, JSON.stringify(t));
    log("admin sticky header", t.sticky && t.sticky.scrollable && t.sticky.scrolled === 200 && Math.abs(t.sticky.diff) <= 1, JSON.stringify(t.sticky));

    // search filter
    await browserPage.type("#teacherSearch", "professor");
    await new Promise(r => setTimeout(r, 250));
    const filtered = await browserPage.evaluate(() => document.querySelectorAll("#teacherList tbody tr").length);
    await browserPage.evaluate(() => {
      const el = document.getElementById("teacherSearch");
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await new Promise(r => setTimeout(r, 250));
    log("admin teachers search", filtered === 29, String(filtered));

    // inline teacher edit (was prompt)
    await browserPage.click('[onclick^="editTeacher(1)"]');
    await new Promise(r => setTimeout(r, 250));
    const ed = await browserPage.evaluate(() => ({
      name: (document.getElementById("tname-1") || {}).value || "",
      sub: (document.getElementById("tsub-1") || {}).value || ""
    }));
    log("admin teacher edit inline", ed.name === "Helga Duarte" && ed.sub === "Matemática", JSON.stringify(ed));
    await browserPage.evaluate(() => { document.getElementById("tname-1").value = "Helga Duarte Jr"; });
    await browserPage.click('[onclick^="saveTeacher(1)"]');
    await new Promise(r => setTimeout(r, 400));
    const tuBody = await rpcArg("teacher_update");
    const afterSave = await browserPage.evaluate(() => ({
      closed: !document.getElementById("tname-1"),
      toast: ((document.querySelector("#eclToasts .toast") || {}).textContent || "")
    }));
    log("admin teacher save payload",
      tuBody && tuBody.p_id === 1 && tuBody.p_name === "Helga Duarte Jr" && tuBody.p_subject === "Matemática" && tuBody.p_token === "gate-fake",
      JSON.stringify(tuBody));
    log("admin teacher edit closes + toast", afterSave.closed && /atualizado/.test(afterSave.toast), JSON.stringify(afterSave));

    // ratings tab: table + inline score inputs (was prompt)
    await browserPage.click('[onclick*="openTab(\'ratings\'"]');
    await new Promise(r => setTimeout(r, 300));
    const rt = await browserPage.evaluate(() => ({
      wide: !!document.querySelector("#ratingList .tbl.wide"),
      rows: document.querySelectorAll("#ratingList tbody tr").length,
      c: (document.querySelector('[data-rid="11"][data-sc="c"]') || {}).value,
      a: (document.querySelector('[data-rid="11"][data-sc="a"]') || {}).value,
      j: (document.querySelector('[data-rid="11"][data-sc="j"]') || {}).value,
      ta: (document.getElementById("comment-11") || {}).value
    }));
    log("admin ratings table + inputs", rt.wide && rt.rows === 2 && rt.c === "5" && rt.a === "5" && rt.j === "3" && rt.ta === "Excelente", JSON.stringify(rt));

    // invalid score → err toast, no rpc
    await browserPage.evaluate(() => {
      document.querySelector('[data-rid="11"][data-sc="c"]').value = "9";
    });
    await browserPage.click('[onclick^="saveRating(11)"]');
    await new Promise(r => setTimeout(r, 300));
    const bad = await browserPage.evaluate(() => ({
      err: !!document.querySelector("#eclToasts .toast.err"),
      still: !!document.querySelector('[data-rid="11"][data-sc="c"]')
    }));
    log("admin score validation", bad.err && bad.still && (await rpcCount("rating_update")) === 0, JSON.stringify({ bad, calls: await rpcCount("rating_update") }));

    // valid save → identical payload
    await browserPage.evaluate(() => {
      document.querySelector('[data-rid="11"][data-sc="c"]').value = "4";
    });
    await browserPage.click('[onclick^="saveRating(11)"]');
    await new Promise(r => setTimeout(r, 400));
    const ruBody = await rpcArg("rating_update");
    log("admin rating save payload",
      ruBody && ruBody.p_id === 11 && ruBody.p_clareza === 4 && ruBody.p_apoio === 5 && ruBody.p_justica === 3 && ruBody.p_comment === "Excelente" && ruBody.p_token === "gate-fake",
      JSON.stringify(ruBody));

    // delete dialog (was confirm): cancel does nothing, confirm fires rpc
    await browserPage.click('[onclick^="deleteRating(11)"]');
    await new Promise(r => setTimeout(r, 200));
    const dlg1 = await browserPage.evaluate(() => {
      const d = document.querySelector("dialog.ecl-dialog");
      return { open: !!d && d.open, ok: !!document.querySelector("dialog.ecl-dialog .ecl-ok") };
    });
    log("admin delete dialog", dlg1.open && dlg1.ok, JSON.stringify(dlg1));
    await browserPage.click("dialog.ecl-dialog .ecl-no");
    await new Promise(r => setTimeout(r, 250));
    const cancelled = await browserPage.evaluate(() => !document.querySelector("dialog.ecl-dialog"));
    log("admin dialog cancel", cancelled && (await rpcCount("rating_delete")) === 0, JSON.stringify({ cancelled, calls: await rpcCount("rating_delete") }));

    await browserPage.click('[onclick^="deleteRating(11)"]');
    await new Promise(r => setTimeout(r, 200));
    await browserPage.click("dialog.ecl-dialog .ecl-ok");
    await new Promise(r => setTimeout(r, 400));
    const rdBody = await rpcArg("rating_delete");
    log("admin delete confirm", rdBody && rdBody.p_id === 11, JSON.stringify(rdBody));

    // forum tab: table + confirm flow
    await browserPage.click('[onclick*="openTab(\'forumTab\'"]');
    await new Promise(r => setTimeout(r, 300));
    const ft = await browserPage.evaluate(() => ({
      rows: document.querySelectorAll("#forumList tbody tr").length,
      open: !!document.querySelector('#forumList [onclick*="forum.html#topico-1"]')
    }));
    log("admin forum table", ft.rows === 1 && ft.open, JSON.stringify(ft));
    await browserPage.click('#forumList [onclick^="deleteForumPost(1)"]');
    await new Promise(r => setTimeout(r, 200));
    await browserPage.click("dialog.ecl-dialog .ecl-ok");
    await new Promise(r => setTimeout(r, 400));
    const fdBody = await rpcArg("forum_delete");
    log("admin forum delete", fdBody && fdBody.p_id === 1, JSON.stringify(fdBody));

    // communities tab: access level selects + save payload
    await browserPage.click('[onclick*="openTab(\'branchesTab\'"]');
    await new Promise(r => setTimeout(r, 300));
    const br = await browserPage.evaluate(() => ({
      rows: document.querySelectorAll("#branchesList tbody tr").length,
      view: !!document.getElementById("bv5"),
      publish: !!document.getElementById("bp5"),
      reply: !!document.getElementById("brp5"),
      viewVal: (document.getElementById("bv5")||{}).value || "",
      publishVal: (document.getElementById("bp5")||{}).value || "",
      replyVal: (document.getElementById("brp5")||{}).value || ""
    }));
    log("admin communities table",
      br.rows === 1 && br.view && br.publish && br.reply &&
      br.viewVal === "all" && br.publishVal === "user" && br.replyVal === "user",
      JSON.stringify(br));
    await browserPage.evaluate(() => {
      document.getElementById("bv5").value = "user";
      document.getElementById("bp5").value = "moderator";
      document.getElementById("brp5").value = "media";
    });
    await browserPage.click('[onclick^="saveBranch(5)"]');
    await new Promise(r => setTimeout(r, 400));
    const baBody = await rpcArg("branch_access_update");
    log("admin communities save payload",
      baBody && baBody.p_id === 5 && baBody.p_view === "user" &&
      baBody.p_publish === "moderator" && baBody.p_reply === "media" &&
      baBody.p_token === "gate-fake",
      JSON.stringify(baBody));

    // create-community form (moved here from the forum)
    const cf = await browserPage.evaluate(() => ({
      name: !!document.getElementById("scName"),
      view: !!document.getElementById("scView"),
      publish: !!document.getElementById("scPublish"),
      reply: !!document.getElementById("scReply"),
      btn: !!document.getElementById("scSend"),
      viewOpts: (document.getElementById("scView") || { options: [] }).options.length
    }));
    log("admin create community form",
      cf.name && cf.view && cf.publish && cf.reply && cf.btn &&
      cf.viewOpts === 5,
      JSON.stringify(cf));
    await browserPage.type("#scName", "Comunidade Gate");
    await browserPage.click("#scSend");
    await new Promise(r => setTimeout(r, 600));
    const bcBody = await rpcArg("branch_create");
    const bcToast = await browserPage.evaluate(() =>
      /Comunidade criada/.test(document.body.textContent || ""));
    log("admin create community payload",
      bcBody && bcBody.p_name === "Comunidade Gate" && bcBody.p_view === "all" &&
      bcBody.p_publish === "user" && bcBody.p_reply === "user" &&
      bcBody.p_token === "gate-fake" && bcToast,
      JSON.stringify({ bcBody, bcToast }));
    await browserPage.screenshot({ path: path.join(OUT, "admin-communities-" + THEME + ".png"), fullPage: false });

    // users tab: select + guarded role change
    await browserPage.click('[onclick*="openTab(\'usersTab\'"]');
    await new Promise(r => setTimeout(r, 300));
    const ut = await browserPage.evaluate(() => ({
      rows: document.querySelectorAll("#usersList tbody tr").length,
      myLocked: !document.querySelector('#usersList [data-role-save="u1"]'),
      sel: !!document.querySelector('[data-role-sel="u2"]'),
      modBan: !!document.querySelector('#usersList [data-ban="u2"]'),
      modUnmute: !!document.querySelector('#usersList [data-unmute="u2"]'),
      modMute: !!document.querySelector('#usersList [data-mute="u2"]'),
      modSelf: !!document.querySelector('#usersList [data-ban="u1"]'),
      modChip: /Silenciado/.test(
        document.getElementById("usersList").textContent)
    }));
    log("admin users table",
      ut.rows === 2 && ut.myLocked && ut.sel &&
      ut.modBan && ut.modUnmute && !ut.modMute && !ut.modSelf && ut.modChip,
      JSON.stringify(ut));

    // moderation: unmute + ban payloads
    await browserPage.click('[data-unmute="u2"]');
    await new Promise(r => setTimeout(r, 200));
    await browserPage.click("dialog.ecl-dialog .ecl-ok");
    await new Promise(r => setTimeout(r, 400));
    const umBody = await rpcArg("user_unmute");
    log("admin users unmute payload",
      umBody && umBody.p_id === "u2" && umBody.p_token === "gate-fake",
      JSON.stringify(umBody));

    await browserPage.click('[data-ban="u2"]');
    await new Promise(r => setTimeout(r, 200));
    await browserPage.click("dialog.ecl-dialog .ecl-ok");
    await new Promise(r => setTimeout(r, 400));
    const banBody = await rpcArg("user_ban");
    log("admin users ban payload",
      banBody && banBody.p_id === "u2" && banBody.p_ban === true &&
      banBody.p_token === "gate-fake",
      JSON.stringify(banBody));
    await browserPage.evaluate(() => {
      document.querySelector('[data-role-sel="u2"]').value = "moderator";
    });
    await browserPage.click('[data-role-save="u2"]');
    await new Promise(r => setTimeout(r, 200));
    await browserPage.click("dialog.ecl-dialog .ecl-ok");
    await new Promise(r => setTimeout(r, 400));
    const urBody = await rpcArg("user_set_role");
    log("admin role change payload", urBody && urBody.p_id === "u2" && urBody.p_role === "moderator", JSON.stringify(urBody));

    // tags: owner-only picker dialog (max 2) + save payload
    await browserPage.click('[data-tags="u2"]');
    await new Promise(r => setTimeout(r, 400));
    const td = await browserPage.evaluate(() => {
      const dlg = document.getElementById("tagDlg");
      const boxes = Array.from(document.querySelectorAll("#tagDlgChips [data-tag]"));
      return {
        open: !!dlg && dlg.open,
        title: (document.getElementById("tagDlgTitle") || {}).textContent || "",
        boxes: boxes.length,
        checked: boxes.filter(b => b.checked).length
      };
    });
    log("admin tag dialog opens",
      td.open && /ana/.test(td.title) && td.boxes === 3 && td.checked === 1,
      JSON.stringify(td));

    await browserPage.evaluate(() => {
      const b = document.querySelector('#tagDlgChips [data-tag="2"]');
      if(b && !b.checked) b.click();
    });
    await new Promise(r => setTimeout(r, 100));
    const td2 = await browserPage.evaluate(() => ({
      checked: document.querySelectorAll("#tagDlgChips [data-tag]:checked").length
    }));
    log("admin tag select second", td2.checked === 2, JSON.stringify(td2));

    await browserPage.evaluate(() => {
      const b = document.querySelector('#tagDlgChips [data-tag="3"]');
      if(b && !b.checked) b.click();
    });
    await new Promise(r => setTimeout(r, 100));
    const td3 = await browserPage.evaluate(() => ({
      checked: document.querySelectorAll("#tagDlgChips [data-tag]:checked").length,
      msg: (document.getElementById("tagDlgMsg") || {}).textContent || ""
    }));
    log("admin tag third rejected",
      td3.checked === 2 && /m\u00e1ximo 2/.test(td3.msg),
      JSON.stringify(td3));

    await browserPage.evaluate(() => {
      const b = document.querySelector('#tagDlgChips [data-tag="2"]');
      if(b && b.checked) b.click();
    });
    await new Promise(r => setTimeout(r, 100));
    await browserPage.click("#tagDlgSave");
    await new Promise(r => setTimeout(r, 300));
    const tagBody = await rpcArg("admin_tags_set");
    log("admin tag save payload",
      tagBody && tagBody.p_user_id === "u2" && tagBody.p_token === "gate-fake" &&
        Array.isArray(tagBody.p_tag_ids) && tagBody.p_tag_ids.length === 1 &&
        Number(tagBody.p_tag_ids[0]) === 1,
      JSON.stringify(tagBody));
    await browserPage.evaluate(() => {
      const dlg = document.getElementById("tagDlg");
      if(dlg && dlg.open) dlg.close();
    });

    // audit tab: rows from mod_log_list + CSV builder
    await browserPage.click('[onclick*="openTab(\'auditTab\'"]');
    await new Promise(r => setTimeout(r, 400));
    const au = await browserPage.evaluate(() => {
      const rows = document.querySelectorAll("#auditList tbody tr");
      const txt = document.getElementById("auditList").textContent || "";
      const csv = typeof buildAuditCsv === "function" ? buildAuditCsv() : "";
      const lines = csv.split("\r\n");
      return {
        rows: rows.length,
        who: /gate/.test(txt),
        action: /Cargo alterado/.test(txt),
        detail: /moderator/.test(txt),
        csvHeader: lines[0] || "",
        csvLines: lines.length,
        csvHasEdit: csv.indexOf("post_edit") >= 0,
        csvBtn: !!document.getElementById("auditCsvBtn")
      };
    });
    log("admin audit tab",
      au.rows === 2 && au.who && au.action && au.detail && au.csvBtn,
      JSON.stringify(au));
    log("admin audit csv",
      au.csvHeader === "id;data;ator;acao;alvo;detalhe" &&
        au.csvLines === 3 && au.csvHasEdit,
      JSON.stringify(au));

    // Moderação tab: queue rows + approve + edit-publish payloads
    await browserPage.click('[onclick*="openTab(\'modQueueTab\'"]');
    await new Promise(r => setTimeout(r, 350));
    const mq = await browserPage.evaluate(() => ({
      active: document.getElementById("modQueueTab").classList.contains("active"),
      rows: document.querySelectorAll("#modQueueList tbody tr").length,
      firstAuthor: ((document.querySelector("#modQueueList tbody tr td") || {}).textContent || "").trim(),
      pub: document.querySelectorAll("[data-qpub]").length,
      ed: document.querySelectorAll("[data-qedit]").length,
      editBox: !!document.querySelector("[data-qeditbox]")
    }));
    log("admin modqueue tab + rows",
      mq.active && mq.rows === 2 && mq.firstAuthor === "ana" &&
        mq.pub === 2 && mq.ed === 2 && mq.editBox,
      JSON.stringify(mq));

    // Aprovar (as-is) → publish payload without p_content
    await browserPage.click('[data-qpub="1"]');
    await new Promise(r => setTimeout(r, 400));
    const dPub = decided[decided.length - 1];
    log("admin modqueue approve payload",
      dPub && dPub.p_id === 1 && dPub.p_action === "publish" &&
        dPub.p_content === undefined && dPub.p_token === "gate-fake",
      JSON.stringify(dPub));

    // Editar e publicar → textarea prefilled, save sends p_content
    await browserPage.click('[data-qedit="2"]');
    await new Promise(r => setTimeout(r, 250));
    const edBox = await browserPage.evaluate(() => {
      const box = document.querySelector("[data-qeditbox]");
      return {
        shown: box && !box.classList.contains("hide"),
        val: box ? box.querySelector("textarea").value : "",
        forId: box ? box.getAttribute("data-for") : null
      };
    });
    log("admin modqueue edit opens prefilled",
      edBox.shown && edBox.val === "conteudo com fds" && edBox.forId === "2",
      JSON.stringify(edBox));

    await browserPage.evaluate(() => {
      const box = document.querySelector("[data-qeditbox]");
      box.querySelector("textarea").value = "conteudo corrigido pelo gate";
    });
    await browserPage.click("[data-qsave]");
    await new Promise(r => setTimeout(r, 400));
    const dEdit = decided[decided.length - 1];
    log("admin modqueue edit-publish payload",
      dEdit && dEdit.p_id === 2 && dEdit.p_action === "publish" &&
        dEdit.p_content === "conteudo corrigido pelo gate",
      JSON.stringify(dEdit));

    // audit labels cover the queue + report actions
    const mqSrc = fs.readFileSync(path.join(BASE, "admin.html"), "utf8");
    log("admin audit labels for queue actions",
      /rating_publish/.test(mqSrc) && /rating_edit_publish/.test(mqSrc) &&
        /post_publish/.test(mqSrc) && /post_edit_publish/.test(mqSrc) &&
        /report_close/.test(mqSrc),
      "");

    // Denúncias tab: rows + Fechar + Apagar (com confirmação)
    await browserPage.click('[onclick*="openTab(\'reportsTab\'"]');
    await new Promise(r => setTimeout(r, 350));
    const rp = await browserPage.evaluate(() => ({
      active: document.getElementById("reportsTab").classList.contains("active"),
      rows: document.querySelectorAll("#reportsList tbody tr").length,
      reporter: ((document.querySelector("#reportsList tbody tr td") || {}).textContent || "").trim(),
      body: (document.getElementById("reportsList") || {}).textContent || "",
      close: document.querySelectorAll("[data-rclose]").length,
      del: document.querySelectorAll("[data-rdel]").length
    }));
    log("admin reports tab + rows",
      rp.active && rp.rows === 2 && rp.reporter === "ana" &&
        /Spam/.test(rp.body) && /Ofensas ou assédio/.test(rp.body) &&
        /Helga Duarte/.test(rp.body) && /mensagem ofensiva/.test(rp.body) &&
        rp.close === 2 && rp.del === 2,
      JSON.stringify(rp));

    // Fechar → payload p_action=close
    await browserPage.click('[data-rclose="1"]');
    await new Promise(r => setTimeout(r, 400));
    const rClose = reportDecided[reportDecided.length - 1];
    log("admin report close payload",
      rClose && rClose.p_id === 1 && rClose.p_action === "close" &&
        rClose.p_token === "gate-fake",
      JSON.stringify(rClose));

    // Apagar → askConfirm → confirmar → payload p_action=delete
    await browserPage.click('[data-rdel="2"]');
    await new Promise(r => setTimeout(r, 250));
    const dlgOpen = await browserPage.evaluate(() =>
      !!document.querySelector("dialog.ecl-dialog .ecl-ok"));
    log("admin report delete asks confirm", dlgOpen, String(dlgOpen));
    await browserPage.click("dialog.ecl-dialog .ecl-ok");
    await new Promise(r => setTimeout(r, 400));
    const rDel = reportDecided[reportDecided.length - 1];
    log("admin report delete payload",
      rDel && rDel.p_id === 2 && rDel.p_action === "delete",
      JSON.stringify(rDel));

    // add teacher form
    await browserPage.click('[onclick*="openTab(\'addTeacher\'"]');
    await new Promise(r => setTimeout(r, 250));
    await browserPage.type("#newTeacherName", "Teste Gate");
    await browserPage.type("#newTeacherSubject", "Disciplina Teste");
    await browserPage.click('[onclick="addTeacher()"]');
    await new Promise(r => setTimeout(r, 400));
    const atBody = await rpcArg("teacher_add");
    const addMsg = await browserPage.evaluate(() => (document.getElementById("addMessage") || {}).textContent || "");
    log("admin add teacher payload", atBody && atBody.p_name === "Teste Gate" && atBody.p_subject === "Disciplina Teste", JSON.stringify(atBody));
    log("admin add teacher feedback", /adicionado/.test(addMsg), addMsg);

    // mobile: no document overflow with panel open
    await browserPage.setViewport({ width: 390, height: 844 });
    await new Promise(r => setTimeout(r, 300));
    const mov = await browserPage.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth
    }));
    log("admin mobile no overflow", mov.sw <= mov.iw, JSON.stringify(mov));
    await browserPage.setViewport({ width: 1440, height: 900 });
    await new Promise(r => setTimeout(r, 200));
    await browserPage.click('[onclick*="openTab(\'teachers\'"]');
    await new Promise(r => setTimeout(r, 300));
    await browserPage.screenshot({ path: path.join(OUT, "admin-panel-1440-" + THEME + ".png"), fullPage: false });

    // source: no native dialogs, has sticky table styles
    const src = fs.readFileSync(path.join(BASE, "admin.html"), "utf8");
    const noNatives = !/(?<![A-Za-z])(alert|confirm|prompt)\s*\(/.test(src);
    log("admin source no native dialogs", noNatives, "");
    log("admin source has sticky tables", src.includes(".twrap") && src.includes("position:sticky") && src.includes("thead"), "");

    log("admin no page errors", errs.length === 0, errs.join("; "));
  } finally {
    browserPage.off("request", onReq);
    await browserPage.setRequestInterception(false);
    await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
  }
}

// 8. CSS sanity: .hide exists, nav pill radius is 6px not 999, no blur on .top
{
  await open(browserPage, "index.html", 1440, 900);
  const css = await browserPage.evaluate(() => {
    const hide = getComputedStyle(document.querySelector(".hide") || document.createElement("div"));
    // find a nav link
    const a = document.querySelector(".top nav a");
    const top = document.querySelector(".top");
    const card = document.querySelector(".card") || document.querySelector(".tcard");
    return {
      hideDisplay: hide.display,
      navRadius: a ? getComputedStyle(a).borderRadius : null,
      topFilter: top ? getComputedStyle(top).backdropFilter : null,
      topBg: top ? getComputedStyle(top).backgroundColor : null,
      cardRadius: card ? getComputedStyle(card).borderRadius : null,
      cardShadow: card ? getComputedStyle(card).boxShadow : null,
      bodyFontVariant: getComputedStyle(document.body).fontVariantNumeric
    };
  });
  log("css hide", css.hideDisplay === "none", css.hideDisplay);
  log("css nav radius 6px", css.navRadius === "6px", css.navRadius);
  log("css no top blur", !css.topFilter || css.topFilter === "none", css.topFilter);
  log("css card radius 10px", css.cardRadius === "10px", css.cardRadius);
  log("css tabular nums", css.bodyFontVariant === "tabular-nums", css.bodyFontVariant);

  const ta = await browserPage.evaluate(() => {
    const t = document.createElement("textarea");
    document.body.appendChild(t);
    const s = getComputedStyle(t);
    const out = { resize: s.resize, maxWidth: s.maxWidth, width: s.width };
    t.remove();
    return out;
  });
  log("css textarea resize vertical", ta.resize === "vertical", JSON.stringify(ta));
  log("css textarea max-width 100%", ta.maxWidth === "100%", ta.maxWidth);
}

// 8b. P3: a11y + theme toggle + contrast + motion + meta/favicon
{
  for(const f of pages){
    const src = fs.readFileSync(path.join(BASE, f), "utf8");
    const hasDesc = /<meta name="description" content="[^"]{20,}"/.test(src);
    const hasTC = (src.match(/name="theme-color"/g) || []).length === 2;
    const hasIcon = /rel="icon" href="favicon\.svg"/.test(src);
    const hasSkip = /class="skip" href="#main"/.test(src);
    const hasMain = /id="main"/.test(src);
    log("p3 source " + f, hasDesc && hasTC && hasIcon && hasSkip && hasMain,
      JSON.stringify({ hasDesc, hasTC, hasIcon, hasSkip, hasMain }));
  }
  log("p3 favicon file exists", fs.existsSync(path.join(BASE, "favicon.svg")), "");

  const cssSrc = fs.readFileSync(path.join(BASE, "style.css"), "utf8");
  log("p3 css on-ac tokens",
    /--on-ac:#fff/.test(cssSrc) && (cssSrc.match(/--on-ac:#111/g) || []).length >= 2, "");
  log("p3 css reduced motion", /prefers-reduced-motion:reduce/.test(cssSrc), "");
  log("m6 css skeletons",
    /\.sk\{/.test(cssSrc) && /sk-pulse/.test(cssSrc) &&
      /prefers-reduced-motion:reduce\)\{\s*\.sk\{/.test(cssSrc), "");

  // M7: CSP meta on every page + 404 page
  for(const f of pages){
    const s = fs.readFileSync(path.join(BASE, f), "utf8");
    log("m7 csp meta " + f, /<meta http-equiv="Content-Security-Policy" content="[^"]*script-src[^"]*"/.test(s), "");
  }
  const nf = path.join(here, "..", "404.html");
  const nfSrc = fs.existsSync(nf) ? fs.readFileSync(nf, "utf8") : "";
  log("m7 csp meta 404.html",
    /<meta http-equiv="Content-Security-Policy" content="[^"]*script-src[^"]*"/.test(nfSrc), "");
  log("m7 404 page",
    /404/.test(nfSrc) && /Página não encontrada/.test(nfSrc) &&
      /index\.html/.test(nfSrc), "");

  // M8: tags source wiring
  const setupSrc = fs.readFileSync(path.join(here, "..", "setup.sql"), "utf8");
  log("m8 sql tags catalog (owner-only)",
    /create table if not exists public\.tags/.test(setupSrc) &&
      /Aveniggers Clan/.test(setupSrc) &&
      /create or replace function public\.admin_tags_set/.test(setupSrc) &&
      /require_min_role\(p_token, 'owner'\)/.test(setupSrc) &&
      !/set_my_tags/.test(setupSrc), "");
  log("m8 css .tag chip", /\.tag\{/.test(cssSrc), "");
  const contaSrc = fs.readFileSync(path.join(BASE, "conta.html"), "utf8");
  log("m8 conta read-only tags (no picker)",
    /Sem etiquetas\.|O teu selo/.test(contaSrc) &&
      !/set_my_tags/.test(contaSrc) &&
      !/tagSave/.test(contaSrc) &&
      /tagChips/.test(contaSrc), "");
  const teachSrc = fs.readFileSync(path.join(BASE, "teacher.html"), "utf8");
  log("m8 teacher/perfil tagHtml wiring",
    /tagHtml\(tagMap/.test(teachSrc) &&
      /tagHtml\(tagMap\[p\.user_id\]\)/.test(
        fs.readFileSync(path.join(BASE, "forum.html"), "utf8")) &&
      /tagHtml\(myTags\)/.test(fs.readFileSync(path.join(BASE, "perfil.html"), "utf8")), "");
  const admTagSrc = fs.readFileSync(path.join(BASE, "admin.html"), "utf8");
  log("m8 admin owner tag picker wiring",
    /admin_tags_set/.test(admTagSrc) && /data-tags=/.test(admTagSrc) &&
      /tagDlg/.test(admTagSrc) && /No m\u00e1ximo 2 etiquetas/.test(admTagSrc), "");

  const admSrc = fs.readFileSync(path.join(BASE, "admin.html"), "utf8");
  log("p3 admin tab active dark fix",
    /\[data-theme="dark"\]\s*\.tab\.active/.test(admSrc) &&
    /:root:not\(\[data-theme="light"\]\)\s*\.tab\.active/.test(admSrc), "");

  const tSrc = fs.readFileSync(path.join(BASE, "teacher.html"), "utf8");
  log("p3 teacher radiogroup source",
    /radiogroup/.test(tSrc) && /aria-checked/.test(tSrc) && /selectStar/.test(tSrc), "");

  const fSrc = fs.readFileSync(path.join(BASE, "forum.html"), "utf8");
  log("p3 forum rail label source", fSrc.includes('aria-label="Comunidades"'), "");

  const idxSrc = fs.readFileSync(path.join(BASE, "index.html"), "utf8");
  log("p3 index live region source",
    idxSrc.includes('id="rcount"') && idxSrc.includes('aria-live="polite"'), "");

  const aSrc = fs.readFileSync(path.join(BASE, "auth.html"), "utf8");
  log("p3 auth live/alert source",
    aSrc.includes('id="auRules" class="chk" aria-live="polite"') &&
    aSrc.includes('id="auMsg" class="message" role="alert"'), "");

  // per-page DOM: toggle injected in the right slot, skip link first, main target
  for(const f of pages){
    let errs;
    if(f === "conta.html"){
      await open(browserPage, "index.html", 1440, 900);
      await browserPage.evaluate(() => localStorage.setItem("ecl-session", JSON.stringify({
        token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
    username: "gate", role: "user", email: "gate@eclisboa.net", created_at: "2026-01-05T00:00:00Z"
    })));
      const CORS = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "*",
        "Access-Control-Expose-Headers": "*"
      };
      const onR = req => {
        const u = req.url();
        if(u.includes("/rest/v1/") || u.includes("/rpc/")){
          req.respond({ status: 200, headers: CORS, contentType: "application/json", body: "[]" });
        } else {
          req.continue();
        }
      };
      await browserPage.setRequestInterception(true);
      browserPage.on("request", onR);
      try {
        errs = await open(browserPage, "conta.html", 1440, 900);
      } finally {
        browserPage.off("request", onR);
        await browserPage.setRequestInterception(false);
      }
      await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));
    } else {
      errs = await open(browserPage, f, 1440, 900);
    }
    const r = await browserPage.evaluate(() => {
      const first = document.body.firstElementChild;
      return {
        skip: !!(first && first.tagName === "A" && first.classList.contains("skip") &&
                 first.getAttribute("href") === "#main"),
        main: !!document.getElementById("main"),
        navTgl: !!document.querySelector(".top #themeTgl")
      };
    });
    log("p3 dom " + f, r.skip && r.main && !r.navTgl, JSON.stringify(r));
    consoleErrors.push(...errs.map(e => f + ": " + e));
  }

  // index deep: skip focus, contrast, press, theme toggle
  const errsI = await open(browserPage, "index.html", 1440, 900);

  const skip = await browserPage.evaluate(async () => {
    const s = document.querySelector("a.skip");
    s.focus();
    await new Promise(r => setTimeout(r, 80));
    const out = { active: document.activeElement === s, left: getComputedStyle(s).left };
    s.blur();
    return out;
  });
  log("p3 skip link focuses", skip.active && parseFloat(skip.left) >= 0, JSON.stringify(skip));

  const CONTRAST_FN = () => {
    const parse = c => {
      if(!c) return null;
      if(c[0] === "#"){
        const h = c.length === 4
          ? c.slice(1).split("").map(x => x + x).join("")
          : c.slice(1);
        return [0, 2, 4].map(i => parseInt(h.substr(i, 2), 16));
      }
      const m = c.match(/[\d.]+/g);
      return m ? m.slice(0, 3).map(Number) : null;
    };
    const lum = rgb => {
      const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    };
    const ratio = (c1, c2) => {
      const a = lum(parse(c1)), b = lum(parse(c2));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    const cs = getComputedStyle(document.documentElement);
    const v = n => cs.getPropertyValue(n).trim();
    const out = {
      mutCard: ratio(v("--mut"), v("--card")),
      txBg: ratio(v("--tx"), v("--bg")),
      onAcAc: ratio(v("--on-ac"), v("--ac"))
    };
    const a = document.querySelector(".top a.on");
    if(a){
      const s = getComputedStyle(a);
      out.navOn = ratio(s.color, s.backgroundColor);
    }
    return out;
  };

  const c1 = await browserPage.evaluate(CONTRAST_FN);
  log("p3 contrast mut/card pre", c1.mutCard >= 4.5, c1.mutCard.toFixed(2));
  log("p3 contrast tx/bg pre", c1.txBg >= 7, c1.txBg.toFixed(2));
  log("p3 contrast on-ac/ac pre", c1.onAcAc >= 4.5, c1.onAcAc.toFixed(2));
  log("p3 contrast nav active pre", (c1.navOn || 0) >= 4.5, (c1.navOn || 0).toFixed(2));

  // inject test switches (theme now switches via [data-themeswitch], e.g. profile)
  await browserPage.evaluate(() => {
    if(!document.getElementById("tswProbe")){
      document.body.insertAdjacentHTML("beforeend",
        '<div id="tswProbe" style="position:fixed;top:0;left:0;z-index:99">' +
        '<button type="button" data-themeswitch="light">Claro</button>' +
        '<button type="button" data-themeswitch="dark">Escuro</button></div>');
    }
  });

  const pressIdle = await browserPage.evaluate(() => {
    const b = document.querySelector("#tswProbe button");
    return b ? getComputedStyle(b).filter : "missing";
  });
  const nbox = await (await browserPage.$("#tswProbe button")).boundingBox();
  await browserPage.mouse.move(nbox.x + nbox.width / 2, nbox.y + nbox.height / 2);
  await browserPage.mouse.down();
  await new Promise(r => setTimeout(r, 30));
  const pressDown = await browserPage.evaluate(() => {
    const b = document.querySelector("#tswProbe button");
    return b ? getComputedStyle(b).filter : "missing";
  });
  // release away from the button so no click fires before the toggle test
  await browserPage.mouse.move(1, 1);
  await browserPage.mouse.up();
  log("p3 press feedback", pressIdle === "none" && /0\.92/.test(pressDown), pressIdle + " -> " + pressDown);

  const tgl = await browserPage.evaluate(async () => {
    const doc = document.documentElement;
    const before = {
      attr: doc.getAttribute("data-theme"),
      bg: getComputedStyle(document.body).backgroundColor,
      sysDark: matchMedia("(prefers-color-scheme: dark)").matches
    };
    const effBefore = before.attr || (before.sysDark ? "dark" : "light");
    const expected = effBefore === "dark" ? "light" : "dark";
    const btn = document.querySelector('[data-themeswitch="' + expected + '"]');
    btn.click();
    // .top a transitions color/background over .15s — wait past it or the
    // contrast probe measures a mid-blend color
    await new Promise(r => setTimeout(r, 400));
    const light = document.querySelector('#tswProbe [data-themeswitch="light"]');
    const dark = document.querySelector('#tswProbe [data-themeswitch="dark"]');
    return {
      effBefore: effBefore,
      expected: expected,
      beforeBg: before.bg,
      attrAfter: doc.getAttribute("data-theme"),
      bgAfter: getComputedStyle(document.body).backgroundColor,
      stored: localStorage.getItem("ecl-theme"),
      lightPressed: light.getAttribute("aria-pressed"),
      darkPressed: dark.getAttribute("aria-pressed"),
      lightOn: light.classList.contains("on"),
      darkOn: dark.classList.contains("on")
    };
  });
  log("p3 toggle flips theme", tgl.attrAfter === tgl.expected, JSON.stringify(tgl));
  log("p3 toggle persists", tgl.stored === tgl.expected, String(tgl.stored));
  log("p3 toggle changes bg", tgl.beforeBg !== tgl.bgAfter, tgl.beforeBg + " -> " + tgl.bgAfter);
  log("p3 switch pressed sync",
    (tgl.expected === "dark"
      ? tgl.darkPressed === "true" && tgl.darkOn && tgl.lightPressed === "false" && !tgl.lightOn
      : tgl.lightPressed === "true" && tgl.lightOn && tgl.darkPressed === "false" && !tgl.darkOn),
    JSON.stringify({ expected: tgl.expected, lightPressed: tgl.lightPressed, darkPressed: tgl.darkPressed, lightOn: tgl.lightOn, darkOn: tgl.darkOn }));

  const c2 = await browserPage.evaluate(CONTRAST_FN);
  log("p3 contrast mut/card post", c2.mutCard >= 4.5, c2.mutCard.toFixed(2));
  log("p3 contrast tx/bg post", c2.txBg >= 7, c2.txBg.toFixed(2));
  log("p3 contrast on-ac/ac post", c2.onAcAc >= 4.5, c2.onAcAc.toFixed(2));
  log("p3 contrast nav active post", (c2.navOn || 0) >= 4.5, (c2.navOn || 0).toFixed(2));

  await browserPage.evaluate(() => {
    const p = document.getElementById("tswProbe");
    if(p) p.remove();
  });
  await shot(browserPage, "p3-theme-toggle-" + THEME);
  consoleErrors.push(...errsI.map(e => "index: " + e));

  // persistence across a navigation + row hover tint
  const errsT = await open(browserPage, "top.html", 1440, 900);
  const carry = await browserPage.evaluate(() => ({
    attr: document.documentElement.getAttribute("data-theme")
  }));
  log("p3 theme persists across pages", carry.attr === tgl.expected, JSON.stringify(carry));

  const hoverOk = await (async () => {
    let row;
    try {
      row = await browserPage.waitForSelector("#list .rrow", { timeout: 8000 });
    } catch(e) {
      return null;
    }
    if(!row) return null;
    const before = await browserPage.evaluate(() =>
      getComputedStyle(document.querySelector("#list .rrow")).backgroundColor);
    await row.hover();
    await new Promise(r => setTimeout(r, 250));
    const after = await browserPage.evaluate(() =>
      getComputedStyle(document.querySelector("#list .rrow")).backgroundColor);
    return { before: before, after: after };
  })();
  log("p3 row hover tint", !!hoverOk && hoverOk.before !== hoverOk.after, JSON.stringify(hoverOk));
  consoleErrors.push(...errsT.map(e => "top: " + e));

  // reduced motion
  await browserPage.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  const errsR = await open(browserPage, "index.html", 1440, 900);
  const rm = await browserPage.evaluate(() => {
    const a = document.querySelector(".top a");
    const card = document.querySelector(".tcard");
    return {
      link: a ? parseFloat(getComputedStyle(a).transitionDuration) : -1,
      card: card ? parseFloat(getComputedStyle(card).transitionDuration) : -1
    };
  });
  log("p3 reduced motion",
    rm.link >= 0 && rm.link <= 0.001 && rm.card >= 0 && rm.card <= 0.001, JSON.stringify(rm));
  await browserPage.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
  consoleErrors.push(...errsR.map(e => "index: " + e));

  // teacher star widget: radiogroup semantics, click, arrow keys, value echo
  const errsS = await open(browserPage, "teacher.html?id=1", 1440, 900);
  const w0 = await browserPage.evaluate(() => {
    document.getElementById("rateForm").classList.remove("hide");
    document.getElementById("rateGate").classList.add("hide");
    const groups = document.querySelectorAll('#rateForm .stars[role="radiogroup"]');
    const radios = document.querySelectorAll('#rateForm .stars span[role="radio"]');
    return {
      groups: groups.length,
      radios: radios.length,
      g0: groups[0] ? groups[0].getAttribute("aria-label") : "",
      vals: Array.from(document.querySelectorAll("#rateForm [data-kv]")).map(e => e.textContent).join(",")
    };
  });
  log("p3 stars radiogroup",
    w0.groups === 3 && w0.radios === 15 && w0.g0 === "Clareza" && w0.vals === "0/5,0/5,0/5",
    JSON.stringify(w0));

  const w1 = await browserPage.evaluate(() => {
    const spans = document.querySelectorAll('#rateForm .stars[data-k="c"] span');
    spans[2].click();
    return {
      checked: Array.from(spans).map(s => s.getAttribute("aria-checked")).join(","),
      tidx: Array.from(spans).map(s => s.tabIndex).join(","),
      val: document.querySelector('#rateForm [data-kv="c"]').textContent
    };
  });
  log("p3 star click + value echo",
    w1.checked === "false,false,true,false,false" && w1.tidx === "-1,-1,0,-1,-1" && w1.val === "3/5",
    JSON.stringify(w1));

  const w2 = await browserPage.evaluate(() => {
    const spans = document.querySelectorAll('#rateForm .stars[data-k="c"] span');
    spans[2].focus();
    spans[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    return {
      active: Array.from(spans).indexOf(document.activeElement),
      checked: Array.from(spans).map(s => s.getAttribute("aria-checked")).join(","),
      val: document.querySelector('#rateForm [data-kv="c"]').textContent
    };
  });
  log("p3 star arrow key",
    w2.active === 3 && w2.checked === "false,false,false,true,false" && w2.val === "4/5",
    JSON.stringify(w2));
  log("p3 teacher stars no page errors", errsS.length === 0, errsS.join("; "));
  consoleErrors.push(...errsS.map(e => "teacher: " + e));

  // restore fixture defaults before block 9
  await browserPage.evaluate(() => { try{ localStorage.removeItem("ecl-theme"); }catch(e){} });
}

// 9. theme: light fixture should have data-theme and light tokens
if(THEME === "light"){
  await open(browserPage, "index.html", 1440, 900);
  const t = await browserPage.evaluate(() => ({
    attr: document.documentElement.getAttribute("data-theme"),
    bg: getComputedStyle(document.body).backgroundColor
  }));
  log("light theme attr", t.attr === "light", JSON.stringify(t));
}

// 10. cookie consent bar: shows with no choice, both buttons persist
{
  await browserPage.evaluate(() => localStorage.removeItem("ecl-consent"));
  const errs = await open(browserPage, "index.html", 1440, 900);
  const c0 = await browserPage.evaluate(() => {
    const b = document.querySelector(".cookiebar");
    const card = b && b.querySelector(".ck-card");
    const r = card ? card.getBoundingClientRect() : null;
    return {
      exists: !!b,
      txt: b ? b.textContent : "",
      okBtn: !!(b && b.querySelector(".ck-ok")),
      noBtn: !!(b && b.querySelector(".ck-no")),
      role: b ? b.getAttribute("role") : "",
      modal: b ? b.getAttribute("aria-modal") : "",
      centered: !!(r && Math.abs(
        (r.top + r.bottom) / 2 - window.innerHeight / 2) < 6 &&
        Math.abs((r.left + r.right) / 2 - window.innerWidth / 2) < 6),
      backdrop: b ? getComputedStyle(b).backgroundColor : "",
      first: !!(document.body.firstElementChild &&
        document.body.firstElementChild.classList.contains("skip"))
    };
  });
  log("cookie modal shows centered (no consent)",
    c0.exists && /Utilização de cookies/i.test(c0.txt) &&
      /essenciais/i.test(c0.txt) && c0.okBtn && c0.noBtn &&
      c0.role === "dialog" && c0.modal === "true" && c0.centered && c0.first,
    JSON.stringify(c0));

  await browserPage.screenshot({
    path: path.join(OUT, "cookie-modal-" + THEME + ".png"), fullPage: false });

  // mobile: modal must not overflow the document
  await browserPage.setViewport({ width: 390, height: 844 });
  const cov = await browserPage.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth
  }));
  log("cookie modal mobile no overflow", cov.sw <= cov.iw, JSON.stringify(cov));
  await browserPage.setViewport({ width: 1440, height: 900 });

  // refuse → dismissed + persisted
  await browserPage.click(".cookiebar .ck-no");
  await new Promise(r => setTimeout(r, 200));
  const c1 = await browserPage.evaluate(() => ({
    gone: !document.querySelector(".cookiebar"),
    consent: localStorage.getItem("ecl-consent")
  }));
  log("cookie refuse persists", c1.gone && c1.consent === "essential", JSON.stringify(c1));

  // stays hidden on the next page load
  const errs2 = await open(browserPage, "index.html", 1440, 900);
  const c2 = await browserPage.evaluate(() => !document.querySelector(".cookiebar"));
  log("cookie hidden after choice", c2, String(c2));

  // accept flow from a clean state
  await browserPage.evaluate(() => localStorage.removeItem("ecl-consent"));
  const errs3 = await open(browserPage, "index.html", 1440, 900);
  await browserPage.click(".cookiebar .ck-ok");
  await new Promise(r => setTimeout(r, 200));
  const c3 = await browserPage.evaluate(() => ({
    gone: !document.querySelector(".cookiebar"),
    consent: localStorage.getItem("ecl-consent")
  }));
  log("cookie accept persists", c3.gone && c3.consent === "all", JSON.stringify(c3));

  // other pages get the bar too (app.js is shared)
  await browserPage.evaluate(() => localStorage.removeItem("ecl-consent"));
  const errs4 = await open(browserPage, "teacher.html?id=1", 1440, 900);
  const c4 = await browserPage.evaluate(() => !!document.querySelector(".cookiebar"));
  log("cookie modal on teacher page", c4, String(c4));

  const allErrs = [...errs, ...errs2, ...errs3, ...errs4];
  log("cookie no page errors", allErrs.length === 0, allErrs.join("; "));

  // leave the run in the accepted state
  await browserPage.evaluate(() => localStorage.setItem("ecl-consent", "all"));
}

// 11. site closure: fechado.html shows the notice; every page except
// admin.html redirects to it when the QA flag (ecl-open) is absent
{
  await browserPage.evaluate(() => localStorage.setItem("ecl-open", "1"));
  const errs = await open(browserPage, "fechado.html", 1440, 900);
  const fc = await browserPage.evaluate(() => ({
    h1: (document.querySelector(".closed h1") || {}).textContent || "",
    txt: document.body.textContent || "",
    noindex: (document.querySelector('meta[name="robots"]') || {}).content || "",
    css: getComputedStyle(document.body).backgroundColor
  }));
  log("closure page notice",
    /Site encerrado/.test(fc.h1) &&
      /encerrado até nova comunicação/.test(fc.txt) &&
      /noindex/.test(fc.noindex),
    JSON.stringify({ h1: fc.h1, noindex: fc.noindex }));
  await browserPage.screenshot({
    path: path.join(OUT, "fechado-" + THEME + ".png"), fullPage: false });

  // without the QA flag, index redirects to the closure page
  await browserPage.evaluate(() => localStorage.removeItem("ecl-open"));
  await browserPage.goto(fileUrl(path.join(BASE, "index.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const redirUrl = browserPage.url();
  log("index redirects to closure", redirUrl.includes("fechado.html"), redirUrl);

  // admin.html must NOT redirect (staff access kept)
  await browserPage.goto(fileUrl(path.join(BASE, "admin.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const adminUrl = browserPage.url();
  log("admin not redirected", adminUrl.includes("admin.html"), adminUrl);

  // owner/admin session (sem flag) atravessa o encerramento
  await browserPage.evaluate(() => localStorage.setItem("ecl-session",
    JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "owner", id: "u1",
      email: "gate@eclisboa.net"
    })));
  await browserPage.goto(fileUrl(path.join(BASE, "index.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const ownerUrl = browserPage.url();
  log("owner session bypasses closure",
    ownerUrl.includes("index.html"), ownerUrl);

  await browserPage.evaluate(() => localStorage.setItem("ecl-session",
    JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "admin", id: "u1",
      email: "gate@eclisboa.net"
    })));
  await browserPage.goto(fileUrl(path.join(BASE, "forum.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const adminSessUrl = browserPage.url();
  log("admin session bypasses closure",
    adminSessUrl.includes("forum.html"), adminSessUrl);

  // utilizador comum (sem flag) continua bloqueado
  await browserPage.evaluate(() => localStorage.setItem("ecl-session",
    JSON.stringify({
      token: "gate-fake", exp: Math.floor(Date.now() / 1000) + 3600,
      username: "gate", role: "user", id: "u1",
      email: "gate@eclisboa.net"
    })));
  await browserPage.goto(fileUrl(path.join(BASE, "index.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const userUrl = browserPage.url();
  log("user session still blocked",
    userUrl.includes("fechado.html"), userUrl);
  await browserPage.evaluate(() => localStorage.removeItem("ecl-session"));

  // auth.html sem redirecionamento (login acessível com sessão expirada)
  await browserPage.goto(fileUrl(path.join(BASE, "auth.html")),
    { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 800));
  const authUrl = browserPage.url();
  log("auth reachable while closed", authUrl.includes("auth.html"), authUrl);

  // restore the QA flag for anything that runs after this block
  await browserPage.evaluate(() => localStorage.setItem("ecl-open", "1"));
  // sessões stub disparam news_count na API real → 400 é ruído de rede,
  // não erro de página
  const realErrs = errs.filter(e => !/Failed to load resource/.test(e));
  log("closure no page errors", realErrs.length === 0, errs.join("; "));
}

await browser.close();

// summary
const fails = results.filter(r => !r.ok);
const realConsoleErrors = consoleErrors.filter(e =>
  !/Failed to load resource|net::ERR|supabase/i.test(e)
);
console.log("\n=== SUMMARY " + THEME + " ===");
console.log("checks:", results.length, "fails:", fails.length);
if(fails.length) fails.forEach(f => console.log("  FAIL:", f.name, f.detail));
if(realConsoleErrors.length){
  console.log("console errors (non-CDN):");
  realConsoleErrors.slice(0,20).forEach(e => console.log("  ", e));
} else {
  console.log("console: clean (ignoring CDN/network)");
}
fs.writeFileSync(path.join(OUT, "results-" + THEME + ".json"), JSON.stringify({ results, consoleErrors }, null, 2));
process.exit(fails.length ? 1 : 0);
