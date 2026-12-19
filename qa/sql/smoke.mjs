import EmbeddedPostgres from "embedded-postgres";
import fs from "fs";
import { fileURLToPath } from "url";
import pgpkg from "pg";

const { Client } = pgpkg;
const SETUP = fileURLToPath(new URL("../../setup.sql", import.meta.url));
const PORT = 55499;

let fails = 0;
function check(name, ok, detail) {
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + detail : ""));
  if (!ok) fails++;
}

const ep = new EmbeddedPostgres({
  databaseDir: "./data",
  user: "postgres",
  password: "pw",
  port: PORT,
  persistent: false,
});

await ep.initialise();
await ep.start();

async function connect(db) {
  const c = new Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "pw", database: db });
  await c.connect();
  return c;
}

const boot = await connect("postgres");
await boot.query("drop database if exists ecl_test");
await boot.query("create database ecl_test encoding 'UTF8' template template0");
await boot.end();

const db = await connect("ecl_test");
db.on("error", () => {});

await db.query("create schema extensions; create extension if not exists pgcrypto;");
// stub do Supabase Auth: auth.jwt() devolve os claims do GUC que o
// PostgREST preenche a partir do JWT (login_google depende disto)
await db.query(
  "create schema auth;" +
  "create function auth.jwt() returns jsonb language sql stable as " +
  "$f$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;");
await db.query(`do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;`);

const sql = fs.readFileSync(SETUP, "utf8");
try {
  await db.query(sql);
  check("setup.sql runs", true);
} catch (e) {
  check("setup.sql runs", false, e.message);
  await db.end().catch(() => {});
  await ep.stop().catch(() => {});
  process.exit(1);
}

async function rpc(name, ...args) {
  const ph = args.map((_, i) => "$" + (i + 1)).join(",");
  const r = await db.query(`select public.${name}(${ph}) as out`, args);
  return r.rows[0].out;
}

async function expectErr(name, fn, re) {
  try {
    await fn();
    check(name, false, "no error raised");
  } catch (e) {
    check(name, re.test(e.message), e.message);
  }
}

// claims do Supabase Auth (auth.jwt() stub lê este GUC) — usado por
// login_google e user_set_email
async function withClaims(claims, fn) {
  await db.query("select set_config('request.jwt.claims', $1, false)",
    [JSON.stringify(claims)]);
  try { return await fn(); }
  finally {
    await db.query("select set_config('request.jwt.claims', '', false)");
  }
}

// three users: alice (future owner), bobby (future mod), plain1 (always plain)
// — o registo por formulário foi removido (só login_google cria contas
// novas); aqui criamos diretamente, como faziam as contas antigas
async function makeUser(username, email, pass) {
  await db.query(
    "insert into private.site_users (username, email, pass_hash) " +
    "values ($1, $2, crypt($3, gen_salt('bf')))",
    [username, email, pass]);
}
await makeUser("alice", "alice@eclisboa.net", "senha1234");
await makeUser("bobby", "bobby@eclisboa.net", "senha1234");
await makeUser("plain1", "plain1@eclisboa.net", "senha1234");
const la = await rpc("login", "alice@eclisboa.net", "senha1234");
const lb = await rpc("login", "bobby@eclisboa.net", "senha1234");
const lp = await rpc("login", "plain1@eclisboa.net", "senha1234");
check("login returns tokens", !!(la.token && lb.token && lp.token));
check("login returns email",
  la.email === "alice@eclisboa.net" && lb.email === "bobby@eclisboa.net",
  JSON.stringify({ a: la.email, b: lb.email }));

// forum + post_edit (own only)
const t1 = await rpc("forum_create", la.token, "Topico um", "conteudo inicial");
check("forum_create", !!t1.id, JSON.stringify(t1));
const ed = await rpc("post_edit", la.token, t1.id, "conteudo editado");
check("post_edit own", ed.content === "conteudo editado", JSON.stringify(ed));
await expectErr("post_edit foreign", () => rpc("post_edit", lb.token, t1.id, "hack"), /próprias mensagens/);
await expectErr("post_edit empty", () => rpc("post_edit", la.token, t1.id, "   "), /máximo 2000/);

