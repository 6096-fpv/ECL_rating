/* ECL_rating — shared runtime (loaded after supabase CDN, before page scripts) */

window.ECL = (function(){

  var SUPABASE_URL =
  "https://qsnncbwoybwkhwyepaai.supabase.co";

  var SUPABASE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFzbm5jYndveWJ3a2h3eWVwYWFpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA2NjUxMjEsImV4cCI6MjEwNjI0MTEyMX0.RWSTvm_FuJq7FDPiYErHgsTOHPmktgnEG2eKMtNc5TE";

  var SKEY = "ecl-session";

  var configured =
    typeof window.supabase !== "undefined" &&
    SUPABASE_URL.indexOf("http") === 0 &&
    SUPABASE_KEY.length > 20;

  var sb = configured
    ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY)
    : null;

  function $(id){
    return document.getElementById(id);
  }

  function esc(s){
    var d = document.createElement("div");
    d.textContent = s == null ? "" : s;
    return d.innerHTML
      .replace(/"/g,"&quot;")
      .replace(/'/g,"&#39;");
  }

  function fmtDate(v){
    if(!v) return "";
    var d = new Date(v);
    if(isNaN(d)) return "";
    return d.toLocaleDateString("pt-PT",{
      day:"2-digit",
      month:"2-digit",
      year:"numeric"
    });
  }

  function fmtDateTime(v){
    if(!v) return "";
    var d = new Date(v);
    if(isNaN(d)) return "";
    return d.toLocaleString("pt-PT",{
      day:"2-digit",
      month:"2-digit",
      year:"numeric",
      hour:"2-digit",
      minute:"2-digit"
    });
  }

  function starsHtml(t){
    var full = Math.round(t);
    return "★★★★★".slice(0,full) + "☆☆☆☆☆".slice(0,5-full);
  }

  function getSession(){
    try{
      var s = JSON.parse(localStorage.getItem(SKEY));
      if(s && s.token && Number(s.exp) * 1000 > Date.now())
        return s;
    }catch(e){}
    return null;
  }

  function saveSession(s){
    localStorage.setItem(SKEY, JSON.stringify(s));
  }

  function endSession(){
    localStorage.removeItem(SKEY);
  }

  var ROLE_LABEL = {
    user:"USER",
    media:"MEDIA",
    vip:"VIP",
    moderator:"MODERATOR",
    admin:"ADMIN",
    owner:"CEO"
  };

  function badgeHtml(role){
    if(!role)
      return "";
    return '<span class="badge b-' + esc(role) + '">' +
      esc(ROLE_LABEL[role] || String(role).toUpperCase()) +
      '</span>';
  }

  function flagHtml(country){
    if(!country || typeof country !== "string")
      return "";
    var c = country.toUpperCase();
    if(!/^[A-Z]{2}$/.test(c))
      return "";
    return '<img class="flag" src="https://flagcdn.com/20x15/' +
      c.toLowerCase() +
      '.png" width="20" height="15" alt="' + c +
      '" title="' + c + '" loading="lazy" onerror="this.remove()">';
  }

  /* Page may assign: ECL.onAuthChange = function(){ ... } */
  var onAuthChange = null;
  var lastNext = null;

  var SEEN_KEY = "ecl-seen";

  var CONSENT_KEY = "ecl-consent";

  function getConsent(){
    try{ return localStorage.getItem(CONSENT_KEY) || null; }catch(e){ return null; }
  }

  function getSeen(){
    try{ return localStorage.getItem(SEEN_KEY) || null; }catch(e){ return null; }
    return null;
  }

  function stampSeen(){
    try{ localStorage.setItem(SEEN_KEY, new Date().toISOString()); }catch(e){}
  }

  /* nav badge: new forum messages since the last forum visit
     (polled — realtime postgres_changes never delivers forum_posts
     rows to the anon role: the table has no SELECT policy) */
  function paintNews(){

    var link = document.querySelector('nav a[href="forum.html"]');

    if(!link)
      return;

    var dot = link.querySelector(".navdot");

    if(!dot){
      dot = document.createElement("span");
      dot.className = "navdot hide";
      link.appendChild(dot);
    }

    var since = getSeen();

    if(!configured || !sb || !since){
      dot.classList.add("hide");
      dot.textContent = "";
      return;
    }

    var s = getSession();

    sb.rpc("news_count",{
      p_token: s ? s.token : null,
      p_since: since
    }).then(function(r){
      var n = r && !r.error && r.data ? Number(r.data.count) || 0 : 0;
      dot.textContent = n > 0 ? (n > 99 ? "99+" : String(n)) : "";
      dot.classList.toggle("hide", !(n > 0));
    }).catch(function(){
      dot.classList.add("hide");
    });

  }

  function fireAuthChange(){
    if(onAuthChange)
      onAuthChange();
    paintNews();
  }

  function paintAcct(next){

    var el = $("acct");

    if(!el)
      return;

    if(next !== undefined)
      lastNext = next;

    var s = getSession();

    if(s){

      el.innerHTML =
        'Olá, <a href="conta.html"><b>' + esc(s.username) + '</b></a> · ' +
        '<a href="#" id="acctOut">Sair</a>';

      $("acctOut").onclick = function(e){
        e.preventDefault();
        doLogout();
      };

    }else{

      el.innerHTML =
        '<a href="auth.html' +
        (lastNext ? "?next=" + encodeURIComponent(lastNext) : "") +
        '">Entrar</a>';

    }

  }

  function doLogout(){

    var s = getSession();

    if(s && sb){
      sb.rpc("logout",{ p_token:s.token });
    }

    endSession();

    paintAcct();

    fireAuthChange();

  }

  /* transient status message (replaces native alert) */
  function toast(msg, kind){
    var box = $("eclToasts");
    if(!box){
      box = document.createElement("div");
      box.id = "eclToasts";
      document.body.appendChild(box);
    }
    while(box.children.length >= 3)
      box.removeChild(box.firstChild);
    var t = document.createElement("div");
    t.className = "toast" + (kind === "err" ? " err" : "");
    t.setAttribute("role","status");
    t.textContent = msg == null ? "" : String(msg);
    box.appendChild(t);
    setTimeout(function(){
      if(t.parentNode)
        t.parentNode.removeChild(t);
    }, 3400);
  }

  /* promise-based <dialog> confirmation (replaces native confirm) */
  function askConfirm(msg){
    return new Promise(function(resolve){
      var d = document.createElement("dialog");
      d.className = "ecl-dialog";
      d.innerHTML =
        '<p></p>' +
        '<div class="ecl-actions">' +
          '<button type="button" class="logout ecl-no">Cancelar</button>' +
          '<button type="button" class="ecl-ok">Confirmar</button>' +
        '</div>';
      d.querySelector("p").textContent = msg == null ? "" : String(msg);
      function done(v){
        try{ d.close(); }catch(e){}
        if(d.parentNode)
          d.parentNode.removeChild(d);
        resolve(v);
      }
      d.querySelector(".ecl-no").onclick = function(){ done(false); };
      d.querySelector(".ecl-ok").onclick = function(){ done(true); };
      d.addEventListener("cancel",function(e){
        e.preventDefault();
        done(false);
      });
      document.body.appendChild(d);
      d.showModal();
      d.querySelector(".ecl-ok").focus();
    });
  }

  /* promise-based <dialog> option picker (motivos de denúncia etc.)
     options: [[value, label], …] → resolve(value) ou null (cancelar) */
  function askPick(title, options){
    return new Promise(function(resolve){
      var d = document.createElement("dialog");
      d.className = "ecl-dialog";
      var h = document.createElement("p");
      h.textContent = title == null ? "" : String(title);
      var list = document.createElement("div");
      list.className = "ecl-pick";
      function done(v){
        try{ d.close(); }catch(e){}
        if(d.parentNode)
          d.parentNode.removeChild(d);
        resolve(v);
      }
      (options || []).forEach(function(o){
        var b = document.createElement("button");
        b.type = "button";
        b.textContent = o[1];
        b.onclick = function(){ done(o[0]); };
        list.appendChild(b);
      });
      var acts = document.createElement("div");
      acts.className = "ecl-actions";
      var cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "logout";
      cancel.textContent = "Cancelar";
      cancel.onclick = function(){ done(null); };
      acts.appendChild(cancel);
      d.appendChild(h);
      d.appendChild(list);
      d.appendChild(acts);
      d.addEventListener("cancel", function(e){
        e.preventDefault();
        done(null);
      });
      document.body.appendChild(d);
      d.showModal();
      var first = list.querySelector("button");
      if(first)
        first.focus();
    });
  }

  /* denúncia de conteúdo (avaliação/post): escolhe o motivo e envia.
     resolve(reason) no sucesso, null em cancelo/erro */
  var REPORT_REASONS = [
    ["spam", "Spam"],
    ["ofensas", "Ofensas ou assédio"],
    ["offtopic", "Fora do tema"],
    ["outros", "Outro"]
  ];

  function report(type, id){

    var s = getSession();

    if(!s){
      var back = location.pathname.split("/").pop() +
        location.search + location.hash;
      location.href = "auth.html?next=" + encodeURIComponent(back);
      return Promise.resolve(null);
    }

    if(!sb)
      return Promise.resolve(null);

    return askPick("Motivo da denúncia", REPORT_REASONS).then(function(reason){

      if(!reason)
        return null;

      return sb.rpc("report_create",{
        p_token: s.token,
        p_target_type: type,
        p_target_id: id,
        p_reason: reason
      }).then(function(r){

        if(r.error){
          console.error(r.error);
          toast(r.error.message || "Erro ao denunciar.", "err");
          return null;
        }

        toast("Denúncia enviada. Obrigado.");
        return reason;

      }).catch(function(){
        toast("Erro de rede.", "err");
        return null;
      });

    });

  }

  var CACHE_TTL = 300000;
  var CACHE_MAX = 8;

  function tagHtml(labels){
    if(!labels || !labels.length)
      return "";
    return labels.map(function(t){
      return '<span class="tag">' + esc(t) + "</span>";
    }).join("");
  }

  function cacheRead(key){
    try{
      var raw = localStorage.getItem("ecl-cache");
      if(!raw) return null;
      var all = JSON.parse(raw);
      var e = all && all[key];
      return e && typeof e.v !== "undefined" ? e : null;
    }catch(e){
      return null;
    }
  }

  function cacheWrite(key,val){
    try{
      var raw = localStorage.getItem("ecl-cache");
      var all = raw ? JSON.parse(raw) : {};
      if(!all || typeof all !== "object") all = {};
      all[key] = { v:val, t:Date.now() };
      var keys = Object.keys(all);
      if(keys.length > CACHE_MAX){
        keys.sort(function(a,b){
          return (all[a].t || 0) - (all[b].t || 0);
        });
        keys.slice(0, keys.length - CACHE_MAX).forEach(function(k){
          delete all[k];
        });
      }
      localStorage.setItem("ecl-cache", JSON.stringify(all));
    }catch(e){}
  }

  function cached(key,ttl,fetchFn){
    ttl = ttl || CACHE_TTL;
    var hit = cacheRead(key);
    var fresh = hit && (Date.now() - hit.t) < ttl;

    if(fresh){
      Promise.resolve().then(fetchFn).then(function(data){
        if(data != null) cacheWrite(key,data);
      }).catch(function(){});
      return Promise.resolve(hit.v);
    }

    return Promise.resolve().then(fetchFn).then(function(data){
      if(data != null) cacheWrite(key,data);
      return data;
    });
  }

  var api = {
    SUPABASE_URL: SUPABASE_URL,
    SUPABASE_KEY: SUPABASE_KEY,
    SKEY: SKEY,
    configured: configured,
    sb: sb,
    $: $,
    esc: esc,
    fmtDate: fmtDate,
    fmtDateTime: fmtDateTime,
    starsHtml: starsHtml,
    getSession: getSession,
    saveSession: saveSession,
    endSession: endSession,
    ROLE_LABEL: ROLE_LABEL,
    badgeHtml: badgeHtml,
    flagHtml: flagHtml,
    paintAcct: paintAcct,
    doLogout: doLogout,
    fireAuthChange: fireAuthChange,
    toast: toast,
    askConfirm: askConfirm,
    askPick: askPick,
    report: report,
    paintNews: paintNews,
    getSeen: getSeen,
    stampSeen: stampSeen,
    cached: cached,
    tagHtml: tagHtml,
    getConsent: getConsent,
    CONSENT_KEY: CONSENT_KEY
  };

  Object.defineProperty(api,"onAuthChange",{
    get: function(){ return onAuthChange; },
    set: function(fn){ onAuthChange = fn; }
  });

  if(!configured){
    var w = $("cfgWarn");
    if(w)
      w.classList.remove("hide");
  }

  function initThemeToggle(){

    var stored = null;
    try{
      stored = localStorage.getItem("ecl-theme");
    }catch(e){}

    if(stored === "light" || stored === "dark")
      document.documentElement.setAttribute("data-theme", stored);

    function eff(){
      var a = document.documentElement.getAttribute("data-theme");
      if(a) return a;
      return window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark" : "light";
    }

    function refresh(){

      var cur = eff();

      var sw = document.querySelectorAll("[data-themeswitch]");
      for(var i = 0; i < sw.length; i++){
        var on = sw[i].getAttribute("data-themeswitch") === cur;
        sw[i].setAttribute("aria-pressed", String(on));
        sw[i].classList.toggle("on", on);
      }

    }

    function setTheme(next){
      document.documentElement.setAttribute("data-theme", next);
      try{
        localStorage.setItem("ecl-theme", next);
      }catch(e){}
      refresh();
    }

    document.addEventListener("click", function(e){
      var t = e.target && e.target.closest
        ? e.target.closest("[data-themeswitch]")
        : null;
      if(t)
        setTheme(t.getAttribute("data-themeswitch"));
    });

    refresh();
  }

  initThemeToggle();

  /* cookie/consent modal — centered, shown once until the visitor picks
     an option. Stores the choice under ecl-consent ("all" | "essential"). */
  function initCookies(){

    if(getConsent())
      return;

    var box = document.createElement("div");
    box.className = "cookiebar";
    box.setAttribute("role","dialog");
    box.setAttribute("aria-modal","true");
    box.setAttribute("aria-label","Aviso de cookies");

    var card = document.createElement("div");
    card.className = "ck-card";

    var title = document.createElement("p");
    title.className = "ck-title";
    title.textContent = "Utilização de cookies";

    var msg = document.createElement("p");
    msg.className = "ck-msg";
    msg.textContent =
      "Este site usa apenas cookies essenciais " +
      "(sessão, tema e preferências) — sem publicidade nem analítica de terceiros.";

    var acts = document.createElement("div");
    acts.className = "ck-act";

    var ok = document.createElement("button");
    ok.type = "button";
    ok.className = "ck-ok";
    ok.textContent = "Aceitar";

    var no = document.createElement("button");
    no.type = "button";
    no.className = "abtn ck-no";
    no.textContent = "Recusar";

    function done(v){
      try{ localStorage.setItem(CONSENT_KEY, v); }catch(e){}
      if(box.parentNode)
        box.parentNode.removeChild(box);
    }

    ok.onclick = function(){ done("all"); };
    no.onclick = function(){ done("essential"); };

    acts.appendChild(no);
    acts.appendChild(ok);
    card.appendChild(title);
    card.appendChild(msg);
    card.appendChild(acts);
    box.appendChild(card);
    document.body.appendChild(box);

  }

  initCookies();

  /* conta antiga sem email associado: só pode ir associar (o servidor
     bloqueia os writes com private.need_email; isto é o UX) */
  (function(){
    var s = getSession();
    if(!s || s.email)
      return;
    var p = location.pathname.split("/").pop() || "index.html";
    if(p === "conta.html" || p === "auth.html")
      return;
    location.replace("conta.html");
  })();

  if(configured){
    paintNews();
    setInterval(paintNews, 60000);
  }

  return api;

})();