// login throttle: 5 fails block the 6th (even with the right password).
// failures must SURVIVE (login returns {error} instead of raising, else
// the raise would roll back the counter insert)
let failErrs = 0;
for (let i = 0; i < 5; i++) {
  const r = await rpc("login", "alice@eclisboa.net", "errada123");
  if (r && r.error === "Credenciais incorretas.") failErrs++;
}
check("wrong password returns error json", failErrs === 5, "got " + failErrs + "/5");
const th = await db.query(
  "select fails from private.login_throttle where username = 'alice@eclisboa.net'");
check("failures counted (fails=5)", th.rows.length === 1 && th.rows[0].fails === 5, JSON.stringify(th.rows));
const r6 = await rpc("login", "alice@eclisboa.net", "senha1234");
check("login throttle blocks", r6 && r6.error === "Tenta mais tarde.", JSON.stringify(r6));
await db.query("delete from private.login_throttle");
const laOk = await rpc("login", "alice@eclisboa.net", "senha1234");
check("login works after reset", !!laOk.token);

// alice -> owner (SQL), then promote bob to moderator via RPC (audited)
await db.query("update private.site_users set role = 'owner' where username = 'alice'");
const bobId = (await db.query("select id from private.site_users where username='bobby'")).rows[0].id;
const sr = await rpc("user_set_role", laOk.token, bobId, "moderator");
check("user_set_role", sr.role === "moderator", JSON.stringify(sr));

// rating_delete by moderator (audited)
const tid = (await db.query("insert into public.teachers (name, subject) values ('T','M') returning id")).rows[0].id;
const rid = (await db.query("insert into public.ratings (teacher_id, clareza, apoio, justica) values ($1,5,5,5) returning id", [tid])).rows[0].id;
await rpc("rating_delete", lb.token, rid);

// branch_create by moderator (audited)
const bch = await rpc("branch_create", lb.token, "Sala da staff");
check("branch_create", !!bch.id, JSON.stringify(bch));

// pin by owner (audited)
const pin = await rpc("post_pin", laOk.token, t1.id, true);
check("post_pin", pin.pinned === true, JSON.stringify(pin));

// forum_delete: a moderator may delete a plain user's topic (audited with title)
const t2 = await rpc("forum_create", lp.token, "Topico dois", "dois");
const fd = await rpc("forum_delete", lb.token, t2.id);
check("forum_delete", fd.ok === true, JSON.stringify(fd));

// mod_log_list: moderator sees the entries
const log = await rpc("mod_log_list", lb.token);
const actions = (log.rows || []).map(r => r.action);
for (const a of ["user_set_role", "rating_delete", "branch_create", "post_pin", "post_edit", "forum_delete"]) {
  check("mod_log has " + a, actions.includes(a), actions.join(","));
}
check("mod_log rows shape",
  (log.rows || []).length >= 6 && (log.rows || []).every(r => r.actor && r.ts && r.id),
  JSON.stringify(log.rows && log.rows.length));
const fdRow = (log.rows || []).find(r => r.action === "forum_delete");
check("mod_log forum_delete detail",
  fdRow && fdRow.detail && fdRow.detail.title === "Topico dois" && fdRow.detail.author === "plain1",
  JSON.stringify(fdRow));

// plain user cannot read the log
await expectErr("mod_log_list requires mod",
  () => rpc("mod_log_list", lp.token), /permissões/);

// news_count: since filter + branch visibility (admin branch hidden from anon)
const nAll = await rpc("news_count", null, null);
const nFuture = await rpc("news_count", null, "2100-01-01T00:00:00Z");
check("news_count since filter",
  nAll.count >= 1 && nFuture.count === 0,
  JSON.stringify({ nAll: nAll.count, nFuture: nFuture.count }));

const bAdmin = await rpc("branch_create", laOk.token, "Staff only", "admin", "admin", "admin");
const tStaff = await rpc("forum_create", laOk.token, "Topico staff", "segredo", null, bAdmin.id);
check("admin-branch topic created", !!tStaff.id, JSON.stringify(tStaff));
const nAnon = await rpc("news_count", null, null);
const nOwner = await rpc("news_count", laOk.token, null);
check("news_count hides admin branch from anon",
  nOwner.count === nAnon.count + 1,
  JSON.stringify({ anon: nAnon.count, owner: nOwner.count }));

// M8: profile tags — owner assigns, max 2, replace-all, audit, anon read
await db.query("insert into public.tags (label) values ('QA Tag') on conflict (label) do nothing");
const tagRows = (await db.query("select id, label from public.tags order by id")).rows;
check("tags catalog seeded", tagRows.length >= 2, JSON.stringify(tagRows));

const plainUid = (await db.query(
  "select id from private.site_users where username = 'plain1'"
)).rows[0].id;

await expectErr("admin_tags_set requires owner",
  () => rpc("admin_tags_set", lb.token, plainUid, [tagRows[0].id]),
  /permiss|owner/i);

const st1 = await rpc("admin_tags_set", laOk.token, plainUid, tagRows.map(t => t.id));
check("admin_tags_set up to 2", st1.n === 2, JSON.stringify(st1));
const mine2 = (await db.query(
  "select tag_id from public.user_tags where user_id = (select id from private.site_users where username='plain1')"
)).rows;
check("user_tags persisted", mine2.length === 2, JSON.stringify(mine2));

await expectErr("admin_tags_set rejects 3",
  () => rpc("admin_tags_set", laOk.token, plainUid, [...tagRows.map(t => t.id), 99999]),
  /máximo 2/);

const st2 = await rpc("admin_tags_set", laOk.token, plainUid, [tagRows[0].id]);
check("admin_tags_set replace-all", st2.n === 1, JSON.stringify(st2));
const mine1 = (await db.query(
  "select tag_id from public.user_tags where user_id = (select id from private.site_users where username='plain1')"
)).rows;
check("user_tags replaced", mine1.length === 1 && Number(mine1[0].tag_id) === Number(tagRows[0].id),
  JSON.stringify(mine1));

const log2 = await rpc("mod_log_list", lb.token);
check("mod_log has tags_set",
  (log2.rows || []).some(r => r.action === "tags_set"),
  (log2.rows || []).map(r => r.action).join(","));

const gt = await db.query("select has_table_privilege('anon', 'public.user_tags', 'select') as ok");
check("anon can read user_tags", gt.rows[0].ok === true, JSON.stringify(gt.rows[0]));

// ---------- moderation queue: 1/5 rule + word detector ----------

const tid2 = (await db.query(
  "insert into public.teachers (name, subject) values ('Fila','M') returning id")).rows[0].id;

// detector unit checks
const det = await db.query(
  "select private.is_flagged('este professor é um caralho') as a," +
  " private.is_flagged('fds à tarde') as b," +
  " private.is_flagged('filho da puta') as c," +
  " private.is_flagged('ótimo professor, claras explicações') as d," +
  " private.is_flagged('bom fim de semana') as e");
check("is_flagged detects words",
  det.rows[0].a === true && det.rows[0].b === true && det.rows[0].c === true &&
  det.rows[0].d === false && det.rows[0].e === false,
  JSON.stringify(det.rows[0]));

// 1/5 rule: score 1 without comment → error
await expectErr("rating 1 needs comment",
  () => rpc("rating_create", lp.token, tid2, 1, 3, 3, ""),
  /Comentário obrigatório/);
await expectErr("rating 5 needs comment (update)",
  async () => {
    const r = await rpc("rating_create", lp.token, tid2, 3, 3, 3, "ok");
    return rpc("rating_update", lp.token, r.id, 5, 3, 3, null);
  },
  /Comentário obrigatório/);

// flagged comment → pending, nothing published
const flag1 = await rpc("rating_create", lp.token, tid2, 4, 4, 4, "que merda de aula");
check("flagged rating returns pending", flag1.pending === true, JSON.stringify(flag1));
const pub1 = await db.query(
  "select count(*)::int n, max(comment) c from public.ratings where teacher_id = $1",
  [tid2]);
check("flagged rating not published",
  pub1.rows[0].n === 1 && pub1.rows[0].c === "ok",
  JSON.stringify(pub1.rows[0]));
const q1 = await db.query(
  "select count(*)::int n from public.mod_queue where kind = 'rating'");
check("flagged rating queued", q1.rows[0].n === 1, JSON.stringify(q1.rows[0]));

// my_pending sees it
const mp = await rpc("my_pending", lp.token);
check("my_pending lists row",
  (mp.rows || []).length === 1 && mp.rows[0].kind === "rating",
  JSON.stringify(mp.rows));

// resubmit with different bad words → replaces (still 1 row)
await rpc("rating_create", lp.token, tid2, 2, 2, 2, "otário demais");
const q2 = await db.query(
  "select count(*)::int n, max(payload->>'comment') c " +
  "from public.mod_queue where kind = 'rating'");
check("resubmit replaces pending",
  q2.rows[0].n === 1 && q2.rows[0].c === "otário demais",
  JSON.stringify(q2.rows[0]));

// clean resubmit → publishes AND clears pending
const clean = await rpc("rating_create", lp.token, tid2, 4, 4, 4, "boa aula");
check("clean rating publishes", !!clean.id && !clean.pending, JSON.stringify(clean));
const q3 = await db.query("select count(*)::int n from public.mod_queue");
check("clean resubmit clears pending", q3.rows[0].n === 0, JSON.stringify(q3.rows[0]));

// mod_queue_list: plain user rejected, moderator ok
await expectErr("mod_queue_list requires mod",
  () => rpc("mod_queue_list", lp.token), /permissões/);

// queue a post (flagged forum topic) + moderator decides with edit
const fq = await rpc("forum_create", laOk.token, "Topico limpo", "conteudo com fds aqui");
check("flagged forum post pending", fq.pending === true, JSON.stringify(fq));
const qlist = await rpc("mod_queue_list", lb.token);
check("mod_queue_list returns row",
  (qlist.rows || []).length === 1 && qlist.rows[0].kind === "post" &&
  qlist.rows[0].author === "alice",
  JSON.stringify(qlist.rows));

const decided = await rpc("mod_queue_decide", lb.token, qlist.rows[0].id,
  "publish", "conteudo limpo pelo moderator");
check("mod_queue_decide publishes edited",
  !!decided.id && decided.action === "post_edit_publish",
  JSON.stringify(decided));
const pubPost = await db.query(
  "select content from public.forum_posts where id = $1", [decided.id]);
check("edited content live",
  pubPost.rows[0] && pubPost.rows[0].content === "conteudo limpo pelo moderator",
  JSON.stringify(pubPost.rows));
const q4 = await db.query("select count(*)::int n from public.mod_queue");
check("queue empty after decide", q4.rows[0].n === 0, JSON.stringify(q4.rows[0]));

// audit: actor = moderator (bobby), action recorded
const log3 = await rpc("mod_log_list", lb.token);
const decRow = (log3.rows || []).find(r => r.action === "post_edit_publish");
check("mod_log has post_edit_publish by mod",
  !!decRow && decRow.actor === "bobby" && decRow.detail &&
  decRow.detail.edited === true && decRow.detail.author === "alice",
  JSON.stringify(decRow));

// approve as-is → post_publish (no edit)
const fq2 = await rpc("forum_create", laOk.token, "Topico dois", "resposta com pqp");
const qlist2 = await rpc("mod_queue_list", lb.token);
const decided2 = await rpc("mod_queue_decide", lb.token, qlist2.rows[0].id, "publish");
check("approve as-is → post_publish",
  decided2.action === "post_publish" && !!decided2.id, JSON.stringify(decided2));

// pending rows are invisible to anon REST (RLS, no policies)
const rls = await db.query(
  "select relrowsecurity rl from pg_class where oid = 'public.mod_queue'::regclass");
check("mod_queue RLS on", rls.rows[0].rl === true, JSON.stringify(rls.rows[0]));

// ---------- email: domínio, login por email, bloqueio até associar ----------

// o caminho de registo por formulário não existe (email alheio seria
// assumível por qualquer um); contas novas só via login_google
const regFn = await db.query(
  "select count(*)::int n from pg_proc p " +
  "join pg_namespace ns on ns.oid = p.pronamespace " +
  "where p.proname = 'register' and ns.nspname = 'public'");
check("register rpc dropped", regFn.rows[0].n === 0,
  JSON.stringify(regFn.rows[0]));

// conta já com email: username deixa de entrar
const hint = await rpc("login", "alice", "senha1234");
check("username login rejected after bind",
  hint && hint.error === "Esta conta já tem email — entra com o email.",
  JSON.stringify(hint));

// conta antiga sem email (criada direto na tabela): username entra
await db.query(
  "insert into private.site_users (username, pass_hash) " +
  "values ('legacy1', crypt('senha1234', gen_salt('bf')))");
const lLg = await rpc("login", "legacy1", "senha1234");
check("legacy username login (no email)", !!lLg.token, JSON.stringify(lLg));

// sem email: toda ação bloqueada excepto user_set_email
const tLg = (await db.query(
  "insert into public.teachers (name, subject) values ('Leg','M') returning id"
)).rows[0].id;
await expectErr("legacy blocked: rating_create",
  () => rpc("rating_create", lLg.token, tLg, 4, 4, 4, "ok"),
  /Associa um email/);
await expectErr("legacy blocked: forum_create",
  () => rpc("forum_create", lLg.token, "Topico leg", "conteudo"),
  /Associa um email/);
await expectErr("legacy blocked: user_set_country",
  () => rpc("user_set_country", lLg.token, "PT"),
  /Associa um email/);
await expectErr("legacy blocked: mod_queue_decide",
  () => rpc("mod_queue_decide", lLg.token, 1, "publish"),
  /Sem permissões|Associa um email/);

// claims no formato real do Supabase: provider garante Google e o
// doménio limita à escola (email_verified não é exigido — o GoTrue
// não o mapeia de forma consistente para contas Workspace)
const gClaims = (email) => ({
  app_metadata: { provider: "google" },
  user_metadata: { email, email_verified: true }
});

// user_set_email: prova de posse via sessão Supabase (auth.jwt)
await expectErr("user_set_email needs Google claims",
  () => rpc("user_set_email", lLg.token),
  /não confirmado/);
await expectErr("user_set_email rejects unconfirmed email provider",
  () => withClaims({ app_metadata: { provider: "email" },
    user_metadata: { email: "legacy@eclisboa.net", email_verified: false } },
    () => rpc("user_set_email", lLg.token)),
  /não confirmado/);
await expectErr("user_set_email rejects foreign domain",
  () => withClaims(gClaims("x@gmail.com"),
    () => rpc("user_set_email", lLg.token)),
  /@eclisboa\.net/);
// caso de produção: conta criada por email + caixa confirmada,
// depois ligada ao Google (provider mantém-se "email")
const se = await withClaims(
  { app_metadata: { provider: "email" },
    user_metadata: { email: "legacy@eclisboa.net", email_verified: true } },
  () => rpc("user_set_email", lLg.token));
check("user_set_email binds (confirmed email provider)",
  se.ok === true && se.email === "legacy@eclisboa.net", JSON.stringify(se));
await expectErr("user_set_email rejects duplicate",
  () => withClaims(gClaims("alice@eclisboa.net"),
    () => rpc("user_set_email", lLg.token)),
  /já existe/);

// depois de associar: tudo desbloqueado + login por email
const rOk = await rpc("rating_create", lLg.token, tLg, 4, 4, 4, "boa aula");
check("after bind rating works", !!rOk.id && !rOk.pending, JSON.stringify(rOk));
const lEmail = await rpc("login", "legacy@eclisboa.net", "senha1234");
check("login by email after bind", !!lEmail.token, JSON.stringify(lEmail));
const hint2 = await rpc("login", "legacy1", "senha1234");
check("username login blocked after bind",
  hint2 && hint2.error === "Esta conta já tem email — entra com o email.",
  JSON.stringify(hint2));

// ---------- login_google (claims via auth.jwt() stub) ----------

await expectErr("login_google wrong domain",
  () => withClaims(gClaims("x@gmail.com"),
    () => rpc("login_google")),
  /@eclisboa\.net/);
await expectErr("login_google missing claims",
  () => withClaims({}, () => rpc("login_google")),
  /não confirmado/);
await expectErr("login_google rejects unconfirmed email provider",
  () => withClaims({ app_metadata: { provider: "email" },
    user_metadata: { email: "goog@eclisboa.net", email_verified: false } },
    () => rpc("login_google")),
  /não confirmado/);

const gOk = await withClaims(gClaims("goog@eclisboa.net"),
  () => rpc("login_google"));
check("login_google creates account + session",
  !!(gOk.token && gOk.email === "goog@eclisboa.net" &&
     /^[a-z0-9_]{3,20}$/.test(gOk.username || "")),
  JSON.stringify({ token: !!gOk.token, email: gOk.email, username: gOk.username }));

const gOk2 = await withClaims(gClaims("goog@eclisboa.net"),
  () => rpc("login_google"));
check("login_google idempotent (same account)",
  gOk2.id === gOk.id && !!gOk2.token,
  JSON.stringify({ a: gOk.id, b: gOk2.id }));

// caso de produção: mesma conta, mas com provider "email" (criada por
// email e ligada ao Google) — login tem de continuar a funcionar
const gEmail = await withClaims(
  { app_metadata: { provider: "email" },
    user_metadata: { email: "goog@eclisboa.net", email_verified: true } },
  () => rpc("login_google"));
check("login_google accepts confirmed linked email account",
  gEmail.id === gOk.id && !!gEmail.token,
  JSON.stringify({ same: gEmail.id === gOk.id, token: !!gEmail.token }));

// google user pode logo usar o site (tem email)
const gPost = await rpc("forum_create", gOk.token, "Topico goog", "ola a todos");
check("google account can post", !!gPost.id, JSON.stringify(gPost));

// ---------- denúncias (reports) ----------

// conta sem email não reporta (need_email)
await db.query(
  "insert into private.site_users (username, pass_hash) " +
  "values ('nobody1', crypt('senha1234', gen_salt('bf')))");
const lNo = await rpc("login", "nobody1", "senha1234");
await expectErr("report blocked without email",
  () => rpc("report_create", lNo.token, "post", t1.id, "spam"),
  /Associa um email/);

await expectErr("report rejects bad target type",
  () => rpc("report_create", lp.token, "banana", t1.id, "spam"),
  /Tipo de denúncia inválido/);
await expectErr("report rejects bad reason",
  () => rpc("report_create", lp.token, "post", t1.id, "gostei"),
  /Motivo inválido/);
await expectErr("report rejects missing target",
  () => rpc("report_create", lp.token, "rating", 999999, "spam"),
  /Conteúdo inexistente/);
await expectErr("report rejects own content",
  () => rpc("report_create", laOk.token, "post", t1.id, "spam"),
  /próprio conteúdo/);

// ok + re-report atualiza motivo (mantém 1 aberta)
const rep1 = await rpc("report_create", lp.token, "post", t1.id, "spam");
check("report_create ok", rep1.ok === true, JSON.stringify(rep1));
await rpc("report_create", lp.token, "post", t1.id, "ofensas");
const repCnt = await db.query(
  "select count(*)::int n, max(reason) r from public.reports " +
  "where target_type = 'post' and target_id = $1 and resolved_at is null",
  [t1.id]);
check("re-report replaces (1 open, reason updated)",
  repCnt.rows[0].n === 1 && repCnt.rows[0].r === "ofensas",
  JSON.stringify(repCnt.rows[0]));

// moderador não apaga tópico do owner (mesma hierarquia do forum_delete)
const repRow = (await db.query(
  "select id from public.reports where target_type = 'post' " +
  "and target_id = $1 and resolved_at is null", [t1.id])).rows[0];
await expectErr("report delete respects hierarchy (owner topic)",
  () => rpc("report_decide", lb.token, repRow.id, "delete"),
  /utilizadores normais/);

// muted não reporta
await db.query(
  "update private.site_users set muted_until = now() + interval '1 hour' " +
  "where username = 'bobby'");
await expectErr("report blocked for muted user",
  () => rpc("report_create", lb.token, "rating", rOk.id, "spam"),
  /silenciado/);
await db.query(
  "update private.site_users set muted_until = null where username = 'bobby'");

// report_list: só mod; payload com reporter + conteúdo
await expectErr("report_list requires mod",
  () => rpc("report_list", lp.token), /Sem permissões/);
const rl = await rpc("report_list", lb.token);
const rlRow = (rl.rows || []).find(
  x => x.target_type === "post" && x.target_id === t1.id);
check("report_list open rows with detail",
  !!rlRow && rlRow.reporter === "plain1" && rlRow.reason === "ofensas" &&
    rlRow.post && rlRow.post.content === "conteudo editado",
  JSON.stringify(rlRow));

// close → audit + decisão única
const cl = await rpc("report_decide", lb.token, repRow.id, "close");
check("report close", cl.ok === true && cl.action === "close",
  JSON.stringify(cl));
const logCl = await rpc("mod_log_list", lb.token);
const clRow = (logCl.rows || []).find(r => r.action === "report_close");
check("mod_log has report_close by mod",
  !!clRow && clRow.actor === "bobby" && clRow.detail &&
    clRow.detail.reason === "ofensas", JSON.stringify(clRow));
await expectErr("report_decide rejects resolved",
  () => rpc("report_decide", lb.token, repRow.id, "close"),
  /já resolvida/);
await expectErr("report_decide requires mod",
  () => rpc("report_decide", lp.token, repRow.id, "close"),
  /Sem permissões/);

// delete de avaliação: apaga alvo e fecha TODAS as denúncias dele
await rpc("report_create", lp.token, "rating", rOk.id, "spam");
await rpc("report_create", lb.token, "rating", rOk.id, "outros");
const openRep = await rpc("report_list", lb.token);
const repRating = (openRep.rows || []).find(
  x => x.target_type === "rating" && x.target_id === rOk.id);
check("report_list rating row detail",
  !!repRating && repRating.rating && repRating.rating.teacher === "Leg" &&
    repRating.rating.author === "legacy1",
  JSON.stringify(repRating));
const del1 = await rpc("report_decide", lb.token, repRating.id, "delete");
check("report delete rating",
  del1.ok === true && del1.action === "delete", JSON.stringify(del1));
const gone1 = await db.query(
  "select count(*)::int n from public.ratings where id = $1", [rOk.id]);
check("reported rating deleted", gone1.rows[0].n === 0,
  JSON.stringify(gone1.rows[0]));
const openLeft = await db.query(
  "select count(*)::int n from public.reports " +
  "where target_type = 'rating' and target_id = $1 and resolved_at is null",
  [rOk.id]);
check("all reports on target resolved", openLeft.rows[0].n === 0,
  JSON.stringify(openLeft.rows[0]));
const logD = await rpc("mod_log_list", lb.token);
const delRow = (logD.rows || []).find(
  r => r.action === "rating_delete" && r.detail &&
    Number(r.detail.report) === Number(repRating.id));
check("mod_log rating_delete carries report",
  !!delRow && delRow.actor === "bobby" && delRow.detail.reason === "spam",
  JSON.stringify(delRow));

// delete de post de utilizador normal — moderador consegue
const tNew = await rpc("forum_create", lp.token, "Topico denuncia",
  "conteudo limpo");
await rpc("report_create", laOk.token, "post", tNew.id, "spam");
const open2 = await rpc("report_list", lb.token);
const repPost = (open2.rows || []).find(
  x => x.target_type === "post" && x.target_id === tNew.id);
const del2 = await rpc("report_decide", lb.token, repPost.id, "delete");
check("report delete normal post",
  del2.ok === true && del2.action === "delete", JSON.stringify(del2));
const gone2 = await db.query(
  "select count(*)::int n from public.forum_posts where id = $1",
  [tNew.id]);
check("reported post deleted", gone2.rows[0].n === 0,
  JSON.stringify(gone2.rows[0]));

// RLS: sem leitura pública
const repRls = await db.query(
  "select relrowsecurity rl from pg_class where oid = 'public.reports'::regclass");
check("reports RLS on", repRls.rows[0].rl === true,
  JSON.stringify(repRls.rows[0]));
const repPriv = await db.query(
  "select has_table_privilege('anon', 'public.reports', 'select') as ok");
check("anon cannot read reports", repPriv.rows[0].ok === false,
  JSON.stringify(repPriv.rows[0]));

// ---------- votos do fórum (Reddit-style) ----------

const v1r = await rpc("forum_vote", lb.token, t1.id, 1);
check("forum_vote up",
  v1r.score === 1 && v1r.mine === 1, JSON.stringify(v1r));
const v1b = await rpc("forum_vote", lb.token, t1.id, 1);
check("forum_vote toggle off",
  v1b.score === 0 && v1b.mine === 0, JSON.stringify(v1b));
const v1d = await rpc("forum_vote", lb.token, t1.id, -1);
check("forum_vote down",
  v1d.score === -1 && v1d.mine === -1, JSON.stringify(v1d));
const myv = await rpc("my_votes", lb.token);
check("my_votes returns map",
  myv && Number(myv[String(t1.id)]) === -1, JSON.stringify(myv));
await expectErr("forum_vote blocked without email",
  () => rpc("forum_vote", lNo.token, t1.id, 1),
  /Associa um email/);
await expectErr("forum_vote needs session",
  () => rpc("forum_vote", "token-invalido", t1.id, 1),
  /Sess.o inv/);

await db.end();
await ep.stop();

console.log(fails === 0 ? "ALL OK" : fails + " FAILURES");
process.exit(fails ? 1 : 0);
