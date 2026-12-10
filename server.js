var express = require("express");
var cors = require("cors");
var fs = require("fs");
var path = require("path");
var app = express();

app.use(cors());
app.use(express.json({ limit: "50mb" }));

// ── VARIÁVEIS DE AMBIENTE ──────────────────────────────────────
var MP_TOKEN   = process.env.MP_ACCESS_TOKEN;
// Chave PUBLICA do Mercado Pago. Diferente do token acima: ela e feita para
// ficar visivel no navegador — e com ela que o formulario de cartao na nossa
// tela manda o numero do cartao DIRETO para o Mercado Pago e recebe de volta
// um token descartavel. O numero do cartao nunca passa por este servidor.
var MP_PUBLIC_KEY = process.env.MP_PUBLIC_KEY || "";
var BASE_URL   = process.env.BASE_URL || "https://doutor-cafe-production.up.railway.app";
var DB_URL     = process.env.DATABASE_URL;
var KEY        = process.env.ANTHROPIC_API_KEY;
var ADMIN_SENHA = process.env.ADMIN_SENHA; // NUNCA hardcode: defina no Railway
if (!ADMIN_SENHA) console.warn("⚠️ ADMIN_SENHA não definida — endpoints /usuarios e /custo-api ficarão bloqueados por segurança.");

// Autorização dos endpoints administrativos. Sem ADMIN_SENHA configurada,
// bloqueia por padrão (fail-closed) em vez de aceitar uma senha fixa conhecida.
function adminAutorizado(req) {
  return !!ADMIN_SENHA && req.query.senha === ADMIN_SENHA;
}

// ── POSTGRESQL ─────────────────────────────────────────────────
var Pool = null;
var pool = null;

if (DB_URL) {
  try {
    Pool = require("pg").Pool;
    pool = new Pool({
      connectionString: DB_URL,
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    console.log("✅ PostgreSQL conectado");
  } catch(e) {
    console.warn("⚠️ pg não instalado — usando memória:", e.message);
  }
} else {
  console.warn("⚠️ DATABASE_URL não definida — usando memória");
}

var usuariosMemoria = {};

// ── VALIDAÇÃO CPF ─────────────────────────────────────────────
function validarCPF(cpf) {
  cpf = cpf.replace(/[^0-9]/g, "");
  if (cpf.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(cpf)) return false;
  var soma = 0;
  for (var i = 0; i < 9; i++) soma += parseInt(cpf[i]) * (10 - i);
  var dig1 = 11 - (soma % 11);
  if (dig1 >= 10) dig1 = 0;
  if (dig1 !== parseInt(cpf[9])) return false;
  soma = 0;
  for (var i = 0; i < 10; i++) soma += parseInt(cpf[i]) * (11 - i);
  var dig2 = 11 - (soma % 11);
  if (dig2 >= 10) dig2 = 0;
  if (dig2 !== parseInt(cpf[10])) return false;
  return true;
}

// ── LIMITES DE ANÁLISES ───────────────────────────────────────
// ── LIMITE GRATUITO ──────────────────────────────────────────────
// Reduzido de 15 para 6 em 19/08/2026 e ajustado para 10 em 05/09/2026. O motivo NAO e custo: com
// qwen3.7-flash uma analise completa (diagnostico + plano de acao) sai a
// ~R$0,0026, entao 15 analises custam ~R$0,04 por usuario e 10 custam
// ~R$0,033 — a "economia" e de 2 centavos por usuario. O objetivo real e
// conversao: encurtar o caminho ate o produtor decidir assinar.
//
// Configuravel por variavel de ambiente para permitir ajustar o numero sem
// alterar codigo e sem redeploy do arquivo — util para testar 5, 6, 8 e
// medir qual converte melhor. Se ANALISES_GRATIS nao estiver definida ou
// vier invalida, cai no default 6.
var ANALISES_GRATIS = parseInt(process.env.ANALISES_GRATIS, 10);
if (!Number.isInteger(ANALISES_GRATIS) || ANALISES_GRATIS < 1) ANALISES_GRATIS = 10;

var LIMITES = {
  gratuito: ANALISES_GRATIS,
  basico:   150,
  pro:      300,
  premium:  500,
  admin:    999999
};

// ── LIMITE SEPARADO PARA VIDEO (custa ~2x uma foto: 4 frames analisados) ──
var VIDEO_LIMITES = {
  gratuito: 2,
  basico:   10,
  pro:      25,
  premium:  50,
  admin:    999999
};

function mesAtual() {
  var agora = new Date();
  return agora.getFullYear() + "-" + String(agora.getMonth() + 1).padStart(2, "0");
}

// ── PLANO VENCIDO CONTA COMO GRATUITO ────────────────────────────
// Fonte de verdade unica para "qual plano vale AGORA". Sem isso, o plano
// gravado no banco valia para sempre. Um plano sem data de expiracao
// (admin, ativacao manual, conta antiga anterior a esta coluna) continua
// valendo normalmente — so expira quem tem data e ja passou dela.
function planoVigente(u) {
  if (!u) return "gratuito";
  var plano = u.plano || "gratuito";
  if (plano === "gratuito" || plano === "admin") return plano;
  var exp = u.plano_expira_em || u.planoExpiraEm || null;
  if (!exp) return plano;                       // sem data: mantem (ativacao manual)
  var t = new Date(exp).getTime();
  if (isNaN(t)) return plano;                   // data ilegivel: nao pune o usuario
  // Tolerancia de 3 dias: a Google tem periodo de carencia quando o cartao
  // falha, e o RTDN de renovacao as vezes chega algumas horas depois do
  // vencimento. Derrubar no segundo exato tiraria acesso de quem esta em dia.
  if (Date.now() > t + (3 * 24 * 60 * 60 * 1000)) return "gratuito";
  return plano;
}

function analisesRestantes(u) {
  var plano = planoVigente(u);
  // Fallback usa LIMITES.gratuito (nao mais o hardcode 15) para nao
  // divergir do limite real quando o plano vier desconhecido/nulo.
  var limite = LIMITES[plano] || LIMITES.gratuito;
  var usadas = u.analises_usadas || u.analisesUsadas || 0;
  if (plano === "gratuito") {
    return Math.max(0, limite - usadas);
  } else {
    var mesReset = u.mes_reset || u.mesReset || "";
    if (mesReset !== mesAtual()) return limite;
    return Math.max(0, limite - usadas);
  }
}

// ── VERIFICACAO DE LIMITE (fail-closed) ──────────────────────────
// CORRECAO 24/08/2026 — BUG DE ANALISES ILIMITADAS.
//
// O padrao antigo espalhado pelos endpoints era:
//     var u = await dbGetUser(userId);
//     if (u && analisesRestantes(u) <= 0) { bloqueia }
//
// O "u &&" fazia com que um userId AUSENTE da tabela usuarios passasse
// direto: dbGetUser devolvia null, a condicao curto-circuitava, e o
// bloqueio nunca acontecia. Pior: dbIncrementarAnalise so faz UPDATE
// (nao INSERT), entao o contador desse usuario tambem nunca subia — ele
// tinha analises infinitas, para sempre e de graca.
//
// A evidencia disso aparecia nos logs do Railway como:
//   dbSalvarAnalise: insert or update on table "analises" violates
//   foreign key constraint "analises_user_id_fkey"
// ou seja, uma analise sendo gravada para um user_id que nao existe em
// usuarios — exatamente o caso que escapava do bloqueio.
//
// Esta funcao inverte a logica para fail-CLOSED: na duvida, bloqueia.
// Retorna null quando pode prosseguir, ou um objeto de erro para o
// endpoint devolver.
async function bloquearSeSemAnalises(userId) {
  // ── "anonimo" ERA PASSE LIVRE (corrigido 20/09/2026) ──────────
  // O comentario que estava aqui garantia que esse caminho "nao chega ao
  // modelo nos endpoints que contam analise". Nao era verdade: /diagnostico,
  // /diagnostico-json e /diagnostico-video pulavam a checagem inteira quando
  // o userId era "anonimo", e seguiam direto para o modelo.
  //
  // Como "anonimo" e o valor PADRAO quando o campo userId nao vem no corpo
  // (req.body.userId||"anonimo"), bastava chamar a API sem userId nenhum para
  // ter analises ilimitadas — sem conta, sem cadastro e sem limite. O unico
  // freio era um rate limit de 10 por minuto compartilhado por todos os
  // "anonimos" ao mesmo tempo, o que ainda da milhares de analises por dia
  // saindo da nossa conta da Alibaba.
  //
  // O app nunca manda "anonimo": ele gera um userId proprio na primeira
  // abertura, e o cadastro e obrigatorio antes de analisar. Fechar essa porta
  // nao tira nada de nenhum usuario real.
  if (!userId || userId === "anonimo") {
    return { status:401, corpo:{
      erro: "Faca o cadastro no app para analisar.",
      precisaCadastro: true, semAnalises: true
    }};
  }

  var u = await dbGetUser(userId);

  // Usuario desconhecido: ANTES passava direto (o bug). Agora bloqueia e
  // pede cadastro, que e o unico caminho que cria a linha em usuarios.
  if (!u) {
    return { status:404, corpo:{
      erro: "Conta nao encontrada. Faca o cadastro para continuar usando o app.",
      precisaCadastro: true, semAnalises: true
    }};
  }

  if (analisesRestantes(u) <= 0) {
    return { status:403, corpo:{
      erro: "Limite de analises atingido.", semAnalises: true, analisesRestantes: 0
    }};
  }
  return null;
}

function videosRestantes(u) {
  // usa o plano VIGENTE (respeita expiracao), nao o gravado cru
  var plano = planoVigente(u);
  var limite = VIDEO_LIMITES[plano] || 2;
  var usados = u.videos_usados || u.videosUsados || 0;
  if (plano === "gratuito") {
    return Math.max(0, limite - usados);
  } else {
    var mesReset = u.mes_reset || u.mesReset || "";
    if (mesReset !== mesAtual()) return limite;
    return Math.max(0, limite - usados);
  }
}

// ── INICIALIZAR TABELAS ────────────────────────────────────────
async function initDB() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS usuarios (
        user_id       TEXT PRIMARY KEY,
        cpf           TEXT,
        celular       TEXT,
        nome          TEXT,
        pin           TEXT,
        email         TEXT,
        regiao        TEXT,
        foto_perfil   TEXT,
        plano         TEXT DEFAULT 'gratuito',
        plano_id      TEXT,
        analises_usadas INTEGER DEFAULT 0,
        videos_usados INTEGER DEFAULT 0,
        mes_reset     TEXT DEFAULT '',
        criado_em     TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS foto_perfil TEXT;
      CREATE INDEX IF NOT EXISTS idx_usuarios_celular ON usuarios(celular);
      CREATE INDEX IF NOT EXISTS idx_usuarios_cpf ON usuarios(cpf);

      CREATE TABLE IF NOT EXISTS analises (
        id           SERIAL PRIMARY KEY,
        user_id      TEXT REFERENCES usuarios(user_id) ON DELETE CASCADE,
        talhao_id    TEXT,
        diagnosticos JSONB,
        foto_thumb   TEXT,
        regiao       TEXT,
        criado_em    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_analises_user ON analises(user_id);
      CREATE INDEX IF NOT EXISTS idx_analises_talhao ON analises(talhao_id);

      CREATE TABLE IF NOT EXISTS uso_api (
        id                    SERIAL PRIMARY KEY,
        user_id               TEXT,
        tipo                  TEXT,
        modelo                TEXT,
        regiao                TEXT,
        input_tokens          INTEGER,
        output_tokens         INTEGER,
        cache_creation_tokens INTEGER,
        cache_read_tokens     INTEGER,
        custo_usd_est         NUMERIC(10,6),
        criado_em             TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_uso_api_user ON uso_api(user_id);
      CREATE INDEX IF NOT EXISTS idx_uso_api_criado ON uso_api(criado_em);

      CREATE TABLE IF NOT EXISTS talhoes (
        id            TEXT PRIMARY KEY,
        user_id       TEXT REFERENCES usuarios(user_id) ON DELETE CASCADE,
        nome          TEXT,
        variedade     TEXT,
        idade         INTEGER,
        area          NUMERIC,
        analises      JSONB DEFAULT '[]',
        criado_em     TIMESTAMPTZ DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_talhoes_user ON talhoes(user_id);

      CREATE TABLE IF NOT EXISTS pagamentos (
        id        TEXT PRIMARY KEY,
        user_id   TEXT,
        plano_id  TEXT,
        status    TEXT,
        valor     NUMERIC,
        criado_em TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS mes_reset TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS videos_usados INTEGER DEFAULT 0`);
    // ── EXPIRACAO DO PLANO (18/09/2026) ──────────────────────────
    // Ate aqui o plano do usuario NAO TINHA DATA DE FIM em lugar nenhum.
    // Quem assinava virava "basico"/"pro"/"premium" no banco e continuava
    // assim para sempre; a unica coisa capaz de rebaixar era chegar um
    // webhook RTDN da Google. Se esse webhook se perdesse (Pub/Sub mal
    // configurado, servidor fora do ar no minuto da entrega, token ausente
    // da tabela pagamentos), o plano pago virava vitalicio e ninguem
    // descobria — nao ha erro, nao ha log, o usuario so continua usando.
    //
    // Agora guardamos o expiryTime que a propria Play API devolve, e ele
    // funciona como REDE DE SEGURANCA: mesmo sem nenhum webhook, o plano
    // cai sozinho no dia em que a assinatura realmente vence.
    await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS plano_expira_em TIMESTAMPTZ`);
    // De onde veio o plano vigente: play, mp_assinatura, pix ou admin. So o
    // PIX nao renova sozinho — e o app precisa saber disso para avisar o
    // produtor antes de vencer, em vez de deixar o plano cair sem aviso.
    await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS plano_origem TEXT`);
    // origem distingue de quem e cada linha de pagamento: Google Play,
    // assinatura do Mercado Pago ou PIX. A reconciliacao de pendentes so
    // pode mexer nas do Mercado Pago — consultar um purchaseToken do Google
    // na API do MP nao faria sentido nenhum.
    await pool.query(`ALTER TABLE pagamentos ADD COLUMN IF NOT EXISTS origem TEXT`);
    // Trava contra colisao de PIN (30/07/2026) — impede duas contas com o
    // mesmo PIN, que causava login sempre cair na conta errada (LIMIT 1 sem
    // ORDER BY pegava qualquer uma das duplicadas). Indice PARCIAL (so pin
    // nao-vazio) porque muitas contas antigas tem pin='' e isso e permitido
    // continuar existindo em varias linhas — so pin PREENCHIDO precisa ser
    // unico. Em try/catch proprio: se ainda houver duplicata de pin != ''
    // no banco quando isso rodar, a criacao falha silenciosamente (so loga)
    // sem derrubar o resto da inicializacao — resolve a duplicata primeiro
    // via /admin/resolver-colisao-pin, depois reinicia o servico pra essa
    // trava pegar de vez.
    try {
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_usuarios_pin_unico ON usuarios (pin) WHERE pin <> ''`);
    } catch(ePin) {
      console.warn("⚠️ Nao foi possivel criar indice unico de PIN (provavelmente ainda ha duplicatas): " + ePin.message);
    }
    // Laudo guardado pela impressao digital da foto — ver "CONFIABILIDADE
    // DO DIAGNOSTICO" (08/12/2026). Mesma foto -> mesmo laudo.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cache_laudo (
        chave     TEXT PRIMARY KEY,
        valor     JSONB,
        criado_em TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cache_preco_cafe (
        id          INTEGER PRIMARY KEY DEFAULT 1,
        dados       JSONB,
        atualizado_em TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── ÍNDICES EXTRAS (performance ao escalar) ────────────────
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_usuarios_pin    ON usuarios(pin)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_analises_criado ON analises(user_id, criado_em DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pagamentos_user ON pagamentos(user_id)`);

    console.log("✅ Tabelas PostgreSQL inicializadas");
  } catch(e) {
    console.error("❌ Erro ao inicializar tabelas:", e.message);
  }
}

// ── HELPERS DB ────────────────────────────────────────────────
async function dbGetUser(userId) {
  if (pool) {
    try {
      var r = await pool.query("SELECT * FROM usuarios WHERE user_id=$1", [userId]);
      return r.rows[0] || null;
    } catch(e) { console.error("dbGetUser:", e.message); }
  }
  return usuariosMemoria[userId] || null;
}

async function dbGetUserByCelular(celular) {
  var cel = celular.replace(/[^0-9]/g,"");
  if (pool) {
    try {
      var r = await pool.query("SELECT * FROM usuarios WHERE REGEXP_REPLACE(celular,'[^0-9]','','g')=$1", [cel]);
      return r.rows[0] || null;
    } catch(e) {
      try {
        var r2 = await pool.query("SELECT * FROM usuarios WHERE celular=$1", [cel]);
        return r2.rows[0] || null;
      } catch(e2) { console.error("dbGetUserByCelular:", e2.message); }
    }
  }
  return Object.values(usuariosMemoria).find(function(u){ return (u.celular||"").replace(/[^0-9]/g,"")===cel; }) || null;
}

async function dbGetUserByCPF(cpf) {
  var c = cpf.replace(/[^0-9]/g,"");
  if (pool) {
    try {
      var r = await pool.query("SELECT * FROM usuarios WHERE REGEXP_REPLACE(cpf,'[^0-9]','','g')=$1", [c]);
      return r.rows[0] || null;
    } catch(e) {
      try {
        var r2 = await pool.query("SELECT * FROM usuarios WHERE cpf=$1", [c]);
        return r2.rows[0] || null;
      } catch(e2) { console.error("dbGetUserByCPF:", e2.message); }
    }
  }
  return Object.values(usuariosMemoria).find(function(u){ return (u.cpf||"").replace(/[^0-9]/g,"")===c; }) || null;
}

// ── NOVO: buscar usuário apenas pelo PIN ──────────────────────
async function dbGetUserByPin(pin) {
  if (pool) {
    try {
      var r = await pool.query("SELECT * FROM usuarios WHERE pin=$1 LIMIT 1", [pin]);
      return r.rows[0] || null;
    } catch(e) { console.error("dbGetUserByPin:", e.message); }
  }
  return Object.values(usuariosMemoria).find(function(u){ return u.pin === pin; }) || null;
}

// ── DIAGNOSTICO: colisao de PIN (30/07/2026, temporario) ─────────
// Investigando bug de login: PIN sempre retorna a mesma conta errada,
// mesmo depois de sair e entrar de novo. Suspeita: dbGetUserByPin usa
// "LIMIT 1" sem ORDER BY — se duas contas tiverem o mesmo PIN, a busca
// sempre pega a mesma linha (nao necessariamente a certa), de forma
// consistente. Esse endpoint so LE dados, nao muda nada, e nao expõe
// nada alem do necessario pra confirmar a colisao.
app.get("/admin/checar-pin/:pin", async function(req, res) {
  if (!adminAutorizado(req)) return res.status(403).json({ erro:"Nao autorizado." });
  var pin = (req.params.pin||"").replace(/[^0-9]/g,"");
  if (!pool) return res.json({ erro:"Sem banco Postgres configurado (rodando em memoria)." });
  try {
    var r = await pool.query(
      "SELECT user_id, nome, celular, plano, analises_usadas, criado_em FROM usuarios WHERE pin=$1 ORDER BY criado_em ASC",
      [pin]
    );
    res.json({ pin: pin, total_contas_com_esse_pin: r.rows.length, contas: r.rows });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

// Resolve colisao de PIN: mantem o PIN so na conta indicada (manterUserId),
// apaga o PIN (deixa em branco) das outras que tinham o mesmo PIN. Nao
// apaga a conta em si, nem historico, nem plano — so o campo pin, pra
// ela parar de ser encontrada por esse PIN especifico. O dono dela ainda
// pode logar por celular/CPF se precisar recuperar essa conta depois.
// Versao GET do endpoint acima, so pra ser acionavel colando um link
// direto no navegador do celular (sem precisar de DevTools/Console).
// Mesma logica, mesma protecao por senha.
app.get("/admin/resolver-colisao-pin", async function(req, res) {
  if (!adminAutorizado(req)) return res.status(403).json({ erro:"Nao autorizado." });
  var pin = (req.query.pin||"").replace(/[^0-9]/g,"");
  var manterUserId = req.query.manterUserId;
  if (!pin || !manterUserId) return res.status(400).json({ erro:"Informe pin e manterUserId na URL (?pin=...&manterUserId=...)." });
  if (!pool) return res.json({ erro:"Sem banco Postgres configurado." });
  try {
    var afetados = await pool.query(
      "UPDATE usuarios SET pin='' WHERE pin=$1 AND user_id <> $2 RETURNING user_id, nome, celular",
      [pin, manterUserId]
    );
    res.json({ ok:true, pin_mantido_em: manterUserId, contas_com_pin_removido: afetados.rows });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.post("/admin/resolver-colisao-pin", async function(req, res) {
  if (!adminAutorizado(req)) return res.status(403).json({ erro:"Nao autorizado." });
  var pin = (req.body.pin||"").replace(/[^0-9]/g,"");
  var manterUserId = req.body.manterUserId;
  if (!pin || !manterUserId) return res.status(400).json({ erro:"Informe pin e manterUserId." });
  if (!pool) return res.json({ erro:"Sem banco Postgres configurado." });
  try {
    var afetados = await pool.query(
      "UPDATE usuarios SET pin='' WHERE pin=$1 AND user_id <> $2 RETURNING user_id, nome, celular",
      [pin, manterUserId]
    );
    res.json({ ok:true, pin_mantido_em: manterUserId, contas_com_pin_removido: afetados.rows });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

async function dbSaveUser(u) {
  if (pool) {
    try {
      await pool.query(`
        INSERT INTO usuarios (user_id,cpf,celular,nome,pin,email,regiao,foto_perfil,plano,analises_usadas,mes_reset)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (user_id) DO UPDATE SET
          cpf=EXCLUDED.cpf, celular=EXCLUDED.celular, nome=EXCLUDED.nome,
          pin=EXCLUDED.pin, email=EXCLUDED.email, regiao=EXCLUDED.regiao,
          foto_perfil=EXCLUDED.foto_perfil,
          plano=EXCLUDED.plano, analises_usadas=EXCLUDED.analises_usadas,
          mes_reset=EXCLUDED.mes_reset, atualizado_em=NOW()
      `, [u.userId||u.user_id, u.cpf||"", u.celular||"", u.nome||"",
          u.pin||"", u.email||"", u.regiao||"", u.fotoPerfil||u.foto_perfil||"",
          u.plano||"gratuito", u.analisesUsadas||0, u.mesReset||""]);
      return true;
    } catch(e) { console.error("dbSaveUser:", e.message); }
  }
  usuariosMemoria[u.userId||u.user_id] = u;
  return true;
}

async function dbIncrementarAnalise(userId) {
  var mes = mesAtual();
  if (pool) {
    try {
      var r = await pool.query("SELECT plano, mes_reset FROM usuarios WHERE user_id=$1", [userId]);
      if (r.rows.length > 0) {
        var u = r.rows[0];
        var plano = planoVigente(u);
        var mesReset = u.mes_reset || "";
        if (plano !== "gratuito" && mesReset !== mes) {
          await pool.query(
            "UPDATE usuarios SET analises_usadas=1, mes_reset=$2, atualizado_em=NOW() WHERE user_id=$1",
            [userId, mes]
          );
        } else {
          await pool.query(
            "UPDATE usuarios SET analises_usadas=analises_usadas+1, mes_reset=$2, atualizado_em=NOW() WHERE user_id=$1",
            [userId, plano === "gratuito" ? mesReset : mes]
          );
        }
      }
      return true;
    } catch(e) { console.error("dbIncrementarAnalise:", e.message); }
  }
  if (usuariosMemoria[userId]) {
    var u = usuariosMemoria[userId];
    var plano = planoVigente(u);
    if (plano !== "gratuito" && (u.mesReset||"") !== mes) {
      u.analisesUsadas = 1; u.mesReset = mes;
    } else {
      u.analisesUsadas = (u.analisesUsadas||0) + 1;
      if (plano !== "gratuito") u.mesReset = mes;
    }
  }
  return true;
}

// ── INCREMENTAR CONTADOR DE VIDEO (sub-limite dentro do limite total) ──
// IMPORTANTE: chamar SEMPRE depois de dbIncrementarAnalise() na mesma analise de
// video, para que o reset mensal (mes_reset) ja tenha sido aplicado e o contador
// de video nao fique "preso" a um mes anterior.
async function dbIncrementarVideo(userId) {
  var mes = mesAtual();
  if (pool) {
    try {
      var r = await pool.query("SELECT plano, mes_reset, videos_usados FROM usuarios WHERE user_id=$1", [userId]);
      if (r.rows.length > 0) {
        var u = r.rows[0];
        var plano = planoVigente(u);
        var mesReset = u.mes_reset || "";
        if (plano !== "gratuito" && mesReset !== mes) {
          await pool.query(
            "UPDATE usuarios SET videos_usados=1, mes_reset=$2, atualizado_em=NOW() WHERE user_id=$1",
            [userId, mes]
          );
        } else {
          await pool.query(
            "UPDATE usuarios SET videos_usados=videos_usados+1, atualizado_em=NOW() WHERE user_id=$1",
            [userId]
          );
        }
      }
      return true;
    } catch(e) { console.error("dbIncrementarVideo:", e.message); }
  }
  if (usuariosMemoria[userId]) {
    var u = usuariosMemoria[userId];
    var plano = planoVigente(u);
    if (plano !== "gratuito" && (u.mesReset||"") !== mes) {
      u.videosUsados = 1; u.mesReset = mes;
    } else {
      u.videosUsados = (u.videosUsados||0) + 1;
    }
  }
  return true;
}

// ══════════════════════════════════════════════════════════════════
// GOOGLE PLAY BILLING — verificacao de compra e RTDN (28/07/2026)
// ══════════════════════════════════════════════════════════════════
// Substitui o Mercado Pago no fluxo de assinatura DENTRO do app Android,
// exigido pela politica do Google Play (fluxos de pagamento dentro do
// app precisam usar o sistema de cobranca do Google Play no Brasil ate
// a flexibilizacao chegar por aqui, prevista so pra 2027).
//
// SETUP NECESSARIO NO GOOGLE CLOUD / PLAY CONSOLE (fazer uma vez, fora
// do codigo):
//   1. No Google Cloud Console, habilitar a "Android Publisher API" no
//      mesmo projeto vinculado ao Play Console.
//   2. Criar uma Service Account nesse projeto GCP, gerar uma chave JSON.
//   3. No Play Console → Configuracoes → Acesso a API, vincular essa
//      service account e dar a ela permissao "Ver dados financeiros" e
//      "Gerenciar pedidos e assinaturas" (Financial data + Orders).
//   4. Colar o CONTEUDO INTEIRO do arquivo JSON da chave como uma unica
//      variavel de ambiente no Railway: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
//   5. No Play Console → Monetizacao → Notificacoes em tempo real,
//      configurar um topico do Google Cloud Pub/Sub e apontar a
//      assinatura push desse topico para:
//      https://doutor-cafe-production.up.railway.app/webhook-play-rtdn
//
// Pacote Android: app.doutorcafe.diagnostico (confirmar se nao mudou)
var PACKAGE_NAME_ANDROID = "app.doutorcafe.diagnostico";

function base64urlSemPadding(buf) {
  return buf.toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

// Troca a chave da service account por um access token OAuth2 valido
// por 1h. Implementado so com o modulo nativo 'crypto' do Node, sem
// depender de instalar a lib 'googleapis' (evita risco de dependencia
// faltando no deploy).
var _googlePlayTokenCache = { token:null, expira:0 };
async function getGooglePlayAccessToken() {
  if (_googlePlayTokenCache.token && Date.now() < _googlePlayTokenCache.expira) {
    return _googlePlayTokenCache.token;
  }
  var credJson = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!credJson) throw new Error("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON nao configurada no Railway.");
  var cred = JSON.parse(credJson);
  var crypto = require('crypto');
  var agora = Math.floor(Date.now()/1000);
  var header = { alg:"RS256", typ:"JWT" };
  var claim = {
    iss: cred.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
    exp: agora + 3600,
    iat: agora
  };
  var naoAssinado = base64urlSemPadding(Buffer.from(JSON.stringify(header))) + "." + base64urlSemPadding(Buffer.from(JSON.stringify(claim)));
  var assinador = crypto.createSign("RSA-SHA256");
  assinador.update(naoAssinado);
  assinador.end();
  var assinatura = base64urlSemPadding(assinador.sign(cred.private_key));
  var jwt = naoAssinado + "." + assinatura;

  var r = await fetch("https://oauth2.googleapis.com/token", {
    method:"POST",
    headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:"grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + encodeURIComponent(jwt)
  });
  var data = await r.json();
  if (!data.access_token) throw new Error("Falha ao obter token OAuth2 do Google: " + JSON.stringify(data));
  _googlePlayTokenCache = { token: data.access_token, expira: Date.now() + (data.expires_in||3500)*1000 };
  return data.access_token;
}

// Consulta o estado real de uma assinatura na Google Play Developer API
// (subscriptionsv2, a versao atual recomendada — a antiga 'subscriptions'
// esta em descontinuacao).
async function consultarAssinaturaPlay(purchaseToken) {
  var accessToken = await getGooglePlayAccessToken();
  var url = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/"
    + PACKAGE_NAME_ANDROID + "/purchases/subscriptionsv2/tokens/" + encodeURIComponent(purchaseToken);
  var r = await fetch(url, { headers:{ "Authorization":"Bearer "+accessToken } });
  var data = await r.json();
  if (data.error) throw new Error("Erro na Play Developer API: " + JSON.stringify(data.error));
  return data;
}

// Confirma (acknowledge) a compra — OBRIGATORIO fazer isso em ate 3 dias
// depois da compra, senao o Google reembolsa automaticamente o usuario.
// Usa o endpoint da API v3 'subscriptions' (nao subscriptionsv2) que e
// onde o acknowledge realmente vive por enquanto.
async function confirmarCompraPlay(productId, purchaseToken) {
  var accessToken = await getGooglePlayAccessToken();
  var url = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/"
    + PACKAGE_NAME_ANDROID + "/purchases/subscriptions/" + encodeURIComponent(productId)
    + "/tokens/" + encodeURIComponent(purchaseToken) + ":acknowledge";
  var r = await fetch(url, { method:"POST", headers:{ "Authorization":"Bearer "+accessToken, "Content-Type":"application/json" }, body:"{}" });
  if (!r.ok) { var t=await r.text(); console.error("Falha ao confirmar compra Play (pode ja estar confirmada):", t); }
}

// Ativa o plano no banco a partir do estado retornado pela Play API.
// basePlanId precisa bater com uma chave de PLANOS (ex: "basico_mensal").
async function ativarPlanoPelaPlay(userId, basePlanId, purchaseToken, valor, expiraEm) {
  var tipo = basePlanId.indexOf("premium")>-1?"premium":basePlanId.indexOf("pro")>-1?"pro":"basico";
  await dbAtualizarPlano(userId, tipo, basePlanId, expiraEm, "play");
  if (pool) {
    // DO UPDATE (e nao DO NOTHING) para o token passar a apontar para o dono
    // atual. Com DO NOTHING, depois de uma troca de aparelho o registro
    // continuaria apontando para a conta antiga, e o webhook de renovacao
    // renovaria o plano da conta errada — o produtor pagaria e o plano
    // cairia numa conta que ele nao usa mais.
    await pool.query(
      "INSERT INTO pagamentos (id,user_id,plano_id,status,valor) VALUES ($1,$2,$3,$4,$5) " +
      "ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id, plano_id=EXCLUDED.plano_id, status=EXCLUDED.status",
      [purchaseToken.substring(0,120), userId, basePlanId, "approved", valor||0]
    );
  }
  console.log("✅ [Play Billing] Plano", tipo, "ativado para", userId, "| vence em:", expiraEm||"(sem data)");
  return tipo;
}

// Mapa reverso do SKU (Play Console) pro tipo interno de plano. Usado pra
// nunca precisar confiar no que o app manda no corpo da requisicao — o
// unico dado confiavel eh o que a propria Play API devolve pro purchaseToken.
var PRODUCT_ID_PARA_TIPO = { plano_basico:"basico", plano_pro:"pro", plano_premium:"premium" };

// Processa um purchaseToken: valida na Play API, deriva o plano real (a
// partir do lineItems confirmado, nunca do que o app alega), ativa e
// confirma. Usado tanto pelo fluxo de compra "quente" (/verificar-compra-play)
// quanto pela reconciliacao de compras pendentes no boot do app
// (/reconciliar-compras-play) — uma unica fonte de verdade pras duas rotas.
// ── CICLO A PARTIR DO ID DO PLANO BASE (13/10/2026) ──────────────
// O codigo esperava que o plano base no Play Console se chamasse exatamente
// "mensal". Os que existem de verdade sao "basico-mensal", "pro-mensal" e
// "premim-mensal" (com o erro de digitacao) — e o Google NAO deixa renomear
// o ID de um plano base depois de criado. Resultado: o servidor montava
// "basico_basico-mensal", nao achava em PLANOS, e o plano nunca ativava.
// Agora o ciclo e lido pelo que o ID contem. Nome desconhecido continua
// sendo recusado: melhor nao ativar do que ativar o ciclo errado.
function cicloDoPlanoBasePlay(id) {
  var t = String(id || "").toLowerCase();
  if (/anual|annual|yearly|year|ano/.test(t)) return "anual";
  if (/mensal|monthly|month|mes/.test(t)) return "mensal";
  return null;
}
// Ativa ou em periodo de tolerancia: nos dois o Google manda manter o acesso.
// ("During a grace period, the user should still have access" — doc oficial.)
function assinaturaPlayDaAcesso(estado) {
  return estado === "SUBSCRIPTION_STATE_ACTIVE" || estado === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
}

// Durante a tolerancia o Google empurra o expiryTime para a frente todo dia.
// Se isso passasse por dbAtualizarPlano, cada empurrao contaria como mes novo
// e zeraria as analises usadas. Aqui so a data anda; a cota fica como esta.
async function estenderNaToleranciaPlay(userId, basePlanId, purchaseToken, expiraEm) {
  var u = await dbGetUser(userId);
  var tipo = basePlanId.indexOf("premium")>-1?"premium":basePlanId.indexOf("pro")>-1?"pro":"basico";
  if (!u || planoVigente(u) !== tipo || !pool) {
    // Ainda nao tem o plano nesta conta (ex.: celular novo): ativa por inteiro.
    return ativarPlanoPelaPlay(userId, basePlanId, purchaseToken, (PLANOS[basePlanId]||{}).valor, expiraEm);
  }
  await pool.query(
    "UPDATE usuarios SET plano_expira_em=$2, atualizado_em=NOW() WHERE user_id=$1 AND (plano_expira_em IS NULL OR plano_expira_em < $2)",
    [userId, new Date(expiraEm)]
  );
  console.log("⏳ [Play Billing] Em tolerancia (pagamento falhou, Google tentando de novo):", userId, "| acesso ate", expiraEm);
  return tipo;
}

async function processarCompraPlay(userId, purchaseToken) {
  var dadosCompra = await consultarAssinaturaPlay(purchaseToken);
  var estado = dadosCompra.subscriptionState;
  if (!assinaturaPlayDaAcesso(estado)) {
    return { ok:false, erro:"Assinatura nao esta ativa segundo a Google Play.", estado: estado };
  }
  var item = dadosCompra.lineItems && dadosCompra.lineItems[0];
  if (!item || !item.productId) {
    return { ok:false, erro:"Resposta da Play API sem lineItems — nao foi possivel identificar o produto comprado." };
  }
  var tipo = PRODUCT_ID_PARA_TIPO[item.productId];
  if (!tipo) {
    return { ok:false, erro:"productId retornado pela Play API nao reconhecido: "+item.productId };
  }
  var idPlanoBase = (item.offerDetails && item.offerDetails.basePlanId) || "";
  var cicloReal = cicloDoPlanoBasePlay(idPlanoBase);
  if (!cicloReal) {
    console.error("⚠️ [Play Billing] Plano base com nome que nao diz o ciclo:", idPlanoBase, "— compra NAO ativada para", userId);
    return { ok:false, erro:"Plano base '"+idPlanoBase+"' sem ciclo reconhecivel (o ID precisa conter 'mensal' ou 'anual')." };
  }
  var basePlanId = tipo + "_" + cicloReal;
  var plano = PLANOS[basePlanId];
  if (!plano) {
    return { ok:false, erro:"Plano nao encontrado em PLANOS: "+basePlanId };
  }
  // ── UMA ASSINATURA, UMA CONTA POR VEZ (20/09/2026) ────────────
  // Nada ligava o purchaseToken a um userId. O app manda os dois no corpo da
  // requisicao, e o servidor aceitava qualquer combinacao. Na pratica: quem
  // assinasse uma vez podia passar o token adiante e ativar o plano em
  // quantas contas quisesse — cada uma com a sua cota cheia, todas custando
  // analises de verdade na nossa conta da Alibaba.
  //
  // A correcao NAO e recusar, e TRANSFERIR. Recusar quebraria um caso comum
  // e legitimo: o produtor troca de celular, ou limpa os dados do app, ganha
  // um userId novo e reconcilia a compra que e dele. Se recusassemos, ele
  // perderia o plano que pagou — exatamente o defeito que esta auditoria
  // existe para eliminar.
  //
  // Transferindo, os dois casos se resolvem sozinhos: o dono legitimo leva a
  // assinatura para o aparelho novo, e o compartilhamento deixa de compensar,
  // porque a assinatura sai de quem passou o token. Ela vive em uma conta por
  // vez, que e o que uma assinatura individual deve ser.
  if (pool) {
    try {
      var rDono = await pool.query(
        "SELECT user_id FROM pagamentos WHERE id=$1 ORDER BY criado_em DESC LIMIT 1",
        [purchaseToken.substring(0,120)]
      );
      var donoAntigo = rDono.rows[0] && rDono.rows[0].user_id;
      if (donoAntigo && donoAntigo !== userId) {
        await pool.query(
          "UPDATE usuarios SET plano='gratuito', plano_id=NULL, plano_expira_em=NULL, atualizado_em=NOW() WHERE user_id=$1",
          [donoAntigo]
        );
        console.log("↔️ [Play Billing] Assinatura transferida de", donoAntigo, "para", userId, "(mesmo purchaseToken)");
      }
    } catch(eTr) {
      console.error("Nao consegui verificar o dono anterior do token:", eTr.message);
    }
  }

  // expiryTime vem no lineItem confirmado pela propria Google — e a data em
  // que o acesso realmente termina se nao houver renovacao. Guardar isso e o
  // que impede um plano pago virar vitalicio quando um webhook se perde.
  var expiraEm = item.expiryTime || dadosCompra.expiryTime || null;
  var tipoAtivado = (estado === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" && expiraEm)
    ? await estenderNaToleranciaPlay(userId, basePlanId, purchaseToken, expiraEm)
    : await ativarPlanoPelaPlay(userId, basePlanId, purchaseToken, plano.valor, expiraEm);
  try { await confirmarCompraPlay(item.productId, purchaseToken); } catch(eAck) { console.error("Erro ao confirmar compra:", eAck.message); }
  return { ok:true, tipo:tipoAtivado, plano:basePlanId, expiraEm:expiraEm };
}

// Chamado pelo app logo apos o usuario completar a compra via
// PaymentRequest/Digital Goods API. Verifica o token direto na Play API
// antes de liberar o plano — nunca confia soh no que o cliente informa.
app.post("/verificar-compra-play", async function(req, res) {
  var userId = req.body.userId;
  var purchaseToken = req.body.purchaseToken;
  if (!userId || !purchaseToken) {
    return res.status(400).json({ erro:"Campos obrigatorios: userId, purchaseToken" });
  }
  if (!checkCobrancaRate("vc|" + userId + "|" + ipDaReq(req))) {
    return res.status(429).json({ erro:"Muitas verificacoes seguidas. Aguarde alguns minutos." });
  }
  try {
    var resultado = await processarCompraPlay(userId, purchaseToken);
    if (!resultado.ok) return res.status(402).json(resultado);
    res.json(resultado);
  } catch(e) {
    console.error("Erro ao verificar compra Play:", e.message);
    res.status(500).json({ erro:e.message });
  }
});

// Reconciliacao de compras pendentes — chamado pelo app no boot, com o
// resultado de service.listPurchases() do Digital Goods API do cliente.
// Cobre os casos em que o usuario fechou o app no meio do fluxo de compra,
// trocou de aparelho, ou reinstalou antes do RTDN confirmar a ativacao.
// Limite de 10 tokens por chamada — nao ha cenario legitimo de um usuario
// ter mais assinaturas pendentes que isso, e evita abuso do endpoint.
app.post("/reconciliar-compras-play", async function(req, res) {
  var userId = req.body.userId;
  var tokens = req.body.purchaseTokens;
  if (!userId || !Array.isArray(tokens) || !tokens.length) {
    return res.status(400).json({ erro:"Campos obrigatorios: userId, purchaseTokens (array)." });
  }
  if (!checkCobrancaRate("rc|" + userId + "|" + ipDaReq(req))) {
    return res.status(429).json({ erro:"Muitas reconciliacoes seguidas. Aguarde alguns minutos." });
  }
  tokens = tokens.slice(0, 10);
  var resultados = [];
  for (var i=0;i<tokens.length;i++) {
    try {
      var r = await processarCompraPlay(userId, tokens[i]);
      resultados.push(r);
    } catch(e) {
      console.error("Erro ao reconciliar compra Play:", e.message);
      resultados.push({ ok:false, erro:e.message });
    }
  }
  res.json({ ok:true, resultados: resultados });
});

// Webhook das Real-time Developer Notifications (RTDN), via Pub/Sub push.
// O Google chama esse endpoint automaticamente quando uma assinatura
// renova, e cancelada, entra em atraso, etc — sem o usuario estar com
// o app aberto. Mapa de notificationType conforme documentacao oficial:
//   1=RECOVERED 2=RENEWED 3=CANCELED 4=PURCHASED 5=ON_HOLD
//   6=IN_GRACE_PERIOD 7=RESTARTED 8=PRICE_CHANGE_CONFIRMED 9=DEFERRED
//   10=PAUSED 11=PAUSE_SCHEDULE_CHANGED 12=REVOKED 13=EXPIRED
//   14=PENDING_PURCHASE_CANCELED
app.post("/webhook-play-rtdn", async function(req, res) {
  try {
    var msg = req.body && req.body.message;
    if (!msg || !msg.data) return res.status(200).json({ ok:true });
    var payload = JSON.parse(Buffer.from(msg.data, "base64").toString("utf8"));
    console.log("RTDN Play recebido:", JSON.stringify(payload).substr(0,300));
    var notif = payload.subscriptionNotification;
    if (!notif || !notif.purchaseToken) return res.status(200).json({ ok:true });

    var tipoNotif = notif.notificationType;
    var purchaseToken = notif.purchaseToken;

    // Acha qual usuario esse purchaseToken pertence (foi salvo como "id"
    // na tabela pagamentos na hora da compra inicial).
    var userId = null, basePlanId = null;
    if (pool) {
      var r = await pool.query("SELECT user_id, plano_id FROM pagamentos WHERE id = $1 ORDER BY criado_em DESC LIMIT 1", [purchaseToken.substring(0,120)]);
      if (r.rows[0]) { userId = r.rows[0].user_id; basePlanId = r.rows[0].plano_id; }
    }
    if (!userId) {
      console.error("RTDN Play: purchaseToken nao encontrado na tabela pagamentos, ignorando:", purchaseToken.substring(0,40));
      return res.status(200).json({ ok:true });
    }

    // ── CORRIGIDO 18/09/2026 ────────────────────────────────────
    // O tratamento anterior rebaixava para gratuito no tipo 3 junto com o 12
    // e o 13. Isso estava ERRADO e tirava do cliente o que ele ja tinha pago.
    //
    // Na Google Play, tipo 3 (SUBSCRIPTION_CANCELED) NAO significa que o
    // acesso acabou: significa que o usuario desligou a renovacao automatica.
    // A assinatura continua valendo ate o fim do periodo ja pago. Quem avisa
    // que o acesso terminou de fato e o tipo 13 (EXPIRED).
    //
    // Na pratica, o que acontecia: o produtor pagava R$29,90, cancelava a
    // renovacao no segundo dia para nao ser cobrado de novo — atitude
    // comum e legitima — e PERDIA na hora os 28 dias que ja tinha pago.
    // Isso rende pedido de reembolso, nota 1 na Play Store e reclamacao
    // procedente: ele pagou por um mes e recebeu dois dias.
    //
    // Agora: tipo 3 so registra. Quem derruba o acesso e o 13 (venceu) ou o
    // 12 (revogado — reembolso/estorno, aí o acesso termina na hora mesmo).
    if (tipoNotif===2 || tipoNotif===1 || tipoNotif===7 || tipoNotif===4 || tipoNotif===6) {
      // 6 = entrou em periodo de tolerancia (cartao recusado na renovacao; o
      // Google tenta de novo por 7 dias). O produtor mantem o acesso nesse
      // tempo — regra do Google. Antes o 6 era ignorado e o acesso caia no
      // nosso prazo de 3 dias, antes do prazo do Google.
      // 4 comprado, 2 renovado, 1 recuperado, 7 reiniciado -> confirma ativo.
      // O tipo 4 (SUBSCRIPTION_PURCHASED) nao era tratado: servia de rede
      // para a compra que o app nao conseguiu confirmar (fechou no meio,
      // perdeu sinal). So funciona quando o token ja esta na tabela
      // pagamentos; a primeira compra continua sendo confirmada pelo app
      // via /verificar-compra-play e pela reconciliacao no boot.
      var dados = await consultarAssinaturaPlay(purchaseToken);
      if (assinaturaPlayDaAcesso(dados.subscriptionState) && basePlanId) {
        var itemR = dados.lineItems && dados.lineItems[0];
        var expR = (itemR && itemR.expiryTime) || dados.expiryTime || null;
        if (dados.subscriptionState === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" && expR) {
          await estenderNaToleranciaPlay(userId, basePlanId, purchaseToken, expR);
        } else {
          await ativarPlanoPelaPlay(userId, basePlanId, purchaseToken, (PLANOS[basePlanId]||{}).valor, expR);
        }
      }
    } else if (tipoNotif===3) {
      // Renovacao automatica desligada. O acesso CONTINUA ate vencer.
      // Nao mexemos no plano; so realinhamos a data de expiracao com o que
      // a Google diz, para o acesso cair sozinho no dia certo mesmo que o
      // webhook de expiracao (13) nunca chegue.
      try {
        var dCanc = await consultarAssinaturaPlay(purchaseToken);
        var itemC = dCanc.lineItems && dCanc.lineItems[0];
        var expC = (itemC && itemC.expiryTime) || dCanc.expiryTime || null;
        if (expC && pool) {
          await pool.query("UPDATE usuarios SET plano_expira_em=$2, atualizado_em=NOW() WHERE user_id=$1", [userId, new Date(expC)]);
        }
        console.log("ℹ️ [Play Billing] Renovacao desligada por", userId, "— acesso mantido ate", expC||"(data nao informada)");
      } catch(eC) {
        console.error("RTDN tipo 3: nao consegui confirmar a data de expiracao:", eC.message);
      }
    } else if (tipoNotif===12 || tipoNotif===13) {
      // 13 expirou (acesso acabou de verdade), 12 revogado (reembolso/estorno
      // — nesse caso o acesso termina imediatamente, por determinacao da Google)
      await dbAtualizarPlano(userId, "gratuito", null, null, null);
      console.log("⬇️ [Play Billing] Plano rebaixado pra gratuito:", userId, "(notificationType", tipoNotif+")");
    }
    // Os demais tipos (5 on_hold, 6 grace period, 9 deferred, 10 paused,
    // 11 pause_schedule, 14 pending_cancel) sao informativos — por ora
    // so logamos, sem mudar o plano do usuario automaticamente. Note que
    // 5 (on_hold) e 6 (grace period) sao situacoes de pagamento falhado em
    // que a propria Google ainda da prazo ao cliente; deixar o acesso de pe
    // durante esse prazo e o comportamento correto, e a expiracao gravada
    // no banco encerra sozinha se o pagamento nunca for regularizado.

    res.status(200).json({ ok:true });
  } catch(e) {
    console.error("Erro no webhook RTDN Play:", e.message);
    // Sempre responde 200 pro Google Pub/Sub nao ficar re-entregando a
    // mesma mensagem em loop indefinidamente por causa de um erro nosso.
    res.status(200).json({ ok:true });
  }
});

// expiraEm (18/09/2026): data em que a assinatura deixa de valer, vinda do
// campo expiryTime da propria Play API. null = sem data (ativacao manual de
// admin, ou rebaixamento para gratuito) — nesse caso a coluna e limpa.
//
// ATENCAO ao zerar analises_usadas: isso e correto na COMPRA e na RENOVACAO
// (mes novo, cota nova), mas seria um presente indevido se fosse chamado a
// cada webhook informativo. Por isso os tipos informativos do RTDN nao
// chamam esta funcao.
// ── ZERAR A COTA E DECISAO, NAO ROTINA (corrigido 20/09/2026) ────
// BUG ENCONTRADO NA AUDITORIA, e era o mais caro de todos porque nao exigia
// nenhuma ma intencao — acontecia sozinho com todo assinante honesto.
//
// Esta funcao zerava analises_usadas em TODA chamada. Parece inofensivo: quem
// compra ou renova comeca o periodo com a cota cheia, certo. O problema e
// quem mais chama ela.
//
// O app roda reconciliarComprasPlayNoBoot() a cada abertura (entrarNoApp).
// Isso manda os tokens de compra para /reconciliar-compras-play, que chama
// processarCompraPlay -> ativarPlanoPelaPlay -> aqui. Ou seja:
//
//     ABRIR O APP ZERAVA A COTA DO ASSINANTE.
//
// Um assinante do Basico fazia as 150 analises, fechava o app, abria de novo
// e tinha 150 outra vez. Na pratica, todo plano pago era ilimitado — e cada
// analise extra e dinheiro real saindo na conta da Alibaba, todo mes,
// crescendo com a base de assinantes. Nao aparece em log nenhum: do ponto de
// vista do codigo, uma reconciliacao bem-sucedida acabou de acontecer.
//
// A regra certa: a cota zera quando o PERIODO DE COBRANCA vira, nao quando
// alguem reconfirma uma assinatura que ja estava ativa. Comparamos a data de
// expiracao: se a nova e a mesma que ja estava gravada, e a MESMA assinatura
// sendo reconfirmada — mantem o consumo. Se avancou, houve renovacao — zera.
async function dbAtualizarPlano(userId, plano, planoId, expiraEm, origem) {
  var mes = mesAtual();
  var exp = expiraEm ? new Date(expiraEm) : null;
  if (exp && isNaN(exp.getTime())) exp = null;

  // Decide se este e um periodo NOVO (zera) ou o mesmo de antes (mantem).
  var zerar = true;
  try {
    var atual = await dbGetUser(userId);
    if (atual) {
      var planoAntes = atual.plano || "gratuito";
      var expAntes = atual.plano_expira_em || atual.planoExpiraEm || null;
      var mudouPlano = planoAntes !== plano;
      if (!mudouPlano && exp && expAntes) {
        var tAntes = new Date(expAntes).getTime();
        // Tolerancia de 1 minuto: a Google devolve o mesmo expiryTime com
        // diferenca de milissegundos entre chamadas, e isso nao e renovacao.
        var periodoNovo = (exp.getTime() - tAntes) > 60000;
        zerar = periodoNovo;
      } else if (!mudouPlano && !exp && expAntes) {
        // Reconfirmacao sem data (ativacao manual): nao ha motivo para zerar.
        zerar = false;
      }
    }
  } catch(eChk) {
    // Na duvida, NAO zera: dar cota a mais por engano custa dinheiro,
    // enquanto manter o consumo e recuperavel (a virada do mes resolve).
    console.error("dbAtualizarPlano: nao consegui comparar o periodo:", eChk.message);
    zerar = false;
  }

  if (pool) {
    try {
      var sql = zerar
        ? "UPDATE usuarios SET plano=$2, plano_id=$3, analises_usadas=0, videos_usados=0, mes_reset=$4, plano_expira_em=$5, atualizado_em=NOW() WHERE user_id=$1"
        : "UPDATE usuarios SET plano=$2, plano_id=$3, mes_reset=$4, plano_expira_em=$5, atualizado_em=NOW() WHERE user_id=$1";
      await pool.query(sql, [userId, plano, planoId||"", mes, exp]);
      // Origem separada do UPDATE principal: se esta coluna falhar por
      // qualquer motivo, o plano em si ja foi gravado.
      if (origem !== undefined) {
        try {
          await pool.query("UPDATE usuarios SET plano_origem=$2 WHERE user_id=$1",
            [userId, plano === "gratuito" ? null : origem]);
        } catch(eOr) { console.error("dbAtualizarPlano (origem):", eOr.message); }
      }
      return true;
    } catch(e) { console.error("dbAtualizarPlano:", e.message); }
  }
  if (usuariosMemoria[userId]) {
    usuariosMemoria[userId].plano = plano;
    usuariosMemoria[userId].planoId = planoId;
    if (zerar) { usuariosMemoria[userId].analisesUsadas = 0; usuariosMemoria[userId].videosUsados = 0; }
    usuariosMemoria[userId].mesReset = mes;
    usuariosMemoria[userId].plano_expira_em = exp;
  }
  return true;
}

async function dbSalvarAnalise(userId, talhaoId, diagnosticos, fotoThumb, regiao) {
  if (pool) {
    try {
      await pool.query(
        "INSERT INTO analises (user_id,talhao_id,diagnosticos,foto_thumb,regiao) VALUES ($1,$2,$3,$4,$5)",
        [userId, talhaoId||null, JSON.stringify(diagnosticos), fotoThumb||"", regiao||""]
      );
      return true;
    } catch(e) { console.error("dbSalvarAnalise:", e.message); }
  }
  return true;
}

// ── CUSTO REAL POR ANALISE (a partir do usage retornado pela API) ──────
// Precos por milhao de tokens (USD), Junho/2026. Atualize se a Anthropic mudar a tabela.
var PRECOS_USD_POR_MTOK = {
  "claude-sonnet-4-6":          { input: 3.00,  output: 15.00 },
  "claude-haiku-4-5-20251001":  { input: 0.80,  output: 4.00  },
  "qwen2.5-vl-72b-instruct":    { input: 0.25,  output: 0.75  },
  "qwen-vl-max":                { input: 0.80,  output: 3.20  }, // confirmado na pagina de precos do Model Studio
  "qwen3.7-plus":               { input: 0.40,  output: 1.60  }, // confirmado na pagina de precos do Model Studio (preco padrao, sem o desconto temporario de 20%)
  "qwen3.7-flash":              { input: 0.030, output: 0.130 }  // Singapore, faixa Input<=32K. Confirmado pelo suporte da Alibaba em 12/08/2026.
};

// Normaliza o "usage" no formato OpenAI/OpenRouter (prompt_tokens/completion_tokens)
// para o formato Anthropic (input_tokens/output_tokens) usado por logUsoAnalise
// e calcularCustoUSD em todo o resto do arquivo — assim nao precisa duplicar
// essas duas funcoes so por causa do provedor diferente.
// ATUALIZADO 10/08/2026: a DashScope REPORTA cache, mas em campos com nome
// diferente dos da Anthropic — por isso eles estavam sendo descartados aqui
// e todas as linhas de qwen no /custo-api apareciam com cache_read = 0.
// Formato real confirmado via /teste-cache:
//   usage.prompt_tokens_details.cached_tokens              -> tokens lidos do cache
//   usage.prompt_tokens_details.cache_creation_input_tokens -> tokens gravados no cache
// ATENCAO ao detalhe que mais causa erro de contabilidade: na DashScope o
// prompt_tokens JA INCLUI os tokens cacheados (ex: 11225 prompt, 11206 cached).
// No formato Anthropic, input_tokens EXCLUI o que veio do cache. Por isso
// subtraimos abaixo — sem isso o custo sairia contado em dobro.
function normalizarUsageOpenRouter(usage) {
  if (!usage) return { input_tokens:0, output_tokens:0, cache_creation_input_tokens:0, cache_read_input_tokens:0 };

  var det        = usage.prompt_tokens_details || {};
  var cacheRead  = det.cached_tokens || usage.prompt_cache_hit_tokens || usage.cache_read_input_tokens || 0;
  var cacheWrite = det.cache_creation_input_tokens || usage.cache_creation_input_tokens || 0;
  var promptTot  = usage.prompt_tokens || usage.input_tokens || 0;

  // input "puro" = prompt total menos o que veio do cache (nunca negativo)
  var inputPuro = Math.max(0, promptTot - cacheRead - cacheWrite);

  return {
    input_tokens: inputPuro,
    output_tokens: usage.completion_tokens || usage.output_tokens || 0,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: cacheRead
  };
}

// ── MODELO DE PRODUCAO — HISTORICO E RISCOS EM ABERTO ───────────
// (consolidado em 06/09/2026: havia tres blocos aqui, dois deles rotulados
// "TROCA TEMPORARIA PARA TESTE" para uma troca que virou definitiva ha mais
// de um mes — rotulo enganoso para quem lesse depois. O conteudo util foi
// preservado e reunido abaixo.)
//
// LINHA DO TEMPO
//   ate 27/07/2026 : Claude Sonnet (chamada direta na Anthropic)
//   27/07/2026     : Sonnet -> Qwen3.7-Plus
//   12/08/2026     : Qwen3.7-Plus -> Qwen3.7-Flash (ver bloco logo abaixo)
//
// POR QUE SAIU DA SONNET (27/07): rodada comparativa com 9 fotos reais no
// mesmo dia (teste-comparacao.html). O Qwen3.7-Plus bateu com a Sonnet no
// diagnostico principal em 8 das 9 fotos, e no unico caso de divergencia
// real quem errou foi a SONNET — confirmado pelo Dinho em campo. Somado a
// isso, ~5-8x mais barato e 2-3x mais rapido.
//
// POR QUE CHAMAMOS A ALIBABA DIRETO, SEM OPENROUTER: o OpenRouter reparte a
// mesma chamada entre provedores terceiros (Nebius, Parasail e outros), com
// leves diferencas de configuracao/quantizacao entre eles. Na pratica isso
// fazia a MESMA foto dar diagnosticos diferentes em celulares diferentes no
// mesmo dia. Chamando direto na Alibaba (dona do modelo) essa fonte de
// instabilidade some — mesmo motivo pelo qual a Sonnet era chamada direto na
// Anthropic. NAO volte a usar intermediario sem levar isso em conta.
//
// RISCOS ANOTADOS NA TROCA QUE CONTINUAM EM ABERTO (revisados em 06/09/2026):
//   1. Achados SECUNDARIOS (varias condicoes na mesma foto) sairem menos
//      completos que na Sonnet. Um ajuste foi feito em INSTRUCAO_TESTE_EXTRA
//      em 27/07 e ATE HOJE NAO FOI RE-TESTADO especificamente.
//   2. Estagio de severidade pode divergir mesmo com o diagnostico principal
//      correto. CONFIRMADO em producao: a mesma foto ja retornou estagio 2 e
//      estagio 3 em rodadas seguidas.
//   3. /analise-solo, /identifica-daninha, /plano-acao e /identifica-defeito-grao
//      NUNCA foram validados com fotos reais — so /diagnostico-json foi.
//      O app JA ESTA PUBLICO na Play Store com esses endpoints no ar.
//      Esta e a maior divida de validacao em aberto do projeto.
//
// PARA REVERTER PARA SONNET: troque MODELO_PRODUCAO para "claude-sonnet-4-6",
// URL_MODELO_PRODUCAO para "https://api.anthropic.com/v1/messages" e restaure
// o formato de chamada Anthropic (system + x-api-key). O endpoint
// /gerar-exemplo-treino continua em Sonnet de proposito (usa a Sonnet como
// "professora" do dataset de fine-tuning) e serve de referencia viva de como
// montar essa chamada.
//
// ENDPOINTS QUE USAM O MODELO DE PRODUCAO: /diagnostico, /diagnostico-json,
// /diagnostico-video, /analise-solo, /identifica-daninha, /plano-acao,
// /identifica-defeito-grao.
// ── MODELO EM PRODUCAO: qwen3.7-flash desde 12/08/2026 ───────────
// Trocado de qwen3.7-plus para qwen3.7-flash. Motivo: custo. O Flash sai a
// US$0,030/US$0,130 por milhao (input/output) contra US$0,40/US$1,60 do Plus
// — cerca de 13x mais barato sem cache e ~5x com cache quente, alem de rodar
// em ~metade do tempo (8-13s contra 14-25s medidos nos testes).
//
// Base da decisao: 7 fotos comparadas lado a lado em /teste-folha-flash.html.
// O achado PRINCIPAL bateu em 6 de 7; na foto onde divergiu (mancha
// manteigosa confirmada, tirada da web), foi o FLASH que acertou e o Plus que
// cravou ferrugem errado. Numa ferrugem real com esporulacao visivel os dois
// acertaram tudo, inclusive po_esporulacao_confirmado=true.
//
// O QUE AINDA NAO ESTA PROVADO (vale acompanhar nos logs e no campo):
//  - Secundarios divergem mais que o principal nos dois modelos, e a MESMA
//    foto rodada duas vezes deu secundarios diferentes em ambos — ou seja,
//    parte do que parecia "viés do Flash" pode ser so instabilidade normal
//    entre chamadas, mesmo com temperature 0.
//  - O Flash pareceu generoso ao marcar confianca 'alta' sem o traco
//    decisivo visivel (viu inseto pousado e cravou bicho mineiro com alta).
//    Se isso se confirmar em volume, considerar trava determinstica que
//    rebaixe confianca quando o campo 'visto' negar o traco decisivo.
//  - Solo e daninha so tem teste raso ate agora (endpoints /teste-solo-flash
//    e /teste-daninha-flash existem para isso).
// Para reverter: troque as duas linhas abaixo de volta para "qwen3.7-plus".
// Nada mais precisa mudar — o resto do arquivo referencia estas constantes.
//
// AGORA CONFIGURAVEL POR VARIAVEL DE AMBIENTE (07/09/2026). Motivo concreto:
// a Alibaba avisou que desativa em 10/10/2026, de uma vez, todos os modelos
// "legacy long-tail" do Model Studio, e que chamada para modelo desativado
// simplesmente NAO retorna resultado. O mesmo vale para instabilidade ou
// mudanca de preco. Antes, trocar de modelo exigia editar este arquivo e
// fazer deploy; com as variaveis abaixo, da para trocar no painel do Railway
// e reiniciar, com o app fora do ar por segundos em vez de minutos.
// Os valores atuais continuam como PADRAO: se a variavel nao existir, nada
// muda em relacao ao que esta rodando hoje.
//   MODELO_PRODUCAO      — nome do modelo enviado na chamada
//   MODELO_PRODUCAO_LOG  — nome usado no log de custo (mantenha igual, a menos
//                          que queira separar os registros de um teste A/B)
//   URL_MODELO_PRODUCAO  — endpoint; precisa trocar junto se mudar de provedor
var MODELO_PRODUCAO = process.env.MODELO_PRODUCAO || "qwen3.7-flash";
var MODELO_PRODUCAO_LOG = process.env.MODELO_PRODUCAO_LOG || MODELO_PRODUCAO;
var URL_MODELO_PRODUCAO = process.env.URL_MODELO_PRODUCAO || "https://ws-qmtud7hcd86gxmha.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions"; // endpoint dedicado do workspace (Singapore) — mais estavel que o generico
function headersModeloProducao() {
  return { "Content-Type":"application/json", "Authorization":"Bearer "+process.env.DASHSCOPE_API_KEY };
}
// Fixar provedor era so relevante no OpenRouter (varios provedores por
// tras do mesmo nome). Chamando direto na Alibaba nao existe esse
// conceito — corpoModeloProducao devolve o corpo como veio, exceto que
// forca enable_thinking:false para modelos Qwen3.x (calibrado em
// 27/07/2026: sem isso o Qwen3.7-Plus roda em modo thinking por padrao,
// levando 50-100s e milhares de tokens de raciocinio interno por analise —
// inviavel para producao tanto em latencia quanto em custo).
// Seed fixo para reduzir variacao entre chamadas identicas. Adicionado
// 12/08/2026: um produtor analisou a MESMA foto duas vezes e recebeu
// "corynespora" numa vez e "cercosporiose" na outra — mesmo com temperature:0.
// A causa mais provavel NAO e o parametro seed em si: com temperature:0 o
// modelo ja pede o token mais provavel (sem sorteio de amostragem), entao o
// principal fator de instabilidade tende a ser arredondamento de ponto
// flutuante que muda dependendo de quais outros pedidos estao sendo
// processados no mesmo lote nas GPUs da Alibaba — isso o seed nao resolve
// sozinho. Mesmo assim, e gratis, documentado pela propria Alibaba
// (dashscope.Generation aceita seed, default 1234 se omitido) e pode reduzir
// parte da variacao em alguns casos. Nao e garantia de determinismo total.
var SEED_FIXO = 7431;

function corpoModeloProducao(campos) {
  if (campos.model && campos.model.indexOf("qwen3") === 0 && campos.enable_thinking === undefined) {
    campos.enable_thinking = false;
  }
  if (campos.model && campos.model.indexOf("qwen3") === 0 && campos.seed === undefined) {
    campos.seed = SEED_FIXO;
  }
  return campos;
}

function calcularCustoUSD(modelo, usage) {
  if (!usage) return null;
  var precos = PRECOS_USD_POR_MTOK[modelo];
  if (!precos) return null;
  var inputTok   = usage.input_tokens || 0;
  var outputTok  = usage.output_tokens || 0;
  var cacheWrite = usage.cache_creation_input_tokens || 0;
  var cacheRead  = usage.cache_read_input_tokens || 0;
  // ANTHROPIC: cache write custa 1.25x o input normal; cache read custa 0.1x.
  // RESOLVIDO 12/08/2026: o suporte da Alibaba respondeu o ticket confirmando
  // que na DashScope o cache read custa 0.2x o input normal e NAO existe
  // sobretaxa para criacao de cache (1.0x). Ate aqui usavamos os numeros da
  // Anthropic como suposicao para os qwen, o que subestimava o cache read e
  // superestimava a escrita — agora os multiplicadores sao os reais de cada
  // provedor, entao o /custo-api deixou de ser estimativa para os qwen.
  var ehQwen    = String(modelo).indexOf("qwen") === 0;
  var multWrite = ehQwen ? 1.00 : 1.25;
  var multRead  = ehQwen ? 0.20 : 0.10;
  var custo =
    (inputTok   / 1e6) * precos.input +
    (cacheWrite / 1e6) * precos.input * multWrite +
    (cacheRead  / 1e6) * precos.input * multRead +
    (outputTok  / 1e6) * precos.output;
  return custo;
}

// Loga o uso real (tokens + custo estimado) de uma analise no banco.
// Chamar sempre que a API Anthropic responder, passando o objeto "usage" cru
// retornado por ela. Nao quebra o fluxo principal se falhar (best-effort).
// ── QUEM DEBITA A COTA E O SERVIDOR (20/09/2026) ─────────────────
// BUG ESTRUTURAL ENCONTRADO NA AUDITORIA.
//
// O servidor CONFERIA a cota antes de cada analise (bloquearSeSemAnalises),
// mas nao DEBITAVA. Quem debitava era o app, chamando /incrementar-analise
// depois que a analise voltava. Ou seja, o controle de consumo dependia da
// boa vontade do cliente.
//
// Consequencia: qualquer um que chamasse /diagnostico direto (curl, script,
// um app modificado) e simplesmente NAO chamasse /incrementar-analise tinha
// analises infinitas. O contador nunca subia, a checagem nunca barrava, e
// cada chamada custava tokens de verdade na Alibaba. O limite gratuito de 10
// analises, que e a base inteira do negocio, valia so para quem usasse o app
// do jeito esperado.
//
// Agora o debito acontece AQUI, no servidor, junto do registro de custo —
// isto e, no momento em que a analise realmente foi produzida e o dinheiro
// realmente saiu. Nao debitamos na entrada de proposito: analise que falha
// (modelo fora do ar, foto ilegivel) nao pode consumir cota do produtor.
//
// /incrementar-analise virou inofensivo (ver la) para nao cobrar duas vezes
// de quem ainda esta com uma versao antiga do app presa no cache.
async function debitarAnalise(userId, tipo) {
  if (!userId || userId === "anonimo") return;
  try {
    await dbIncrementarAnalise(userId);
    if (tipo === "video") await dbIncrementarVideo(userId);
  } catch(e) {
    console.error("debitarAnalise falhou para", userId, ":", e.message);
  }
}

async function logUsoAnalise(userId, tipo, modelo, usage, regiao) {
  if (!pool) return;
  try {
    var custo = calcularCustoUSD(modelo, usage);
    await pool.query(
      `INSERT INTO uso_api (user_id, tipo, modelo, regiao,
         input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, custo_usd_est)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        userId||"anonimo", tipo, modelo, regiao||"",
        usage ? (usage.input_tokens||0) : null,
        usage ? (usage.output_tokens||0) : null,
        usage ? (usage.cache_creation_input_tokens||0) : null,
        usage ? (usage.cache_read_input_tokens||0) : null,
        custo
      ]
    );
  } catch(e) { console.error("logUsoAnalise:", e.message); }
}

// ── RATE LIMITING ──────────────────────────────────────────────
var rateMap = {};
var RATE_LIMIT_ANALISE = 10;
var RATE_LIMIT_JANELA  = 60 * 1000;

function checkRateLimit(userId) {
  var agora = Date.now();
  if (!rateMap[userId] || agora > rateMap[userId].resetAt) {
    rateMap[userId] = { count: 1, resetAt: agora + RATE_LIMIT_JANELA };
    return true;
  }
  rateMap[userId].count++;
  if (rateMap[userId].count > RATE_LIMIT_ANALISE) return false;
  return true;
}

setInterval(function() {
  var agora = Date.now();
  Object.keys(rateMap).forEach(function(k){ if (agora > rateMap[k].resetAt) delete rateMap[k]; });
}, 5 * 60 * 1000);

// ── RATE LIMITING DE LOGIN (anti força-bruta de PIN) ───────────
// PIN de 4 digitos so tem 10.000 combinacoes. Sem limite, e varrivel em minutos.
// Limita tentativas por IP: 10 por 15 minutos.
var loginRateMap = {};
var LOGIN_MAX = 10;
var LOGIN_JANELA = 15 * 60 * 1000;
function ipDaReq(req) {
  var xff = req.headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return (req.socket && req.socket.remoteAddress) || "desconhecido";
}
function checkLoginRate(req) {
  var ip = ipDaReq(req);
  var agora = Date.now();
  if (!loginRateMap[ip] || agora > loginRateMap[ip].resetAt) {
    loginRateMap[ip] = { count: 1, resetAt: agora + LOGIN_JANELA };
    return true;
  }
  loginRateMap[ip].count++;
  return loginRateMap[ip].count <= LOGIN_MAX;
}
setInterval(function() {
  var agora = Date.now();
  Object.keys(loginRateMap).forEach(function(k){ if (agora > loginRateMap[k].resetAt) delete loginRateMap[k]; });
}, 5 * 60 * 1000);

// ── PLANOS ────────────────────────────────────────────────────
var PLANOS = {
  basico_mensal:  { nome:"Básico Mensal",  valor:29.90,  analises:150 },
  basico_anual:   { nome:"Básico Anual",   valor:299.90, analises:150 },
  pro_mensal:     { nome:"Pro Mensal",     valor:39.90,  analises:300 },
  pro_anual:      { nome:"Pro Anual",      valor:399.90, analises:300 },
  premium_mensal: { nome:"Premium Mensal", valor:49.90,  analises:500 },
  premium_anual:  { nome:"Premium Anual",  valor:499.90, analises:500 }
};

// ── LIMITE DE CADENCIA NOS ENDPOINTS DE COBRANCA (18/09/2026) ────
// Os endpoints de pagamento nao tinham limite nenhum. Todos eles disparam
// chamadas a APIs externas pagas ou cotadas: /assinar-site e /gerar-pix
// batem no Mercado Pago, /verificar-compra-play e /reconciliar-compras-play
// batem na Google Play Developer API (que tem cota diaria e, estourada,
// para de responder — derrubando a confirmacao de compra de TODOS os
// clientes, inclusive os legitimos).
//
// Sao acoes raras por natureza: ninguem assina dez vezes por minuto. Um
// teto folgado nao atrapalha ninguem de verdade e impede que um script
// consuma a cota do dia.
var cobrancaRateMap = {};
var COBRANCA_MAX = 12;                       // por janela
var COBRANCA_JANELA = 10 * 60 * 1000;        // 10 minutos
function checkCobrancaRate(chave) {
  var agora = Date.now();
  chave = String(chave || "anonimo");
  if (!cobrancaRateMap[chave] || agora > cobrancaRateMap[chave].resetAt) {
    cobrancaRateMap[chave] = { count:1, resetAt: agora + COBRANCA_JANELA };
    return true;
  }
  cobrancaRateMap[chave].count++;
  return cobrancaRateMap[chave].count <= COBRANCA_MAX;
}
setInterval(function() {
  var agora = Date.now();
  Object.keys(cobrancaRateMap).forEach(function(k){ if (agora > cobrancaRateMap[k].resetAt) delete cobrancaRateMap[k]; });
}, 10 * 60 * 1000);

// ── MERCADO PAGO: ids de plano e links de emergencia ─────────────
// Os preapproval_plan_id abaixo sao os MESMOS que estavam escritos a mao no
// index.html. Trazer para o servidor tem dois motivos: (1) o app passa a
// pedir o link ao backend, que anexa o userId; (2) se um plano mudar, muda
// num lugar so, em vez de num HTML que fica meses preso no cache do celular.
// Sobrescrevivel por variavel de ambiente para trocar sem deploy.
// No Railway as variaveis foram criadas como MP_PLAN_ID_BASICO etc.; o codigo
// so lia MP_PLAN_BASICO_MENSAL e caia sempre no valor fixo. Aceita os dois.
var MP_PLAN_IDS = {
  basico_mensal:  process.env.MP_PLAN_BASICO_MENSAL  || process.env.MP_PLAN_ID_BASICO || "3bdcbffc028a4d259f32fe37a96ae224",
  basico_anual:   process.env.MP_PLAN_BASICO_ANUAL   || process.env.MP_PLAN_ID_BASICO_ANUAL || "bd08a04de79f4213886611769b6c9486",
  pro_mensal:     process.env.MP_PLAN_PRO_MENSAL     || process.env.MP_PLAN_ID_PRO || "106181c5ed584a65af06403bd1af0608",
  pro_anual:      process.env.MP_PLAN_PRO_ANUAL      || process.env.MP_PLAN_ID_PRO_ANUAL || "661a046d15c9415a9508970d2f45c819",
  premium_mensal: process.env.MP_PLAN_PREMIUM_MENSAL || process.env.MP_PLAN_ID_PREMIUM || "5bcfb2b27c6241b8a433b3ec0fb2a5c7",
  premium_anual:  process.env.MP_PLAN_PREMIUM_ANUAL  || process.env.MP_PLAN_ID_PREMIUM_ANUAL || "346f4589aca84ba3b4e76351563fdbe1"
};
var LINKS_MP_FALLBACK = {};
Object.keys(MP_PLAN_IDS).forEach(function(k){
  LINKS_MP_FALLBACK[k] = "https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=" + MP_PLAN_IDS[k];
});

// Quanto tempo um plano do Mercado Pago vale a partir do pagamento aprovado.
// Tolerancia de 3 dias pelo mesmo motivo do Play: a cobranca recorrente nem
// sempre cai no segundo exato, e derrubar o acesso de quem esta em dia e pior
// do que dar alguns dias a mais.
// expiraAtual: se a pessoa ainda tem tempo pago, o novo periodo SOMA a partir
// dali, em vez de recomecar de hoje.
//
// Sem isso (corrigido 20/09/2026), um produtor que pagasse PIX no dia 1 e de
// novo no dia 10 PERDERIA os dias que sobravam do primeiro pagamento: a data
// era sempre recalculada a partir de hoje. Ele pagava dois meses e recebia um
// mes e vinte dias. E o mesmo defeito que esta auditoria veio corrigir —
// cliente pagando e nao recebendo —, so que em miniatura.
function expiracaoMP(planoId, expiraAtual) {
  var base = new Date();
  if (expiraAtual) {
    var t = new Date(expiraAtual);
    if (!isNaN(t.getTime()) && t.getTime() > base.getTime()) base = t;
  }
  var d = new Date(base.getTime());
  if (String(planoId).indexOf("anual") > -1) d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1);
  d.setDate(d.getDate() + 3);
  return d;
}

// ── ENDPOINTS BÁSICOS ─────────────────────────────────────────
app.get("/", function(req, res) { res.json({ status:"online", app:"Doutor Cafe API", db: pool?"postgres":"memoria" }); });
// /ping passa a devolver o limite gratuito real (07/09/2026). Motivo: o app
// instalado tem o numero escrito no HTML, e uma versao antiga presa no cache
// do service worker continua prometendo um numero que o backend nao cumpre
// mais — foi o que aconteceu com "15 analises gratis" depois que o limite
// mudou. Com o valor vindo do /ping, que TODO app chama no boot, o texto se
// corrige sozinho mesmo em shell antigo, sem depender de novo deploy chegar.
// ── CARTAO NO SITE: DESLIGADO ATE SER PROVADO (20/09/2026) ───────
// Decisao do Dinho na auditoria: manter o caminho do cartao no site, mas so
// oferecer depois de uma compra real confirmar que o plano ativa sozinho.
//
// Por que ele nasce desligado: e o unico dos tres caminhos de pagamento que
// nunca processou dinheiro de verdade. Ja houve produtor pagando por ali e
// nao recebendo (os links fixos do Mercado Pago, sem user_id), e o conserto
// foi escrito conforme a documentacao, sem nunca ter sido energizado. Deixar
// ligado no lancamento seria apostar o dinheiro do produtor numa integracao
// que ninguem viu funcionar.
//
// COMO LIGAR, depois do teste dar certo: no painel do Railway, criar a
// variavel CARTAO_SITE_ATIVO com valor 1 e reiniciar. Nao precisa de deploy
// nem de mexer no codigo. Para desligar de novo, apagar a variavel.
//
// COMO TESTAR ENQUANTO ESTA DESLIGADO: abrir o site com ?cartao=teste no fim
// do endereco. O botao aparece so para quem usar esse endereco — o produtor
// comum continua vendo apenas o PIX.
var CARTAO_SITE_ATIVO = (function(){
  var v = String(process.env.CARTAO_SITE_ATIVO || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "sim";
})();

// ── LOG DO APP (10/12/2026) ───────────────────────────────────────
// O app manda para ca o que da errado DO LADO DO CELULAR (erro ao montar o
// laudo, stream que parou no meio, analise que passou do tempo). Sem isso,
// um travamento no iPhone nao deixava rastro nenhum nos logs da Railway —
// foi o caso de 10/12, em que o servidor respondeu em 8s e o app ficou
// preso no spinner sem dar pista do motivo. So texto curto, sem foto.
var _logClienteJanela = {};
app.post("/log-cliente", function(req, res) {
  try {
    var b = req.body || {};
    var uid = String(b.userId||"anonimo").slice(0,60);
    var agora = Date.now();
    var j = _logClienteJanela[uid] || { t: agora, n: 0 };
    if (agora - j.t > 60000) { j.t = agora; j.n = 0; }
    j.n++; _logClienteJanela[uid] = j;
    if (j.n <= 10) {
      console.log("APP ["+uid+"] "+String(b.evento||"?").slice(0,40)+": "+String(b.detalhe||"").slice(0,600).replace(/\s+/g," ")+" | "+String(b.ua||"").slice(0,120));
    }
  } catch(e){}
  res.json({ ok:true });
});

app.get("/ping", function(req, res) {
  res.json({ ok:true, ts:Date.now(), gratis: ANALISES_GRATIS, cartaoSite: CARTAO_SITE_ATIVO,
             mpPublicKey: MP_PUBLIC_KEY || "" });
});

// ── PREÇO DO CAFÉ (Coffee C via Alpha Vantage — API oficial) ───
// Requer variavel de ambiente ALPHAVANTAGE_API_KEY no Railway (gratis em
// alphavantage.co). Cache de 4h para respeitar limite de 25 chamadas/dia
// do plano gratuito (2 chamadas por atualizacao: cafe + cambio).
var ALPHAVANTAGE_KEY = process.env.ALPHAVANTAGE_API_KEY;
var _cachePrecoCafe = { data: null, timestamp: 0 }; // fallback em memoria (secundario)
var CACHE_PRECO_MS = 12 * 60 * 60 * 1000; // 12 horas (1 chamada AlphaVantage/atualizacao => max ~2/dia)

// Le o cache do preco no PostgreSQL. Sobrevive a reinicios/deploys, entao a
// Alpha Vantage e chamada no maximo poucas vezes por dia (nunca estoura as 25).
async function lerCachePrecoDB() {
  if (!pool) return null;
  try {
    var r = await pool.query("SELECT dados, atualizado_em FROM cache_preco_cafe WHERE id=1");
    if (r.rows.length === 0) return null;
    return { data: r.rows[0].dados, timestamp: new Date(r.rows[0].atualizado_em).getTime() };
  } catch(e) { console.error("lerCachePrecoDB:", e.message); return null; }
}
async function salvarCachePrecoDB(dados) {
  if (!pool) return;
  try {
    await pool.query(
      "INSERT INTO cache_preco_cafe (id, dados, atualizado_em) VALUES (1, $1, NOW()) " +
      "ON CONFLICT (id) DO UPDATE SET dados=EXCLUDED.dados, atualizado_em=NOW()",
      [JSON.stringify(dados)]
    );
  } catch(e) { console.error("salvarCachePrecoDB:", e.message); }
}

// Busca o dolar de fonte gratuita e SEM limite (AwesomeAPI, brasileira).
// Retorna o valor numerico ou null se falhar — nunca lanca erro, para nao
// derrubar o preco do cafe so porque o cambio ficou indisponivel.
async function buscarDolar() {
  try {
    var r = await fetch("https://economia.awesomeapi.com.br/last/USD-BRL");
    var d = await r.json();
    var bid = d && d.USDBRL && parseFloat(d.USDBRL.bid);
    return (bid && !isNaN(bid)) ? bid : null;
  } catch(e) { console.error("buscarDolar:", e.message); return null; }
}

app.get("/preco-cafe", async function(req, res) {
  var agora = Date.now();
  // 1) cache do banco (fonte de verdade, sobrevive a restart)
  var cacheDB = await lerCachePrecoDB();
  if (cacheDB && cacheDB.data && (agora - cacheDB.timestamp) < CACHE_PRECO_MS) {
    _cachePrecoCafe = cacheDB;
    return res.json(cacheDB.data);
  }
  // 2) cache em memoria (caso o banco esteja fora)
  if (_cachePrecoCafe.data && (agora - _cachePrecoCafe.timestamp) < CACHE_PRECO_MS) {
    return res.json(_cachePrecoCafe.data);
  }
  if (!ALPHAVANTAGE_KEY) {
    console.error("ERRO /preco-cafe: ALPHAVANTAGE_API_KEY nao configurada no Railway");
    if (cacheDB && cacheDB.data) return res.json(Object.assign({}, cacheDB.data, { stale: true }));
    return res.status(503).json({ erro: "indisponivel" });
  }
  try {
    // So o cafe usa a Alpha Vantage (1 chamada). O dolar vem de fonte sem limite.
    var [rCafe, dolar] = await Promise.all([
      fetch("https://www.alphavantage.co/query?function=COFFEE&interval=daily&apikey=" + ALPHAVANTAGE_KEY),
      buscarDolar()
    ]);
    var dCafe = await rCafe.json();

    if (dCafe.Note || dCafe.Information) throw new Error("Alpha Vantage limite/aviso: " + (dCafe.Note || dCafe.Information));

    var serie = dCafe.data;
    if (!serie || serie.length < 2) throw new Error("Serie de cafe vazia ou insuficiente");
    // A API retorna do mais recente para o mais antigo; pula valores nulos/vazios (".")
    var pontosValidos = serie.filter(function(p){ return p.value && p.value !== "."; });
    if (pontosValidos.length < 2) throw new Error("Sem pontos validos suficientes na serie");
    var precoAtual = parseFloat(pontosValidos[0].value);
    var precoAnterior = parseFloat(pontosValidos[1].value);
    if (isNaN(precoAtual) || isNaN(precoAnterior)) throw new Error("Campos de preco invalidos");

    var pontos = precoAtual - precoAnterior;
    var pct = (pontos / precoAnterior) * 100;

    // Cambio e OPCIONAL: se o dolar veio, calcula a saca em reais; se nao, deixa null
    // e o app mostra so o preco internacional + variacao (degradacao elegante).
    var temCambio = (dolar && !isNaN(dolar));
    var precoSacaEstimado = temCambio ? (precoAtual / 100) * 132.277 * dolar : null; // 1 saca=60kg=132.277lb

    var resultado = {
      preco_ny_centavos_lb: Math.round(precoAtual * 100) / 100,
      variacao_pontos: Math.round(pontos * 100) / 100,
      variacao_pct: Math.round(pct * 100) / 100,
      dolar: temCambio ? Math.round(dolar * 100) / 100 : null,
      preco_saca_estimado_reais: temCambio ? Math.round(precoSacaEstimado * 100) / 100 : null,
      cambio_indisponivel: !temCambio,
      data_referencia: pontosValidos[0].date,
      atualizado_em: new Date().toISOString(),
      stale: false
    };
    _cachePrecoCafe = { data: resultado, timestamp: agora };
    await salvarCachePrecoDB(resultado);
    res.json(resultado);
  } catch (e) {
    console.error("ERRO /preco-cafe:", e.message);
    // Em caso de erro/limite, serve o ultimo dado conhecido (banco ou memoria)
    var fallback = (cacheDB && cacheDB.data) ? cacheDB.data : _cachePrecoCafe.data;
    if (fallback) {
      res.json(Object.assign({}, fallback, { stale: true }));
    } else {
      res.status(503).json({ erro: "indisponivel" });
    }
  }
});

// ── CADASTRAR USUÁRIO ─────────────────────────────────────────
app.post("/cadastrar-usuario", async function(req, res) {
  var userId  = req.body.userId;
  var nome    = req.body.nome;
  var celular = (req.body.celular||"").replace(/[^0-9]/g,"");
  var cpf     = (req.body.cpf||"").replace(/[^0-9]/g,"");
  var regiao  = req.body.regiao||"";
  var email   = req.body.email||"";
  var pin     = (req.body.pin||"").replace(/[^0-9]/g,"").substr(0,4);
  var fotoPerfil = req.body.fotoPerfil||""; // base64 (data URL sem o prefixo "data:image/...;base64,")

  if (!userId || !nome) return res.status(400).json({ erro:"Nome obrigatorio." });

  if (cpf && !validarCPF(cpf)) {
    return res.status(400).json({ erro:"CPF inválido. Verifique os números digitados." });
  }

  try {
    // 1. Esse user_id (mesmo dispositivo) ja tem cadastro? So atualiza perfil,
    //    NUNCA reseta uso/plano — isso e o que causava o contador "pulando".
    var jaTemEsseId = await dbGetUser(userId);
    if (jaTemEsseId) {
      await dbSaveUser({
        userId: userId,
        cpf: cpf || jaTemEsseId.cpf || "",
        celular: celular || jaTemEsseId.celular || "",
        nome: nome,
        pin: pin || jaTemEsseId.pin || "",
        email: email || jaTemEsseId.email || "",
        regiao: regiao || jaTemEsseId.regiao || "",
        fotoPerfil: fotoPerfil || jaTemEsseId.foto_perfil || "",
        plano: jaTemEsseId.plano || "gratuito",
        analisesUsadas: jaTemEsseId.analises_usadas || jaTemEsseId.analisesUsadas || 0,
        mesReset: jaTemEsseId.mes_reset || jaTemEsseId.mesReset || ""
      });
      return res.json({
        ok:true, userId:userId, jaExistia:true,
        plano: jaTemEsseId.plano||"gratuito",
        analisesUsadas: jaTemEsseId.analises_usadas||jaTemEsseId.analisesUsadas||0,
        analisesRestantes: analisesRestantes(jaTemEsseId),
        nome: nome,
        fotoPerfil: fotoPerfil || jaTemEsseId.foto_perfil || ""
      });
    }

    // 2. Existe outra conta com esse CPF ou celular? (evita duplicata quando o
    //    id local do dispositivo muda, ex: cache limpo, reinstalacao)
    var existente = null;
    if (cpf) { try { existente = await dbGetUserByCPF(cpf); } catch(e) { console.error("verificarCPF:", e.message); } }
    if (!existente && celular) { try { existente = await dbGetUserByCelular(celular); } catch(e) { console.error("verificarCelular:", e.message); } }
    if (existente) {
      return res.json({
        ok:true,
        userId: existente.user_id||existente.userId,
        jaExistia:true,
        plano: existente.plano||"gratuito",
        analisesUsadas: existente.analises_usadas||existente.analisesUsadas||0,
        analisesRestantes: analisesRestantes(existente),
        nome: existente.nome||nome,
        fotoPerfil: existente.foto_perfil||""
      });
    }

    // 3. Usuario genuinamente novo — so aqui comeca com 0 analises usadas.
    await dbSaveUser({ userId, cpf, celular, nome, pin, email, regiao, fotoPerfil, plano:"gratuito", analisesUsadas:0, mesReset:"" });
    res.json({ ok:true, userId, nome, fotoPerfil, analisesRestantes: LIMITES.gratuito });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── PERFIL: buscar nome/foto (pra tela inicial) e atualizar so a foto ──
app.get("/perfil-usuario", async function(req, res) {
  var userId = req.query.userId;
  if (!userId) return res.status(400).json({ erro:"userId obrigatorio." });
  try {
    var u = await dbGetUser(userId);
    if (!u) return res.status(404).json({ erro:"Usuario nao encontrado." });
    res.json({ ok:true, nome: u.nome||"", fotoPerfil: u.foto_perfil||"" });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

app.post("/atualizar-foto-perfil", async function(req, res) {
  var userId = req.body.userId;
  var fotoPerfil = req.body.fotoPerfil||""; // base64 (data URL sem o prefixo)
  if (!userId) return res.status(400).json({ erro:"userId obrigatorio." });
  try {
    var u = await dbGetUser(userId);
    if (!u) return res.status(404).json({ erro:"Usuario nao encontrado." });
    await dbSaveUser({
      userId: userId, cpf: u.cpf||"", celular: u.celular||"", nome: u.nome||"",
      pin: u.pin||"", email: u.email||"", regiao: u.regiao||"",
      fotoPerfil: fotoPerfil, plano: planoVigente(u),
      analisesUsadas: u.analises_usadas||0, mesReset: u.mes_reset||""
    });
    res.json({ ok:true, fotoPerfil: fotoPerfil });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── LOGIN CELULAR + PIN (mantido para compatibilidade) ────────
app.post("/entrar", async function(req, res) {
  if (!checkLoginRate(req)) return res.status(429).json({ erro:"Muitas tentativas de login. Aguarde 15 minutos." });
  var celular = (req.body.celular||"").replace(/[^0-9]/g,"");
  var pin     = (req.body.pin||"").replace(/[^0-9]/g,"");

  if (!celular || celular.length < 10) return res.status(400).json({ erro:"Celular invalido." });
  if (!pin || pin.length !== 4) return res.status(400).json({ erro:"PIN deve ter 4 digitos." });

  try {
    var u = await dbGetUserByCelular(celular);
    if (!u) return res.status(404).json({ erro:"Celular nao encontrado. Faca o cadastro." });
    if (u.pin && u.pin !== pin) return res.status(401).json({ erro:"PIN incorreto." });

    var restantes = analisesRestantes(u);
    res.json({
      ok:true,
      userId: u.user_id||u.userId,
      nome: u.nome,
      celular: u.celular,
      email: u.email,
      regiao: u.regiao,
      fotoPerfil: u.foto_perfil||"",
      plano: planoVigente(u),
      analisesUsadas: u.analises_usadas||u.analisesUsadas||0,
      analisesRestantes: restantes
    });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── NOVO: LOGIN APENAS POR PIN ────────────────────────────────
app.post("/entrar-pin", async function(req, res) {
  if (!checkLoginRate(req)) return res.status(429).json({ erro:"Muitas tentativas de login. Aguarde 15 minutos." });
  var pin = (req.body.pin||"").replace(/[^0-9]/g,"");

  if (!pin || pin.length !== 4) return res.status(400).json({ erro:"PIN deve ter 4 digitos." });

  try {
    var u = await dbGetUserByPin(pin);
    if (!u) return res.status(404).json({ erro:"PIN nao encontrado. Verifique ou faca o cadastro." });

    var restantes = analisesRestantes(u);
    res.json({
      ok:true,
      userId: u.user_id||u.userId,
      nome: u.nome,
      celular: u.celular,
      email: u.email,
      regiao: u.regiao,
      plano: planoVigente(u),
      analisesUsadas: u.analises_usadas||u.analisesUsadas||0,
      analisesRestantes: restantes
    });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── VERIFICAR ANÁLISES RESTANTES ──────────────────────────────
app.get("/analises-restantes/:userId", async function(req, res) {
  try {
    var u = await dbGetUser(req.params.userId);
    if (!u) return res.status(404).json({ erro:"Usuario nao encontrado." });
    var restantes = analisesRestantes(u);
    res.json({
      plano: planoVigente(u),
      analisesUsadas: u.analises_usadas||u.analisesUsadas||0,
      analisesRestantes: restantes,
      limite: LIMITES[planoVigente(u)]||LIMITES.gratuito,
      videosUsados: u.videos_usados||u.videosUsados||0,
      videosRestantes: videosRestantes(u),
      limiteVideo: VIDEO_LIMITES[planoVigente(u)]||2,
      // Data ate a qual a assinatura vale. O app mostra isso para o assinante
      // ("renova em 20/10"), que e a informacao que ele procura quando abre a
      // tela de plano — e tambem o que evita a surpresa da cobranca.
      expiraEm: u.plano_expira_em || u.planoExpiraEm || null,
      // So o PIX nao renova sozinho. O app usa isto para avisar antes de
      // vencer; para Google Play e cartao a renovacao e automatica.
      origemPlano: u.plano_origem || null,
      renovaSozinho: (u.plano_origem || null) !== "pix"
    });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── INCREMENTAR ANÁLISE ───────────────────────────────────────
// ── NAO DEBITA MAIS (20/09/2026) ─────────────────────────────────
// Este endpoint existia para o app avisar "gastei uma analise". Isso punha o
// controle de consumo nas maos do cliente — ver o comentario em
// debitarAnalise(). Agora quem debita e o servidor, no momento em que a
// analise fica pronta.
//
// O endpoint CONTINUA existindo e respondendo o estado atual de proposito:
// os aparelhos em campo tem o app antigo guardado no cache do service
// worker, e esses vao seguir chamando aqui por semanas. Se ele ainda
// debitasse, o produtor com app antigo gastaria DUAS analises por foto — uma
// no servidor e outra aqui. Devolver so o estado atual mantem o contador da
// tela certo em qualquer versao do app, velha ou nova.
app.post("/incrementar-analise", async function(req, res) {
  var userId = req.body.userId;
  if (!userId) return res.json({ ok:true });
  var atualizado = await dbGetUser(userId);
  if (!atualizado) return res.status(404).json({ erro:"Conta nao encontrada.", precisaCadastro:true });
  res.json({
    ok:true,
    plano: planoVigente(atualizado),
    analisesUsadas: (atualizado&&(atualizado.analises_usadas||atualizado.analisesUsadas))||0,
    analisesRestantes: atualizado ? analisesRestantes(atualizado) : null,
    limite: LIMITES[planoVigente(atualizado)]||LIMITES.gratuito
  });
});

// ── INCREMENTAR VIDEO (sub-limite) ──────────────────────────────
// Chamar DEPOIS de /incrementar-analise (ou /salvar-analise) na mesma analise
// de video, nessa ordem, para o reset mensal funcionar corretamente.
// Mesmo caso do /incrementar-analise: o debito do video agora acontece no
// servidor, dentro de debitarAnalise(). Mantido para o app antigo em cache.
app.post("/incrementar-video", async function(req, res) {
  var userId = req.body.userId;
  if (!userId) return res.json({ ok:true });
  var u = await dbGetUser(userId);
  if (u && videosRestantes(u) <= 0) {
    return res.status(403).json({ erro:"Limite de videos do plano atingido neste mes.", semVideos:true });
  }
  // NAO debita mais: debitarAnalise(userId,"video") ja fez isso no servidor
  // quando a analise de video ficou pronta. Se debitasse aqui tambem, o
  // produtor com app antigo em cache gastaria DOIS videos por gravacao.
  res.json({ ok:true, videosRestantes: u ? videosRestantes(u) : null });
});

// ── SALVAR ANÁLISE NO SERVIDOR ────────────────────────────────
app.post("/salvar-analise", async function(req, res) {
  var userId      = req.body.userId;
  var talhaoId    = req.body.talhaoId;
  var diagnosticos= req.body.diagnosticos||[];
  var fotoThumb   = req.body.fotoThumb||"";
  var regiao      = req.body.regiao||"";
  if (!userId) return res.status(400).json({ erro:"userId obrigatorio" });
  try {
    await dbSalvarAnalise(userId, talhaoId, diagnosticos, fotoThumb, regiao);
    // NAO debita mais (20/09/2026). Guardar a analise no historico do talhao
    // nao e um consumo novo: a cota ja foi debitada no servidor quando a
    // analise foi produzida (ver debitarAnalise). Como o app chama este
    // endpoint depois de cada analise, manter o debito aqui faria o produtor
    // gastar DUAS analises por foto.
    res.json({ ok:true });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── SALVAR/ATUALIZAR TALHÃO ───────────────────────────────────
app.post("/salvar-talhao", async function(req, res) {
  var userId  = req.body.userId;
  var talhao  = req.body.talhao;
  if (!userId || !talhao) return res.status(400).json({ erro:"userId e talhao obrigatorios" });
  if (pool) {
    try {
      await pool.query(`
        INSERT INTO talhoes (id,user_id,nome,variedade,idade,area,analises)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (id) DO UPDATE SET
          nome=EXCLUDED.nome, variedade=EXCLUDED.variedade,
          idade=EXCLUDED.idade, area=EXCLUDED.area,
          analises=EXCLUDED.analises, atualizado_em=NOW()
      `, [talhao.id, userId, talhao.nome, talhao.variedade||"",
          talhao.idade||null, talhao.area||null, JSON.stringify(talhao.analises||[])]);
      res.json({ ok:true });
    } catch(e) { res.status(500).json({ erro:e.message }); }
  } else {
    res.json({ ok:true, aviso:"sem banco de dados" });
  }
});

// ── BUSCAR TALHÕES DO USUÁRIO ─────────────────────────────────
app.get("/talhoes/:userId", async function(req, res) {
  var userId = req.params.userId;
  if (pool) {
    try {
      var r = await pool.query("SELECT * FROM talhoes WHERE user_id=$1 ORDER BY criado_em ASC", [userId]);
      res.json({ talhoes: r.rows.map(function(t){
        return { id:t.id, nome:t.nome, variedade:t.variedade, idade:t.idade, area:t.area, analises:t.analises||[], criadoEm:t.criado_em };
      })});
    } catch(e) { res.status(500).json({ erro:e.message }); }
  } else {
    res.json({ talhoes:[], aviso:"sem banco de dados" });
  }
});

// ── BUSCAR HISTÓRICO DO USUÁRIO ───────────────────────────────
app.get("/historico/:userId", async function(req, res) {
  var userId = req.params.userId;
  var limit  = parseInt(req.query.limit)||20;
  if (pool) {
    try {
      var r = await pool.query(
        "SELECT id,talhao_id,diagnosticos,regiao,criado_em FROM analises WHERE user_id=$1 ORDER BY criado_em DESC LIMIT $2",
        [userId, limit]
      );
      res.json({ analises: r.rows });
    } catch(e) { res.status(500).json({ erro:e.message }); }
  } else {
    res.json({ analises:[] });
  }
});

// ── ADMIN: LISTAR USUÁRIOS ────────────────────────────────────
app.get("/usuarios", async function(req, res) {
  if (!adminAutorizado(req)) return res.status(401).json({ erro:"Nao autorizado" });
  try {
    if (pool) {
      var r = await pool.query("SELECT user_id,nome,celular,email,regiao,plano,analises_usadas,mes_reset,criado_em FROM usuarios ORDER BY criado_em DESC");
      return res.json({ total:r.rows.length, usuarios:r.rows });
    }
    res.json({ total:Object.keys(usuariosMemoria).length, usuarios:Object.values(usuariosMemoria) });
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── ADMIN: QUEM TENTOU PAGAR (13/10/2026) ────────────────────────
// Caso real: a Atividade do Mercado Pago mostrava 4 PIX cancelados no nome de
// "Produtor Rural" e o Dinho nao tinha como saber quem eram. O nome generico
// era bug do app (ver gerarPix no index.html), mas a identidade de verdade
// SEMPRE esteve aqui: o PIX leva o user_id, e o cadastro guarda nome e
// celular. Esta pagina so junta as duas tabelas.
//
// Pagina HTML, nao JSON, porque e aberta no navegador do celular. Protegida
// pela mesma ADMIN_SENHA dos outros endpoints de admin: ela mostra nome,
// celular e e-mail de clientes.
function escHtml(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){
    return { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c];
  });
}
app.get("/admin/quem-tentou-pagar", async function(req, res) {
  if (!adminAutorizado(req)) return res.status(401).send("Nao autorizado.");
  if (!pool) return res.send("Sem banco Postgres configurado.");
  try {
    var pg = await pool.query(
      "SELECT p.id, p.plano_id, p.status, p.valor, p.origem, p.criado_em, " +
      "       u.nome, u.celular, u.email, u.plano AS plano_atual " +
      "FROM pagamentos p LEFT JOIN usuarios u ON u.user_id = p.user_id " +
      "ORDER BY p.criado_em DESC LIMIT 60"
    );
    var cad = await pool.query(
      "SELECT nome, celular, email, plano, analises_usadas, criado_em " +
      "FROM usuarios ORDER BY criado_em DESC LIMIT 60"
    );
    // PIX nao renova sozinho. Quem vence nos proximos 7 dias (ou venceu ha
    // ate 3, ainda dentro da carencia) aparece aqui com a mensagem de
    // WhatsApp ja escrita — um toque e ela abre pronta para enviar.
    var venc = await pool.query(
      "SELECT nome, celular, plano, plano_expira_em FROM usuarios " +
      "WHERE plano_origem='pix' AND plano_expira_em IS NOT NULL " +
      "AND plano_expira_em BETWEEN NOW() - INTERVAL '3 days' AND NOW() + INTERVAL '7 days' " +
      "ORDER BY plano_expira_em ASC LIMIT 60"
    );

    function quando(d) {
      try { return new Date(d).toLocaleString("pt-BR", { timeZone:"America/Sao_Paulo" }); }
      catch(e) { return String(d); }
    }
    function zap(cel) {
      var n = String(cel || "").replace(/[^0-9]/g, "");
      if (n.length < 10) return escHtml(cel || "—");
      return '<a href="https://wa.me/55' + n + '">' + escHtml(cel) + '</a>';
    }
    var STATUS = { pending:"Não pagou", approved:"Pago", authorized:"Pago",
                   cancelled:"Cancelado", rejected:"Recusado", expired:"Expirou" };

    var linhasPg = pg.rows.map(function(r){
      return "<tr><td>" + quando(r.criado_em) + "</td><td>" + escHtml(r.nome || "(sem cadastro)") +
             "</td><td>" + zap(r.celular) + "</td><td>" + escHtml(r.plano_id) +
             "</td><td>" + escHtml(STATUS[r.status] || r.status) +
             "</td><td>" + escHtml(r.origem || "pix") + "</td></tr>";
    }).join("");
    var NOMES_PLANO = { basico:"Básico", pro:"Pro", premium:"Premium" };
    var linhasVenc = venc.rows.map(function(r){
      var dt = new Date(r.plano_expira_em);
      var dia = dt.toLocaleDateString("pt-BR", { timeZone:"America/Sao_Paulo" });
      var primeiroNome = String(r.nome || "").trim().split(/\s+/)[0] || "";
      var jaVenceu = dt.getTime() < Date.now();
      var msg = "Olá" + (primeiroNome ? ", " + primeiroNome : "") + "! Aqui é do Doutor Café. " +
        "Seu Plano " + (NOMES_PLANO[r.plano] || r.plano) + (jaVenceu ? " venceu em " : " vence em ") + dia +
        ". Como o pagamento foi por PIX, ele não renova sozinho. Para continuar com suas análises, " +
        "é só abrir o app e renovar: https://doutor-cafe-app.vercel.app";
      var n = String(r.celular || "").replace(/[^0-9]/g, "");
      var botao = n.length >= 10
        ? '<a href="https://wa.me/55' + n + '?text=' + encodeURIComponent(msg) + '">Enviar aviso</a>'
        : "sem celular";
      return "<tr><td>" + escHtml(dia) + (jaVenceu ? " (venceu)" : "") + "</td><td>" + escHtml(r.nome) +
             "</td><td>" + escHtml(NOMES_PLANO[r.plano] || r.plano) + "</td><td>" + botao + "</td></tr>";
    }).join("");
    var linhasCad = cad.rows.map(function(r){
      return "<tr><td>" + quando(r.criado_em) + "</td><td>" + escHtml(r.nome) +
             "</td><td>" + zap(r.celular) + "</td><td>" + escHtml(r.plano) +
             "</td><td>" + escHtml(r.analises_usadas || 0) + "</td></tr>";
    }).join("");

    res.set("Cache-Control", "no-store");
    res.send('<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
      '<title>Quem tentou pagar</title><style>' +
      'body{font-family:system-ui,sans-serif;margin:16px;color:#222;background:#fafaf7}' +
      'h2{font-size:18px;margin:22px 0 8px}p{font-size:13px;color:#666;margin:0 0 10px}' +
      '.t{overflow-x:auto}table{border-collapse:collapse;font-size:13px;min-width:560px}' +
      'td,th{border-bottom:1px solid #ddd;padding:7px 8px;text-align:left;white-space:nowrap}' +
      'th{background:#eee}a{color:#1a5c2a;font-weight:600}</style></head><body>' +
      '<h2>PIX vencendo</h2><p>Pagaram por PIX e o plano vence nos próximos 7 dias. Toque em "Enviar aviso": o WhatsApp abre com a mensagem pronta.</p>' +
      '<div class="t"><table><tr><th>Vence</th><th>Nome</th><th>Plano</th><th>WhatsApp</th></tr>' +
      (linhasVenc || '<tr><td colspan="4">Ninguém vencendo agora.</td></tr>') + '</table></div>' +
      '<h2>Tentativas de pagamento</h2><p>Toque no celular para abrir o WhatsApp. "Não pagou" = gerou o PIX e não concluiu.</p>' +
      '<div class="t"><table><tr><th>Quando</th><th>Nome</th><th>Celular</th><th>Plano</th><th>Situação</th><th>Meio</th></tr>' +
      (linhasPg || '<tr><td colspan="6">Nenhuma ainda.</td></tr>') + '</table></div>' +
      '<h2>Cadastros recentes</h2><p>Quem baixou e se cadastrou. Quem baixou e não se cadastrou não aparece em lugar nenhum.</p>' +
      '<div class="t"><table><tr><th>Quando</th><th>Nome</th><th>Celular</th><th>Plano</th><th>Análises</th></tr>' +
      (linhasCad || '<tr><td colspan="5">Nenhum ainda.</td></tr>') + '</table></div></body></html>');
  } catch(e) {
    console.error("/admin/quem-tentou-pagar:", e.message);
    res.status(500).send("Erro ao montar a lista: " + escHtml(e.message));
  }
});

// ── ADMIN: DEFINIR PLANO DE UM USUARIO (por CPF) ───────────────
// Libera/ajusta o plano de qualquer conta sem precisar de deploy.
// Ex (plano admin = analises praticamente infinitas):
//   POST /admin/definir-plano  { "senha":"SUA_ADMIN_SENHA", "cpf":"00000000000", "plano":"admin" }
// Planos validos: gratuito, basico, pro, premium, admin
app.post("/admin/definir-plano", async function(req, res) {
  var senha = req.body.senha || req.query.senha;
  if (!ADMIN_SENHA || senha !== ADMIN_SENHA) return res.status(401).json({ erro:"Nao autorizado" });

  var cpf = (req.body.cpf || "").replace(/[^0-9]/g, "");
  var plano = (req.body.plano || "").trim().toLowerCase();
  var PLANOS_VALIDOS = ["gratuito", "basico", "pro", "premium", "admin"];

  if (cpf.length !== 11) return res.status(400).json({ erro:"CPF invalido (11 digitos)." });
  if (PLANOS_VALIDOS.indexOf(plano) === -1) return res.status(400).json({ erro:"Plano invalido.", planos_validos: PLANOS_VALIDOS });

  try {
    var u = await dbGetUserByCPF(cpf);
    if (!u) return res.status(404).json({ erro:"Nenhum usuario com esse CPF." });
    var userId = u.user_id || u.userId;
    await dbAtualizarPlano(userId, plano, plano === "admin" ? "admin_manual" : "", undefined, "admin");
    res.json({
      ok: true,
      userId: userId,
      nome: u.nome,
      plano_novo: plano,
      limite_analises: LIMITES[plano],
      limite_videos: VIDEO_LIMITES[plano]
    });
  } catch(e) {
    res.status(500).json({ erro:e.message });
  }
});

// ── ADMIN: RELATORIO DE CUSTO REAL DA API ──────────────────────
// Mostra custo estimado por tipo de analise, total geral, e ranking de
// usuarios que mais geram custo. Use ?dias=30 para mudar a janela (padrao 30).
app.get("/custo-api", async function(req, res) {
  if (!adminAutorizado(req)) return res.status(401).json({ erro:"Nao autorizado" });
  if (!pool) return res.json({ erro:"Sem banco de dados conectado." });
  try {
    var dias = parseInt(req.query.dias) || 30;
    var porTipo = await pool.query(
      `SELECT tipo, modelo, COUNT(*) as qtd,
              SUM(input_tokens) as input_total, SUM(output_tokens) as output_total,
              SUM(cache_creation_tokens) as cache_write_total, SUM(cache_read_tokens) as cache_read_total,
              ROUND(SUM(custo_usd_est)::numeric, 4) as custo_total_usd,
              ROUND(AVG(custo_usd_est)::numeric, 5) as custo_medio_usd
       FROM uso_api
       WHERE criado_em >= NOW() - ($1 || ' days')::interval
       GROUP BY tipo, modelo ORDER BY custo_total_usd DESC`,
      [dias]
    );
    var totalGeral = await pool.query(
      `SELECT COUNT(*) as total_analises, ROUND(SUM(custo_usd_est)::numeric, 4) as custo_total_usd
       FROM uso_api WHERE criado_em >= NOW() - ($1 || ' days')::interval`,
      [dias]
    );
    var topUsuarios = await pool.query(
      `SELECT user_id, COUNT(*) as qtd, ROUND(SUM(custo_usd_est)::numeric, 4) as custo_usd
       FROM uso_api WHERE criado_em >= NOW() - ($1 || ' days')::interval
       GROUP BY user_id ORDER BY custo_usd DESC LIMIT 15`,
      [dias]
    );
    var totalUsd = parseFloat(totalGeral.rows[0].custo_total_usd) || 0;
    res.json({
      periodo_dias: dias,
      total_analises: parseInt(totalGeral.rows[0].total_analises),
      custo_total_usd: totalUsd,
      custo_total_brl_estimado: Math.round(totalUsd * 5.30 * 100) / 100,
      por_tipo: porTipo.rows,
      top_15_usuarios_por_custo: topUsuarios.rows
    });
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── WEBHOOK MERCADO PAGO ──────────────────────────────────────
// ── ASSINATURA DO MERCADO PAGO: resolve o dono e ativa ───────────
// CRIADO 18/09/2026. O webhook abaixo so tratava type "payment" — que e a
// notificacao de pagamento AVULSO (o caso do Pix). Assinatura recorrente
// notifica em outros topicos ("preapproval"/"subscription_preapproval" na
// autorizacao e "subscription_authorized_payment" a cada cobranca), e esses
// caiam no vazio. Somado a falta do external_reference, nenhuma assinatura
// feita pelo site jamais ativou sozinha.
async function ativarAssinaturaMP(preapprovalId, origem, planoIdConhecido) {
  var r = await fetch("https://api.mercadopago.com/preapproval/" + encodeURIComponent(preapprovalId), {
    headers: { "Authorization":"Bearer "+MP_TOKEN }
  });
  var a = await r.json();
  if (!a || a.error) { console.error("MP preapproval "+preapprovalId+" nao lido:", JSON.stringify(a).substr(0,200)); return; }

  // external_reference e o userId que gravamos ao criar a assinatura.
  var userId = a.external_reference || null;
  if (!userId && pool) {
    // Rede de seguranca: assinaturas criadas ANTES desta correcao (pelos
    // links estaticos) nao tem external_reference. Tentamos achar pelo
    // registro pendente e, por ultimo, pelo email do pagador.
    try {
      var rp = await pool.query("SELECT user_id FROM pagamentos WHERE id=$1 LIMIT 1", [String(preapprovalId)]);
      if (rp.rows[0]) userId = rp.rows[0].user_id;
      if (!userId && a.payer_email) {
        var re = await pool.query("SELECT user_id FROM usuarios WHERE LOWER(email)=LOWER($1) ORDER BY criado_em DESC LIMIT 1", [a.payer_email]);
        if (re.rows[0]) userId = re.rows[0].user_id;
      }
    } catch(eB) { console.error("MP: busca de dono falhou:", eB.message); }
  }
  if (!userId) {
    // Nao adivinhamos. Fica registrado para resolver manualmente com
    // /admin/definir-plano, e o produtor nao fica sem resposta.
    console.error("⚠️ MP: assinatura", preapprovalId, "aprovada mas SEM dono identificavel. Email do pagador:", a.payer_email||"(nao informado)", "— ative manualmente por /admin/definir-plano.");
    return;
  }

  var planoId = null;
  if (pool) {
    try {
      var rpl = await pool.query("SELECT plano_id FROM pagamentos WHERE id=$1 AND plano_id IS NOT NULL LIMIT 1", [String(preapprovalId)]);
      if (rpl.rows[0]) planoId = rpl.rows[0].plano_id;
    } catch(e) {}
  }
  // Assinatura criada pelo formulario na nossa tela nao tem
  // preapproval_plan_id (o valor vai inline, vindo de PLANOS). Quem chamou
  // sabe qual plano e; usar isso evita depender do INSERT ter dado certo.
  if (!planoId && planoIdConhecido && PLANOS[planoIdConhecido]) planoId = planoIdConhecido;
  if (!planoId) {
    // Sem registro previo: descobre pelo plano do Mercado Pago.
    var idPlanoMP = a.preapproval_plan_id;
    Object.keys(MP_PLAN_IDS).forEach(function(k){ if (MP_PLAN_IDS[k] === idPlanoMP) planoId = k; });
  }
  if (!planoId) {
    console.error("⚠️ MP: nao identifiquei o plano da assinatura", preapprovalId, "— ative manualmente.");
    return;
  }

  var status = a.status;  // authorized | paused | cancelled | pending
  var tipo = planoId.indexOf("premium")>-1?"premium":planoId.indexOf("pro")>-1?"pro":"basico";

  if (status === "authorized") {
    // Passa a expiracao atual para que uma renovacao (ou um segundo
    // pagamento no mesmo periodo) SOME ao que ja foi pago, em vez de
    // recomecar de hoje e encurtar o que o produtor tem direito.
    var uMP = await dbGetUser(userId);
    var novaExp = expiracaoMP(planoId, uMP && (uMP.plano_expira_em || uMP.planoExpiraEm));
    await dbAtualizarPlano(userId, tipo, planoId, novaExp, "mp_assinatura");
    if (pool) {
      try {
        await pool.query(
          "INSERT INTO pagamentos (id,user_id,plano_id,status,valor) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET status='approved'",
          [String(preapprovalId), userId, planoId, "approved", (PLANOS[planoId]||{}).valor||0]
        );
      } catch(e) {}
    }
    console.log("✅ [MP "+origem+"] Plano", tipo, "ativado para", userId, "| vence em", novaExp.toISOString());
  } else if (status === "cancelled") {
    // Mesmo criterio do Google Play: cancelar a renovacao NAO tira o que ja
    // foi pago. O acesso segue ate a data de expiracao ja gravada, e cai
    // sozinho por planoVigente(). Nada a fazer aqui alem de registrar.
    console.log("ℹ️ [MP "+origem+"] Assinatura cancelada por", userId, "— acesso mantido ate a data ja paga.");
  } else {
    console.log("ℹ️ [MP "+origem+"] Assinatura", preapprovalId, "com status", status, "— nenhuma mudanca de plano.");
  }
}

// ── REDE DE SEGURANCA PARA PAGAMENTO QUE TRAVOU (24/09/2026) ─────
// O Google Play ja tinha duas redes: o RTDN e a reconciliacao no boot do app.
// O Mercado Pago nao tinha NENHUMA. Se o webhook se perdesse — Pub/Sub mal
// configurado nao existe aqui, mas servidor reiniciando, rede instavel ou uma
// notificacao entregue enquanto o Railway acordava, sim — o pagamento ficava
// "pending" na tabela para sempre. Ninguem era avisado: nem o produtor, que
// pagou e nao recebeu, nem o Dinho, que so descobriria por reclamacao.
//
// Isto aqui varre os pendentes e pergunta ao Mercado Pago o que aconteceu com
// cada um. E o que torna o caminho do cartao seguro de ligar mesmo sem ter
// 100% de certeza do webhook: se a notificacao falhar, esta varredura ativa o
// plano em ate 10 minutos, sozinha.
//
// Janela: de 3 minutos (para nao brigar com o webhook, que costuma chegar
// antes) ate 7 dias (depois disso o produtor ja desistiu ou pediu estorno, e
// o caso e de atendimento humano, nao de automacao).
async function reconciliarPendentesMP(origem) {
  if (!pool || !MP_TOKEN) return { verificados:0, ativados:0 };
  var verificados = 0, ativados = 0;
  try {
    var r = await pool.query(
      "SELECT id, user_id FROM pagamentos " +
      "WHERE status='pending' AND origem='mp_assinatura' " +
      "AND criado_em < NOW() - INTERVAL '3 minutes' " +
      "AND criado_em > NOW() - INTERVAL '7 days' " +
      "ORDER BY criado_em DESC LIMIT 30"
    );
    for (var i = 0; i < r.rows.length; i++) {
      verificados++;
      var antes = await dbGetUser(r.rows[i].user_id);
      var planoAntes = antes ? planoVigente(antes) : "gratuito";
      try {
        await ativarAssinaturaMP(r.rows[i].id, origem || "varredura");
        var depois = await dbGetUser(r.rows[i].user_id);
        if (depois && planoVigente(depois) !== planoAntes) ativados++;
      } catch(e) {
        console.error("Varredura MP: falhou em", r.rows[i].id, "-", e.message);
      }
    }
    if (verificados) {
      console.log("🔁 [MP varredura] " + verificados + " pendente(s) conferido(s), " + ativados + " ativado(s).");
    }
    // Pendente antigo que continua pendente e caso para atendimento humano.
    var velhos = await pool.query(
      "SELECT COUNT(*)::int AS n FROM pagamentos " +
      "WHERE status='pending' AND origem='mp_assinatura' " +
      "AND criado_em < NOW() - INTERVAL '1 day' AND criado_em > NOW() - INTERVAL '7 days'"
    );
    if (velhos.rows[0] && velhos.rows[0].n > 0) {
      console.error("⚠️ ATENCAO: " + velhos.rows[0].n + " assinatura(s) do Mercado Pago pendente(s) ha mais de 24h. " +
        "Pode ser produtor que pagou e nao recebeu. Confira no painel do Mercado Pago e libere por /admin/definir-plano.");
    }
  } catch(e) {
    console.error("Varredura MP falhou:", e.message);
  }
  return { verificados: verificados, ativados: ativados };
}

// A cada 10 minutos. Barato: so roda se houver linha pendente, e a consulta e
// limitada a 30 por vez.
setInterval(function(){ reconciliarPendentesMP("automatica"); }, 10 * 60 * 1000);

// ── O PRODUTOR PODE SE RESGATAR SOZINHO ──────────────────────────
// Sem isto, quem pagasse e nao recebesse teria que mandar WhatsApp e esperar
// alguem olhar. Com isto, ele toca um botao no app e a conferencia acontece
// na hora — e a maioria dos casos (webhook perdido) se resolve ali mesmo,
// sem virar atendimento.
app.post("/conferir-meu-pagamento", async function(req, res) {
  var userId = (req.body.userId || "").trim();
  if (!userId) return res.status(400).json({ erro:"userId obrigatorio." });
  if (!checkCobrancaRate("conf|" + userId + "|" + ipDaReq(req))) {
    return res.status(429).json({ erro:"Aguarde alguns minutos antes de conferir de novo." });
  }
  try {
    var antes = await dbGetUser(userId);
    var planoAntes = antes ? planoVigente(antes) : "gratuito";

    if (pool && MP_TOKEN) {
      var r = await pool.query(
        "SELECT id FROM pagamentos WHERE user_id=$1 AND status='pending' AND origem='mp_assinatura' " +
        "AND criado_em > NOW() - INTERVAL '7 days' ORDER BY criado_em DESC LIMIT 5",
        [userId]
      );
      for (var i = 0; i < r.rows.length; i++) {
        try { await ativarAssinaturaMP(r.rows[i].id, "pedido do produtor"); }
        catch(e) { console.error("Conferencia pedida pelo produtor falhou em", r.rows[i].id, "-", e.message); }
      }
    }

    var depois = await dbGetUser(userId);
    var planoDepois = depois ? planoVigente(depois) : "gratuito";
    var liberou = planoDepois !== "gratuito" && planoDepois !== planoAntes;

    res.json({
      ok: true,
      liberou: liberou,
      plano: planoDepois,
      mensagem: liberou
        ? "Pagamento confirmado! Seu plano foi liberado."
        : (planoDepois !== "gratuito"
            ? "Seu plano ja esta ativo."
            : "Ainda nao encontramos o pagamento. Se voce ja pagou, fale com a gente no WhatsApp com o comprovante que liberamos na hora.")
    });
  } catch(e) {
    console.error("/conferir-meu-pagamento:", e.message);
    res.status(500).json({ erro:"Nao consegui conferir agora. Tente de novo em instantes." });
  }
});

app.post("/webhook-pagamento", async function(req, res) {
  console.log("Webhook MP:", JSON.stringify(req.body).substr(0,200));
  var data = req.body;

  // Topicos de ASSINATURA (recorrente). O Mercado Pago usa nomes diferentes
  // conforme a versao da integracao, entao aceitamos todos os conhecidos.
  var tipoMP = data.type || data.topic || "";
  var idMP = (data.data && data.data.id) || data.id || null;
  if (idMP && (tipoMP === "subscription_preapproval" || tipoMP === "preapproval")) {
    try { await ativarAssinaturaMP(idMP, tipoMP); }
    catch(e) { console.error("Webhook MP assinatura erro:", e.message); }
    return res.json({ ok:true });
  }
  // Cobranca recorrente aprovada: renova a validade da assinatura.
  if (idMP && tipoMP === "subscription_authorized_payment") {
    try {
      var rr = await fetch("https://api.mercadopago.com/authorized_payments/"+encodeURIComponent(idMP), {
        headers:{ "Authorization":"Bearer "+MP_TOKEN }
      });
      var ap = await rr.json();
      if (ap && ap.preapproval_id) await ativarAssinaturaMP(ap.preapproval_id, "renovacao");
    } catch(e) { console.error("Webhook MP renovacao erro:", e.message); }
    return res.json({ ok:true });
  }

  if (data.type === "payment" && data.data && data.data.id) {
    try {
      var r = await fetch("https://api.mercadopago.com/v1/payments/"+data.data.id, {
        headers: { "Authorization":"Bearer "+MP_TOKEN }
      });
      var pagamento = await r.json();
      if (pagamento.status === "approved" && pagamento.metadata) {
        var userId  = pagamento.metadata.user_id;
        var planoId = pagamento.metadata.plano_id;
        var tipo    = planoId && planoId.indexOf("premium")>-1?"premium":planoId && planoId.indexOf("pro")>-1?"pro":"basico";
        if (userId) await ativarPixAprovado(pagamento, "webhook");
      }
    } catch(e) { console.error("Webhook erro:", e.message); }
  }
  res.json({ ok:true });
});

// ── GERAR PIX ─────────────────────────────────────────────────
app.post("/gerar-pix", async function(req, res) {
  if (!checkCobrancaRate("pix|" + (req.body.userId||"") + "|" + ipDaReq(req))) {
    return res.status(429).json({ erro:"Muitas tentativas de PIX seguidas. Aguarde alguns minutos." });
  }

  var planoId = req.body.plano, userId = req.body.userId;
  var email   = req.body.email||"produtor@doutorcafe.app";
  var plano   = PLANOS[planoId];
  var nome    = req.body.nome||"Produtor Rural";
  var cpf     = (req.body.cpf||"").replace(/[^0-9]/g,"");
  if (!plano) return res.status(400).json({ erro:"Plano inválido" });

  // CPF PASSOU A SER OPCIONAL (31/08/2026). Antes o app exigia nome + CPF +
  // telefone antes de gerar o QR Code — tres campos digitados no celular, no
  // meio da lavoura, ANTES de o produtor ver qualquer coisa. Atrito enorme
  // num publico que ja tem dificuldade com formulario em tela pequena.
  //
  // O default anterior era o CPF "00000000000", que e invalido: se o Mercado
  // Pago validar o documento, mandar isso e PIOR do que nao mandar campo
  // nenhum. Agora so enviamos "identification" quando temos um CPF que passa
  // numa checagem basica (11 digitos e nao todos iguais). Se o MP exigir o
  // documento, ele responde com erro e o app pede o CPF so nesse momento —
  // ninguem digita nada a toa no caminho normal.
  function cpfPlausivel(v){ return v.length===11 && !/^(\d)\1{10}$/.test(v); }

  var payer = { email:email, first_name:nome.split(' ')[0], last_name:nome.split(' ').slice(1).join(' ')||"Rural" };
  if (cpfPlausivel(cpf)) payer.identification = { type:"CPF", number:cpf };

  var body = {
    transaction_amount: plano.valor, description: plano.nome, payment_method_id:"pix",
    payer: payer,
    metadata:{ plano_id:planoId, user_id:userId, analises:plano.analises },
    notification_url: BASE_URL+"/webhook-pagamento"
  };
  try {
    var r = await fetch("https://api.mercadopago.com/v1/payments", {
      method:"POST",
      headers:{ "Content-Type":"application/json", "Authorization":"Bearer "+MP_TOKEN, "X-Idempotency-Key":userId+"_"+planoId+"_"+Date.now() },
      body:JSON.stringify(body)
    });
    var d = await r.json();
    if (d.id && d.point_of_interaction) {
      if (pool) {
        try {
          await pool.query("INSERT INTO pagamentos (id,user_id,plano_id,status,valor,origem) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
            [String(d.id), userId, planoId, "pending", plano.valor, "pix"]);
        } catch(e) {}
      }
      res.json({ id:d.id, qr_code:d.point_of_interaction.transaction_data.qr_code, qr_code_base64:d.point_of_interaction.transaction_data.qr_code_base64, valor:plano.valor, plano:plano.nome });
    } else {
      // Se o Mercado Pago recusou por falta/invalidez do documento, sinalizamos
      // com precisaCpf:true para o app pedir o CPF APENAS nesse caso, em vez de
      // exigir de todo mundo por precaucao.
      var msg = JSON.stringify(d||{}).toLowerCase();
      var pedeDocumento = msg.indexOf("identification")!==-1 || msg.indexOf("payer.identification")!==-1 || msg.indexOf("document")!==-1 || msg.indexOf("cpf")!==-1;
      if (pedeDocumento && !cpfPlausivel(cpf)) {
        console.warn("Mercado Pago exigiu documento no PIX — pedindo CPF ao usuario. Resposta:", d && (d.message||d.error));
        return res.status(422).json({ erro:"Para gerar o PIX preciso do seu CPF.", precisaCpf:true });
      }
      res.status(500).json({ erro:"Erro ao gerar PIX", detalhe:d.message||d.error });
    }
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── ASSINATURA PELO SITE (Mercado Pago) ──────────────────────────
// CRIADO 18/09/2026, na auditoria comercial. O que existia antes:
//
// O app abria um link ESTATICO de checkout do Mercado Pago
// (.../subscriptions/checkout?preapproval_plan_id=XXXX), um link fixo por
// plano, igual para todo mundo. Esse link nao carrega NENHUMA identificacao
// do usuario. Quando o pagamento era aprovado, o webhook recebia a
// notificacao e procurava "pagamento.metadata.user_id" — que nunca existia,
// porque ninguem tinha colocado ali. Resultado: o plano NAO era ativado.
//
// Some-se a isso que o app, ao voltar do checkout, gravava o plano no
// localStorage por conta propria (ver verificarRetornoPagamento no
// index.html). Ou seja, o produtor pagava, via a tela dizer "Bem-vindo ao
// Plano Premium", e continuava travado nas analises do plano gratuito,
// porque o servidor — que e quem conta — nunca soube da compra.
//
// Cliente pagando e nao recebendo e o pior defeito possivel num app, e esse
// caminho estava assim para TODA venda feita fora do app Android.
//
// A correcao: criar a assinatura pela API, passando external_reference com
// o userId. Assim toda notificacao futura dessa assinatura diz a quem ela
// pertence. Se a API falhar, devolvemos o link estatico como ultimo recurso
// e sinalizamos isso na resposta, para o app avisar o produtor de que a
// ativacao pode nao ser automatica — melhor um aviso honesto do que uma
// tela alegre e uma conta travada.
// ── VALIDACAO COMUM AOS DOIS CAMINHOS DE CARTAO (24/09/2026) ─────
// Existem dois jeitos de assinar com cartao no site: o formulario na nossa
// propria tela (/assinar-site-cartao) e o redirecionamento para o Mercado
// Pago (/assinar-site), que ficou como reserva. Os dois precisam EXATAMENTE
// das mesmas checagens — plano valido, dono identificavel, cartao liberado,
// e-mail e limite de tentativas.
//
// Estao aqui, numa funcao so, de proposito. Duplicar as checagens seria
// repetir o erro que esta auditoria inteira veio consertar: conserto aplicado
// num lugar e esquecido no irmao ao lado. Se amanha o cartao for desligado,
// os DOIS caminhos fecham juntos.
async function checarPedidoAssinaturaSite(req) {
  var planoId = (req.body.plano||"").trim();
  var userId  = (req.body.userId||"").trim();
  var email   = (req.body.email||"").trim();
  var plano   = PLANOS[planoId];

  if (!plano)  return { status:400, corpo:{ erro:"Plano invalido.", planos_validos:Object.keys(PLANOS) } };
  if (!userId) return { status:400, corpo:{ erro:"userId obrigatorio — sem ele nao ha como ativar o plano depois do pagamento." } };

  // Barreira no SERVIDOR, nao so no botao: esconder o botao evita que o
  // produtor comum chegue aqui, mas nao impede um link antigo, um favorito
  // guardado ou uma versao do app presa no cache de continuar chamando.
  // Enquanto o caminho nao estiver provado, ninguem paga por ele sem querer.
  var modoTesteCartao = String(req.body.modoTeste || req.query.cartao || "") === "teste";
  if (!CARTAO_SITE_ATIVO && !modoTesteCartao) {
    return { status:503, corpo:{
      erro: "A assinatura por cartao no site esta em testes. Assine pelo app do Doutor Cafe no Android, ou pague por PIX aqui mesmo.",
      cartaoDesligado: true
    } };
  }

  if (!email) {
    var uSemEmail = await dbGetUser(userId);
    email = (uSemEmail && uSemEmail.email) ? String(uSemEmail.email).trim() : "";
  }
  if (!email || email.indexOf("@") < 0) {
    return { status:400, corpo:{
      erro: "Para assinar pelo site precisamos do seu e-mail — e nele que o Mercado Pago envia o comprovante e o aviso de renovacao.",
      precisaEmail: true
    } };
  }
  if (!checkCobrancaRate(userId + "|" + ipDaReq(req))) {
    return { status:429, corpo:{ erro:"Muitas tentativas de assinatura. Aguarde alguns minutos." } };
  }
  return { ok:true, planoId:planoId, plano:plano, userId:userId, email:email, modoTeste:modoTesteCartao };
}

// Traduz a recusa do Mercado Pago para uma frase que o produtor entenda. O
// texto cru vem em ingles e as vezes so com um codigo; mostrar aquilo na tela
// de quem esta com o cartao na mao nao ajuda ninguem a resolver.
function mensagemErroMP(d) {
  var txt = "";
  try {
    if (d && d.cause && d.cause[0]) txt = d.cause[0].description || d.cause[0].code || "";
    if (!txt && d && d.message) txt = d.message;
    if (!txt && d && d.error) txt = d.error;
  } catch(e) {}
  var t = String(txt).toLowerCase();
  if (t.indexOf("collector") > -1 || t.indexOf("same") > -1)
    return "Esse cartao ou e-mail pertence a mesma conta que recebe o pagamento. Use um e-mail e um cartao diferentes.";
  if (t.indexOf("token") > -1)
    return "Os dados do cartao expiraram antes de terminar. Preencha de novo, por favor.";
  if (t.indexOf("email") > -1)
    return "O Mercado Pago nao aceitou esse e-mail. Confira se esta escrito certo.";
  if (t.indexOf("amount") > -1)
    return "Houve um problema com o valor da assinatura. Avise o suporte pelo WhatsApp.";
  return "Nao consegui concluir a assinatura com esse cartao. Confira os dados ou tente outro cartao.";
}

// ── CARTAO NA PROPRIA TELA, SEM SAIR DO SITE (24/09/2026) ────────
// Antes, assinar com cartao levava o produtor para DUAS telas do Mercado
// Pago: o resumo do plano e depois o formulario. Cada tela a mais e gente
// que desiste no meio, ainda mais em celular e internet de lavoura.
//
// Aqui o formulario fica na nossa tela. O numero do cartao vai do celular
// DIRETO para o Mercado Pago (pela chave publica) e volta como um token
// descartavel — este servidor nunca ve, nunca guarda e nunca registra o
// numero do cartao. Com o token, criamos a assinatura ja autorizada.
//
// ATENCAO ao que "autorizada" significa: o Mercado Pago autoriza a assinatura
// na hora, mas a primeira cobranca cai em ate 1 hora. Liberamos o plano na
// hora mesmo assim — segurar o acesso de quem acabou de digitar o cartao
// seria pior. Se a cobranca falhar depois, o Mercado Pago tenta de novo por
// ate 10 dias e avisa no webhook; ai o plano cai sozinho na data de
// vencimento, pela mesma regra de sempre (planoVigente). A exposicao maxima
// e um mes de um plano — menos do que perder o cliente na segunda tela.
//
// O caminho antigo continua inteiro em /assinar-site, como reserva: se o SDK
// do Mercado Pago nao carregar, se a chave publica nao estiver configurada ou
// se este endpoint falhar, o app manda o produtor para la automaticamente.
app.post("/assinar-site-cartao", async function(req, res) {
  var v = await checarPedidoAssinaturaSite(req);
  if (!v.ok) return res.status(v.status).json(v.corpo);

  var cardTokenId = String(req.body.cardTokenId || "").trim();
  if (!cardTokenId) {
    return res.status(400).json({ erro:"Faltaram os dados do cartao.", usarRedirecionamento:true });
  }
  if (!MP_TOKEN) {
    return res.status(503).json({ erro:"Pagamento indisponivel no momento.", usarRedirecionamento:true });
  }

  var anual = v.planoId.indexOf("anual") > -1;
  var corpo = {
    reason: "Doutor Cafe — " + v.plano.nome,
    // external_reference e o que amarra a assinatura ao usuario. Sem ele a
    // notificacao do Mercado Pago chega sem dizer de quem e.
    external_reference: v.userId,
    payer_email: v.email,
    card_token_id: cardTokenId,
    status: "authorized",
    back_url: "https://doutor-cafe-app.vercel.app?pagamento=retorno",
    // O valor vem de PLANOS, a mesma fonte que o teste-valores compara com o
    // preco mostrado no app. Nao ha plano cadastrado no Mercado Pago para
    // sair do lugar sem ninguem perceber.
    auto_recurring: {
      frequency: 1,
      frequency_type: anual ? "years" : "months",
      transaction_amount: v.plano.valor,
      currency_id: "BRL"
    }
  };

  try {
    var r = await fetch("https://api.mercadopago.com/preapproval", {
      method:"POST",
      headers:{ "Content-Type":"application/json", "Authorization":"Bearer "+MP_TOKEN },
      body: JSON.stringify(corpo)
    });
    var d = await r.json();

    if (!r.ok || !d || !d.id) {
      console.error("/assinar-site-cartao: Mercado Pago recusou:", JSON.stringify(d).substr(0,400));
      return res.status(400).json({ erro: mensagemErroMP(d), usarRedirecionamento:true });
    }

    // Grava o pendente ANTES de ativar, pelos mesmos motivos do outro
    // caminho: e por essa linha que a varredura de 10 em 10 minutos e o botao
    // "ja paguei" encontram a assinatura se algo travar daqui para a frente.
    if (pool) {
      try {
        await pool.query(
          "INSERT INTO pagamentos (id,user_id,plano_id,status,valor,origem) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
          [String(d.id), v.userId, v.planoId, "pending", v.plano.valor, "mp_assinatura"]
        );
        await pool.query(
          "UPDATE usuarios SET email=$2, atualizado_em=NOW() WHERE user_id=$1 AND (email IS NULL OR email='')",
          [v.userId, v.email]
        );
      } catch(eIns) { console.error("/assinar-site-cartao: nao gravei o pendente:", eIns.message); }
    }

    // Reusa a MESMA funcao que o webhook usa. Nada de caminho paralelo para
    // ativar plano: o lugar onde o plano vira pago continua sendo um so.
    try { await ativarAssinaturaMP(String(d.id), "cartao na tela", v.planoId); }
    catch(eAt) { console.error("/assinar-site-cartao: ativacao falhou:", eAt.message); }

    var u = await dbGetUser(v.userId);
    var vigente = u ? planoVigente(u) : "gratuito";
    var liberou = vigente !== "gratuito";

    return res.json({
      ok: true,
      id: d.id,
      statusMP: d.status || "",
      plano: vigente,
      liberou: liberou,
      mensagem: liberou
        ? "Assinatura confirmada! Seu plano ja esta liberado."
        : "Recebemos sua assinatura. Se o plano nao aparecer em alguns minutos, toque em \"Ja paguei e nao liberou\"."
    });
  } catch(e) {
    console.error("/assinar-site-cartao erro:", e.message);
    return res.status(500).json({ erro:"Nao consegui falar com o Mercado Pago agora.", usarRedirecionamento:true });
  }
});

app.post("/assinar-site", async function(req, res) {
  var v = await checarPedidoAssinaturaSite(req);
  if (!v.ok) return res.status(v.status).json(v.corpo);
  var planoId = v.planoId, userId = v.userId, email = v.email, plano = v.plano;

  // ── POR QUE O E-MAIL E OBRIGATORIO (20/09/2026) ───────────────
  // O Mercado Pago EXIGE payer_email para criar uma assinatura, e no cadastro
  // do app o e-mail e OPCIONAL (so nome, CPF, celular e PIN sao validados).
  //
  // Sem esta checagem, o produtor que se cadastrou sem e-mail caia num buraco
  // silencioso: a API do Mercado Pago recusava a criacao, o codigo caia no
  // link estatico de emergencia — que e justamente o link SEM user_id —, ele
  // pagava e o plano nunca ativava. Era o bug original ressurgindo para uma
  // fatia grande dos usuarios, e escondido pelo proprio plano B.
  //
  // A checagem em si vive agora em checarPedidoAssinaturaSite, junto com as
  // outras, para valer igual nos dois caminhos de cartao.

  var ciclo = planoId.indexOf("anual") > -1 ? "anual" : "mensal";
  var linkEstatico = LINKS_MP_FALLBACK[planoId] || null;

  if (!MP_TOKEN) {
    return res.json({ url: linkEstatico, automatico:false, motivo:"Mercado Pago nao configurado no servidor." });
  }

  try {
    // ── SEM PLANO ASSOCIADO, COM PAGAMENTO PENDENTE (13/10/2026) ──
    // Antes este corpo mandava preapproval_plan_id SEM cartao. A documentacao
    // do Mercado Pago diz que assinatura COM plano associado "sempre devera
    // ser criada com seu card_token_id" — ou seja, a combinacao que usavamos
    // nao e a documentada. Se o MP recusasse, o codigo caia no link estatico,
    // que nao carrega o userId: o produtor pagava e o plano nao ativava
    // sozinho. Exatamente o bug de 18/09 voltando pela porta dos fundos.
    //
    // O fluxo documentado para "mandar o produtor pagar na tela do Mercado
    // Pago" e: sem plano, valor inline e status "pending". O valor vem de
    // PLANOS — a mesma fonte do formulario na tela e do teste-valores. Assim
    // os dois caminhos do cartao cobram do mesmo lugar, e ID de plano
    // cadastrado no painel nao pode mais ficar desatualizado sem ninguem ver.
    var corpo = {
      reason: "Doutor Cafe — " + plano.nome,
      // external_reference e o que amarra a assinatura ao usuario. E o campo
      // que faltava e que quebrava a ativacao inteira.
      external_reference: userId,
      payer_email: email || undefined,
      status: "pending",
      auto_recurring: {
        frequency: 1,
        frequency_type: ciclo === "anual" ? "years" : "months",
        transaction_amount: plano.valor,
        currency_id: "BRL"
      },
      back_url: "https://doutor-cafe-app.vercel.app?pagamento=retorno"
    };
    var r = await fetch("https://api.mercadopago.com/preapproval", {
      method:"POST",
      headers:{ "Content-Type":"application/json", "Authorization":"Bearer "+MP_TOKEN },
      body: JSON.stringify(corpo)
    });
    var d = await r.json();
    if (d && d.init_point) {
      if (pool) {
        try {
          await pool.query(
            "INSERT INTO pagamentos (id,user_id,plano_id,status,valor,origem) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
            [String(d.id), userId, planoId, "pending", plano.valor, "mp_assinatura"]
          );
          // Guarda o e-mail na conta: alem de evitar pedir de novo, ele e a
          // ultima rede para achar o dono de uma assinatura cujo
          // external_reference se perca (ver ativarAssinaturaMP).
          await pool.query(
            "UPDATE usuarios SET email=$2, atualizado_em=NOW() WHERE user_id=$1 AND (email IS NULL OR email='')",
            [userId, email]
          );
        } catch(eIns) { console.error("/assinar-site: nao gravei o pendente:", eIns.message); }
      }
      return res.json({ url:d.init_point, id:d.id, automatico:true, ciclo:ciclo });
    }
    console.error("/assinar-site: Mercado Pago nao devolveu init_point:", JSON.stringify(d).substr(0,300));
    return res.json({ url: linkEstatico, automatico:false, motivo:"Mercado Pago nao devolveu link de checkout." });
  } catch(e) {
    console.error("/assinar-site erro:", e.message);
    return res.json({ url: linkEstatico, automatico:false, motivo:e.message });
  }
});

app.post("/criar-assinatura", async function(req, res) {
  var planoId = req.body.plano, email = req.body.email||"produtor@doutorcafe.app", userId = req.body.userId, plano = PLANOS[planoId];
  if (!plano) return res.status(400).json({ erro:"Plano inválido" });
  var body = {
    items:[{ title:plano.nome, quantity:1, unit_price:plano.valor, currency_id:"BRL" }], payer:{ email },
    back_urls:{ success:"https://doutor-cafe-app.vercel.app?pagamento=sucesso&plano="+planoId+"&user="+userId, failure:"https://doutor-cafe-app.vercel.app?pagamento=falha", pending:"https://doutor-cafe-app.vercel.app?pagamento=pendente" },
    auto_approve:false, notification_url:BASE_URL+"/webhook-pagamento", metadata:{ plano_id:planoId, user_id:userId, analises:plano.analises }
  };
  try {
    var r = await fetch("https://api.mercadopago.com/checkout/preferences", { method:"POST", headers:{ "Content-Type":"application/json", "Authorization":"Bearer "+MP_TOKEN }, body:JSON.stringify(body) });
    var d = await r.json();
    if (d.id) res.json({ url:d.init_point, id:d.id });
    else res.status(500).json({ erro:"Erro ao criar preferência", detalhe:d.message||d.error });
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── PIX APROVADO: UM LUGAR SO, E UMA VEZ SO (13/10/2026) ─────────
// Dois defeitos que esta funcao fecha:
//
// 1. /verificar-pix ativava SEM data de validade. O app consulta esse
//    endpoint a cada 5 segundos enquanto o QR esta na tela, e normalmente
//    chega antes do webhook. Plano sem data nunca vence (planoVigente), entao
//    um PIX de R$29,90 podia virar plano vitalicio, dependendo de quem
//    chegasse por ultimo. O webhook ja tinha sido corrigido em 20/09; este
//    caminho irmao ficou para tras.
//
// 2. Nenhum dos dois era idempotente. O Mercado Pago reenvia notificacoes, e
//    /verificar-pix e um GET aberto: cada chamada repetida com o mesmo
//    pagamento somava mais um mes (expiracaoMP soma ao que ja existe).
//
// Agora o pagamento e "reivindicado" no banco antes de ativar: so a primeira
// chamada que muda o status para approved ativa o plano. As outras veem que
// ja foi feito e nao mexem em nada.
async function ativarPixAprovado(p, origem) {
  var userId = p && p.metadata && p.metadata.user_id;
  var planoId = p && p.metadata && p.metadata.plano_id;
  if (!userId || !planoId || !PLANOS[planoId]) {
    console.error("PIX aprovado sem dono ou plano reconhecivel:", p && p.id);
    return false;
  }
  var tipo = planoId.indexOf("premium")>-1?"premium":planoId.indexOf("pro")>-1?"pro":"basico";

  if (pool) {
    var claim;
    try {
      claim = await pool.query(
        "INSERT INTO pagamentos (id,user_id,plano_id,status,valor,origem) VALUES ($1,$2,$3,'approved',$4,'pix') " +
        "ON CONFLICT (id) DO UPDATE SET status='approved' WHERE pagamentos.status IS DISTINCT FROM 'approved' " +
        "RETURNING id",
        [String(p.id), userId, planoId, p.transaction_amount || PLANOS[planoId].valor]
      );
    } catch(eCl) {
      console.error("PIX: nao consegui registrar o pagamento", p.id, "-", eCl.message);
      return false;
    }
    if (!claim.rows.length) return false;   // ja tinha sido ativado antes
  }

  try {
    var u = await dbGetUser(userId);
    var exp = expiracaoMP(planoId, u && (u.plano_expira_em || u.planoExpiraEm));
    await dbAtualizarPlano(userId, tipo, planoId, exp, "pix");
    console.log("✅ [PIX " + origem + "] Plano", tipo, "ativado para", userId, "| vence em", exp.toISOString());
    return true;
  } catch(eAt) {
    // Devolve o pagamento para pendente, para a proxima consulta (do app ou
    // do webhook) tentar de novo em vez de achar que ja esta feito.
    console.error("PIX: ativacao falhou para", p.id, "-", eAt.message);
    if (pool) {
      try { await pool.query("UPDATE pagamentos SET status='pending' WHERE id=$1", [String(p.id)]); } catch(e) {}
    }
    return false;
  }
}

app.get("/verificar-pix/:paymentId", async function(req, res) {
  try {
    var r = await fetch("https://api.mercadopago.com/v1/payments/"+encodeURIComponent(req.params.paymentId), { headers:{ "Authorization":"Bearer "+MP_TOKEN } });
    var p = await r.json();
    if (p.status === "approved" && p.metadata && p.metadata.user_id) {
      await ativarPixAprovado(p, "app");
    }
    res.json({ status:p.status, aprovado:p.status==="approved", plano_id:p.metadata&&p.metadata.plano_id, user_id:p.metadata&&p.metadata.user_id });
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── SINAIS PARA A UI SEM CONTADOR EXPLICITO ──────────────────────
// A partir de 19/08/2026 o app nao exibe mais "voce tem N analises".
// Mostrar o numero ancorava o produtor e o fazia "economizar" as analises
// em vez de experimentar o app. Mas esconder o limite por completo cria um
// problema pior: no plano gratuito o limite NAO reseta (ver
// analisesRestantes), entao quando acaba, acaba definitivamente — e ser
// cortado sem aviso no meio da lavoura vira frustracao e avaliacao ruim.
//
// Solucao: o backend continua enviando os numeros (o app pode ignora-los),
// mas passa a enviar tambem dois sinais prontos para a UI usar:
//   - ultimasAnalises: true quando restam poucas (avisar discretamente,
//     sem numero: "suas analises gratuitas estao acabando")
//   - semAnalises: true quando zerou (mostrar a tela de planos)
// Assim o produtor nunca e pego de surpresa, e mesmo assim nao existe
// contador visivel para ele ficar racionando.
var AVISAR_QUANDO_RESTAM = 2;

app.get("/plano/:userId", async function(req, res) {
  try {
    var u = await dbGetUser(req.params.userId);
    if (!u) return res.json({
      plano:"gratuito", analisesUsadas:0,
      analisesRestantes: LIMITES.gratuito, limite: LIMITES.gratuito,
      ultimasAnalises:false, semAnalises:false,
      videosUsados:0, videosRestantes: VIDEO_LIMITES.gratuito, limiteVideo: VIDEO_LIMITES.gratuito
    });
    var restantes = analisesRestantes(u);
    var planoU = planoVigente(u);
    res.json({
      plano: planoU,
      analisesUsadas: u.analises_usadas||u.analisesUsadas||0,
      analisesRestantes: restantes,
      limite: LIMITES[planoU]||LIMITES.gratuito,
      // Sinais so fazem sentido no gratuito: nos planos pagos o limite
      // reseta todo mes, entao nao ha "ultima chance" a avisar.
      ultimasAnalises: planoU === "gratuito" && restantes > 0 && restantes <= AVISAR_QUANDO_RESTAM,
      semAnalises: restantes <= 0,
      videosUsados: u.videos_usados||u.videosUsados||0,
      videosRestantes: videosRestantes(u),
      limiteVideo: VIDEO_LIMITES[planoU]||VIDEO_LIMITES.gratuito,
      expiraEm: u.plano_expira_em || u.planoExpiraEm || null,
      // So o PIX nao renova sozinho. O app usa isto para avisar antes de
      // vencer; para Google Play e cartao a renovacao e automatica.
      origemPlano: u.plano_origem || null,
      renovaSozinho: (u.plano_origem || null) !== "pix"
    });
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── DIAGNÓSTICO SSE ─── modelo = MODELO_PRODUCAO | max_tokens:3000 | stream:true ──
// ══════════════════════════════════════════════════════════════════
// ── CONFIABILIDADE DO DIAGNOSTICO (08/12/2026) ────────────────────
// ══════════════════════════════════════════════════════════════════
// CASO REAL 08/12/2026: a MESMA folha (Mogiana) foi analisada duas vezes em
// poucos minutos. 1a vez: aureolada estagio 3/5 com "alta confianca". 2a vez:
// cercosporiose estagio 2/5. Uma e bacteria (so cobre resolve), a outra e
// fungo (cobre + triazol). Ja tinha acontecido em 07/09 e 28/08. As travas
// de centro_claro/halo_largo funcionam, mas dependem de campos que o PROPRIO
// modelo preenche — e ele preenche diferente a cada chamada (temperature 0 e
// seed nao seguram: a variacao vem do lote nas GPUs da Alibaba).
//
// Texto no prompt ja foi tentado varias vezes e nao segura. Aqui a solucao e
// estrutural, em tres partes:
//
//  1. MESMA FOTO -> MESMO LAUDO. O resultado final fica guardado pela
//     impressao digital (sha256) da imagem + regiao + especie. Reenviar a
//     mesma foto devolve o mesmo laudo, na hora, sem custo de IA.
//
//  2. DUAS LEITURAS INDEPENDENTES. Toda foto nova e lida duas vezes em
//     paralelo (custo ~R$0,0026 por leitura; o tempo de espera nao muda).
//     Se a doenca principal bate, o laudo sai normal. Se NAO bate, o app nao
//     escolhe no sorteio: mostra a hipotese mais segura (ordem fixa em
//     PRIORIDADE_DUVIDA), rebaixa a confianca, explica a duvida ao produtor,
//     recomenda so produto que serve para as duas e pede foto de perto.
//     A escolha e DETERMINISTICA: o mesmo par de leituras da sempre a mesma
//     resposta, nao importa qual das duas chamadas terminou primeiro.
//
//  3. TEXTO REVISADO NO SERVIDOR. Acentos, "dose exata", "cobre curativo",
//     unidade "hectare", decimal com ponto e o conflito potassio x magnesio
//     sao corrigidos aqui, depois do modelo, de forma deterministica.
//
// Mudou alguma regra que altera o laudo? Suba VERSAO_LAUDO: isso invalida o
// cache antigo sozinho (a versao faz parte da chave).
var VERSAO_LAUDO = "2026-12-08a";
var CACHE_LAUDO_DIAS = 30;
// 10/12/2026: era 15000. A 2a leitura roda em paralelo e costuma terminar
// junto com a 1a; esperar ate 15s a mais deixava o produtor olhando o
// spinner quando a Alibaba engasgava numa das chamadas. Agora, se a 2a nao
// chegar em 4s depois da 1a, o laudo sai so com a 1a (e nao vai pro cache).
var ESPERA_MAX_VERIFICACAO_MS = 4000;

var NUTRIENTES_DIAG = ["nitrogenio","fosforo","potassio","magnesio","calcio","enxofre","boro","zinco","ferro","manganes","cobre"];

// Doencas de mancha foliar que o modelo confunde entre si. A previa ao vivo
// (streaming) dessas fica segurada ate as duas leituras serem comparadas —
// senao o produtor ve "cercosporiose" piscar e virar "aureolada" na tela.
var DOENCAS_CONFUSAVEIS = ["ferrugem","cercosporiose","aureolada","phoma","ascochyta","antracnose","mancha_manteigosa","corynespora","koleroga"];

// Em caso de duvida entre duas leituras, mostra a que vem PRIMEIRO nesta
// lista. Criterio: o tratamento da escolhida nao pode piorar a situacao se a
// outra hipotese for a verdadeira.
//  - aureolada primeiro: o cobre dela tambem controla cercosporiose e phoma;
//    o contrario nao vale (triazol nao faz nada em bacteria).
//  - ferrugem logo depois: e a mais urgente do catalogo; deixar passar custa
//    mais caro que tratar a mais.
var PRIORIDADE_DUVIDA = ["aureolada","ferrugem","cercosporiose","phoma","mancha_manteigosa","ascochyta","antracnose","corynespora","koleroga","amarelinho","mancha_anular","bicho","acaro","cochonilha","broca"];

var NOME_LEGIVEL = {
  ferrugem:"ferrugem", cercosporiose:"cercosporiose", aureolada:"mancha aureolada", phoma:"phoma",
  ascochyta:"mancha de ascochyta", antracnose:"antracnose", mancha_manteigosa:"mancha manteigosa",
  corynespora:"corynespora", koleroga:"koleroga", amarelinho:"amarelinho", mancha_anular:"mancha anular",
  bicho:"bicho-mineiro", acaro:"ácaro", cochonilha:"cochonilha", broca:"broca",
  nitrogenio:"falta de nitrogênio", fosforo:"falta de fósforo", potassio:"falta de potássio",
  magnesio:"falta de magnésio", calcio:"falta de cálcio", enxofre:"falta de enxofre", boro:"falta de boro",
  zinco:"falta de zinco", ferro:"falta de ferro", manganes:"falta de manganês", cobre:"falta de cobre",
  saudavel:"planta sem doença", sem_doenca:"nenhuma doença"
};
function nomeLegivel(chave){ return NOME_LEGIVEL[chave] || String(chave||"").replace(/_/g," "); }

// Como separar os pares mais confundidos, em linguagem de produtor.
var COMO_SEPARAR = {
  "aureolada|cercosporiose": "Cercosporiose costuma ser mancha redonda com o centro branco-acinzentado; aureolada é mancha irregular, tipo respingo, com halo amarelo largo em volta.",
  "aureolada|phoma": "Phoma escurece a borda das folhas novas e deixa a folha encurvada; aureolada tem halo amarelo largo em volta da mancha.",
  "cercosporiose|phoma": "Cercosporiose tem centro branco-acinzentado; phoma escurece a borda das folhas novas e encurva a folha.",
  "cercosporiose|ferrugem": "Ferrugem tem pó alaranjado na face de BAIXO da folha; cercosporiose não tem pó, tem centro branco-acinzentado.",
  "aureolada|ferrugem": "Ferrugem tem pó alaranjado na face de BAIXO da folha; aureolada não tem pó, tem halo amarelo largo."
};
function chavePar(a,b){ return [a,b].sort().join("|"); }

function doencaPrincipal(resultado){
  var lista = (resultado && resultado.diagnosticos) || [];
  for(var i=0;i<lista.length;i++){
    var d=lista[i]; if(!d||!d.diagnostico) continue;
    if(d.diagnostico==="saudavel") continue;
    if(NUTRIENTES_DIAG.indexOf(d.diagnostico)>-1) continue;
    return d.diagnostico;
  }
  return "sem_doenca";
}
function posicaoPrioridade(chave){
  var i = PRIORIDADE_DUVIDA.indexOf(chave);
  if(i>-1) return i;
  if(chave==="sem_doenca") return 9999; // na duvida, nunca esconder uma doenca
  return 500;
}
var ORDEM_CONFIANCA = { baixa:0, media:1, alta:2 };
function menorConfianca(a,b){
  var na = ORDEM_CONFIANCA[a]; var nb = ORDEM_CONFIANCA[b];
  if(na===undefined) na=1; if(nb===undefined) nb=1;
  return na<=nb ? (a||"media") : (b||"media");
}

// Produtos que servem para as duas hipoteses: os da escolhida cujo nome
// tambem aparece na lista da outra. Se nao sobrar nenhum, fica so o que for
// protetor (cobre) — nunca o sistemico de uma hipotese que pode estar errada.
function produtosParaDuvida(escolhida, outra){
  var listaA = PRODUTOS_POR_DIAGNOSTICO[escolhida] || [];
  var listaB = PRODUTOS_POR_DIAGNOSTICO[outra] || [];
  if(!listaB.length) return listaA.slice();
  var nomesB = listaB.map(function(p){ return p.nome; });
  var comuns = listaA.filter(function(p){ return nomesB.indexOf(p.nome)>-1; });
  if(comuns.length) return comuns;
  return listaA.filter(function(p){ return p.tipo==="protetor"; });
}

function textoDuvida(escolhida, outra){
  var separar = COMO_SEPARAR[chavePar(escolhida,outra)] || "";
  var produtos = produtosParaDuvida(escolhida, outra);
  var frasePorque = (escolhida==="aureolada")
    ? "O app mostra a mancha aureolada porque o cobre indicado para ela também ajuda contra a "+nomeLegivel(outra)+", e o contrário não vale: fungicida sistêmico não faz efeito em bactéria."
    : "O app mostra a "+nomeLegivel(escolhida)+" por ser a hipótese mais segura de tratar.";
  var fraseProduto = produtos.length
    ? " Por isso a recomendação ficou só com o que serve para as duas."
    : "";
  return "Atenção: o app leu esta foto duas vezes e as leituras não bateram — uma apontou "+nomeLegivel(escolhida)+" e a outra "+nomeLegivel(outra)+". "+
    frasePorque+fraseProduto+
    (separar ? " Como diferenciar: "+separar : "")+
    " Para confirmar, tire outra foto bem de perto de UMA mancha, com a folha seca e boa luz, e analise de novo. Na dúvida, mostre a folha ao seu agrônomo antes de comprar produto.";
}

// Compara as duas leituras (ja passadas pelas travas) e devolve o laudo final.
// Deterministico: reconciliar(A,B) e reconciliar(B,A) dao a mesma doenca.
function reconciliarLeituras(r1, r2){
  if(!r2 || !r2.diagnosticos || !r2.diagnosticos.length) return r1;
  if(!r1 || !r1.diagnosticos || !r1.diagnosticos.length) return r2;
  var p1 = doencaPrincipal(r1), p2 = doencaPrincipal(r2);

  if(p1===p2){
    if(p1==="sem_doenca") return r1;
    // Mesma doenca: confianca e a MENOR das duas (alta so se as duas
    // disseram alta) e o estagio e o MAIOR (nao subestimar a lesao).
    var d1 = r1.diagnosticos.filter(function(d){ return d.diagnostico===p1; })[0];
    var d2 = r2.diagnosticos.filter(function(d){ return d.diagnostico===p2; })[0];
    if(d1 && d2){
      d1.confianca = menorConfianca(d1.confianca, d2.confianca);
      var e1 = parseInt(d1.estagio,10)||1, e2 = parseInt(d2.estagio,10)||1;
      d1.estagio = Math.max(e1,e2);
    }
    r1.leituras_concordaram = true;
    return r1;
  }

  // Leituras diferentes: escolhe pela ordem fixa de prioridade.
  var escolhida = posicaoPrioridade(p1) <= posicaoPrioridade(p2) ? p1 : p2;
  var outra = escolhida===p1 ? p2 : p1;
  var base = escolhida===p1 ? r1 : r2;
  console.log("DUVIDA ENTRE LEITURAS: ["+p1+"] x ["+p2+"] -> mostrando "+escolhida);
  if(escolhida==="sem_doenca"){ return base; } // (so acontece se as duas forem sem doenca)

  var d = base.diagnosticos.filter(function(x){ return x.diagnostico===escolhida; })[0];
  if(!d) return base;
  if(d.confianca==="alta") d.confianca="media";
  d.duvida_com = outra;
  d.aviso_duvida = textoDuvida(escolhida, outra);
  // O raciocinio do modelo foi escrito quando ele achava que tinha certeza
  // (ex: "cercosporiose descartada com confianca alta"). Manter esse texto ao
  // lado do aviso de duvida seria dar duas conclusoes opostas no mesmo card.
  d.diagnostico_diferencial = d.aviso_duvida;
  if(outra!=="sem_doenca"){
    d.fungicidas = produtosParaDuvida(escolhida, outra).map(function(p){
      var c={}; for(var k in p){ if(Object.prototype.hasOwnProperty.call(p,k)) c[k]=p[k]; } c.nome_comercial=null; return c;
    });
  }
  base.leituras_concordaram = false;
  return base;
}

// ── REVISAO DETERMINISTICA DO TEXTO ──────────────────────────────
// O modelo as vezes devolve texto sem acento ("doenca", "correcao") ou com
// erros de redacao que um agronomo pega na hora. A lista abaixo so tem
// palavras SEM ambiguidade (ex: "esta" ficou de fora, pode ser esta/está).
var ACENTOS = {
  "nao":"não","entao":"então","tambem":"também","voce":"você","voces":"vocês","ja":"já","ate":"até","apos":"após","alem":"além","atraves":"através","porem":"porém",
  "doenca":"doença","doencas":"doenças","deficiencia":"deficiência","deficiencias":"deficiências","correcao":"correção","aplicacao":"aplicação","aplicacoes":"aplicações",
  "combinacao":"combinação","combinaçao":"combinação","reaplicacao":"reaplicação","pulverizacao":"pulverização","calibracao":"calibração","nutricao":"nutrição","adubacao":"adubação",
  "producao":"produção","protecao":"proteção","infeccao":"infecção","evolucao":"evolução","lesoes":"lesões","lesao":"lesão","regiao":"região","situacao":"situação","condicoes":"condições","condicao":"condição",
  "estagio":"estágio","estagios":"estágios","analise":"análise","analises":"análises","calcario":"calcário","dolomitico":"dolomítico","calcitico":"calcítico",
  "magnesio":"magnésio","potassio":"potássio","fosforo":"fósforo","nitrogenio":"nitrogênio","calcio":"cálcio","manganes":"manganês","sulfato de magnesio":"sulfato de magnésio",
  "sistemico":"sistêmico","sistemicos":"sistêmicos","sistematico":"sistêmico","triazois":"triazóis","fungico":"fúngico","fungica":"fúngica","bacteria":"bactéria","bacterias":"bactérias",
  "talhao":"talhão","talhoes":"talhões","modulo":"módulo","necessario":"necessário","necessaria":"necessária","especifico":"específico","especifica":"específica",
  "agronomo":"agrônomo","agronomico":"agronômico","rotulo":"rótulo","periodo":"período","folhas proximas":"folhas próximas","proxima":"próxima","proximo":"próximo","proximas":"próximas","proximos":"próximos",
  "carencia":"carência","residuo":"resíduo","tecnico":"técnico","pratico":"prático","rapido":"rápido","rapida":"rápida",
  "unico":"único","unica":"única","util":"útil","area":"área","areas":"áreas","agua":"água","solucao":"solução","media":"média","medio":"médio",
  "superficie":"superfície","nitido":"nítido","nitida":"nítida","caracteristico":"característico","caracteristica":"característica","tipico":"típico","tipica":"típica",
  "pH acido":"pH ácido","acido":"ácido","acida":"ácida","diagnostico":"diagnóstico","diagnosticos":"diagnósticos","patogeno":"patógeno",
  "sera":"será","confianca":"confiança","possivel":"possível","impossivel":"impossível","visivel":"visível","visiveis":"visíveis","nivel":"nível","inicio":"início","prevencao":"prevenção","organico":"orgânico","quimico":"químico","eficiencia":"eficiência","ha dias":"há dias",
  "presenca":"presença","classico":"clássico","classica":"clássica","absorcao":"absorção","periodica":"periódica","periodico":"periódico","cuprico":"cúprico","cuprica":"cúprica","refaca":"refaça","metilico":"metílico","sistemica":"sistêmica","fungicos":"fúngicos","especie":"espécie","inicio":"início","circulos":"círculos","atipica":"atípica","atipico":"atípico","traco":"traço","padrao":"padrão","conteudo":"conteúdo","agua":"água","indicio":"indício","possivel":"possível","po alaranjado":"pó alaranjado","a base de":"à base de","nao e":"não é"
};
// "media"/"medio" so devem virar "média/médio" em texto corrido, nunca no
// campo confianca (que e chave interna). Por isso revisarTexto so e chamada
// em campos de texto exibido.
var _chavesAcento = Object.keys(ACENTOS).sort(function(a,b){ return b.length-a.length; });
var _reAcento = new RegExp("(^|[^A-Za-zÀ-ÿ])("+_chavesAcento.map(function(k){ return k.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"); }).join("|")+")(?=[^A-Za-zÀ-ÿ]|$)","gi");
function _casarCaixa(original, novo){
  if(original===original.toUpperCase() && original!==original.toLowerCase()) return novo.toUpperCase();
  if(original[0]===original[0].toUpperCase() && original[0]!==original[0].toLowerCase()) return novo[0].toUpperCase()+novo.slice(1);
  return novo;
}
function revisarTexto(txt){
  if(!txt || typeof txt!=="string") return txt;
  var t = txt;
  t = t.replace(_reAcento, function(m, antes, palavra){
    var chave = palavra.toLowerCase();
    var novo = ACENTOS[chave] || ACENTOS[palavra];
    if(!novo) return m;
    return antes + _casarCaixa(palavra, novo);
  });
  // Erros de redacao recorrentes
  t = t.replace(/oxy?cloretato/gi, "oxicloreto");
  t = t.replace(/\boxychloride\b/gi, "oxicloreto");
  t = t.replace(/\bcopper hydroxide\b/gi, "hidróxido de cobre");
  // 10/12/2026: o modelo as vezes repete a REGRA do prompt para o produtor
  // ("Nao recomende potassio, pois..."). Para quem le, vira conselho.
  t = t.replace(/\bN[ãa]o recomende (o )?pot[áa]ssio\b/g, "Evite aumentar o potássio");
  t = t.replace(/\bna dose exata de\b/gi, "na dose de referência de");
  t = t.replace(/\bdose exata\b/gi, "dose");
  // Cobre e PROTETOR: impede infeccao nova, nao cura lesao que ja existe.
  t = t.replace(/\bprotetor e curativo\b/gi, "protetor (evita novas infecções, não cura a mancha que já existe)");
  t = t.replace(/\b(atua|age) como curativo\b/gi, "$1 como protetor");
  // Numeros e unidades no padrao brasileiro: 2.5kg/hectare -> 2,5 kg/ha
  t = t.replace(/(\d)\.(\d+)(?=\s?(?:-|–|kg|g|L|l|mL|ml)\b)/g, "$1,$2");
  t = t.replace(/(\d)\s?(kg|mL|ml|L|g)\s?\/\s?hectares?\b/g, "$1 $2/ha");
  t = t.replace(/(\d)(kg|mL|L)\b/g, "$1 $2");
  return t;
}

// Frases que mandam AUMENTAR potassio quando o laudo achou falta de magnesio.
// Excesso de K atrapalha a absorcao de Mg (antagonismo K x Mg) — e o mesmo
// laudo nao pode mandar resolver um problema agravando o outro.
var RE_REFORCO_POTASSIO = /[^.!?]*\b(refor[cç]ar|aumentar|elevar|caprichar|intensificar)\b[^.!?]*\bpot[aá]ss(io|ica|ico)[^.!?]*[.!?]?/gi;
var FRASE_K_MG = "Não aumente o potássio sem análise de solo: excesso de potássio atrapalha a absorção do magnésio, que já está em falta nesta planta.";

function revisarTextosDiagnostico(resultado){
  if(!resultado || !resultado.diagnosticos) return resultado;
  var temMagnesio = resultado.diagnosticos.some(function(d){ return d && d.diagnostico==="magnesio"; });
  resultado.diagnosticos.forEach(function(d){
    if(!d) return;
    if(temMagnesio && d.acao && RE_REFORCO_POTASSIO.test(d.acao)){
      RE_REFORCO_POTASSIO.lastIndex = 0;
      d.acao = d.acao.replace(RE_REFORCO_POTASSIO, " "+FRASE_K_MG).replace(/\s{2,}/g," ").trim();
    }
    RE_REFORCO_POTASSIO.lastIndex = 0;
    if(d.diagnostico==="aureolada" && d.acao && !/kasugamicina/i.test(d.acao)){
      d.acao = d.acao.trim()+" Além do cobre, há produtos à base de kasugamicina registrados para mancha aureolada no café — confira no Agrofit e com seu agrônomo qual está liberado na sua região.";
    }
    ["visto","acao","diagnostico_diferencial","aviso_duvida"].forEach(function(campo){
      if(d[campo]) d[campo] = revisarTexto(d[campo]);
    });
  });
  return resultado;
}

// Pipeline completo das travas (o mesmo que ja rodava inline nos endpoints),
// mais a revisao de texto no fim.
function aplicarTravasDiagnostico(resultado, regiao, especieEscolhida){
  resultado=normalizarNomesDiagnostico(resultado);
  resultado=corrigirCorynesporaEmArabica(resultado, regiao, especieEscolhida);
  resultado=injetarProdutosNoResultado(resultado);
  resultado=garantirAvisoFerrugem(resultado);
  resultado=corrigirFerrugemSemConfirmacao(resultado, especieDaRegiao(regiao, especieEscolhida));
  resultado=corrigirCercosporioseSemCentroClaro(resultado);
  resultado=garantirCloroseInternerval(resultado);
  resultado=avisarCarencia(resultado);
  resultado=focarNoPrincipal(resultado);
  return resultado;
}
function resultadoVazioDiag(){
  return {diagnosticos:[{diagnostico:"saudavel",estagio:1,confianca:"baixa",visto:"",acao:"Não foi possível analisar. Tente uma foto mais próxima e com boa luz.",fungicidas:[]}]};
}
// Card que pode aparecer na previa ao vivo: nao e de confianca baixa (some no
// final pelo focarNoPrincipal) e nao e mancha foliar (espera as duas leituras).
// 10/12/2026: a versao de 08/12 SEGURAVA a previa das manchas foliares ate
// comparar as duas leituras. Resultado em campo: o produtor ficou olhando o
// spinner sem ver nada (antes, em 5-6s ja aparecia o card). Ver a previa e
// depois o laudo final trocar para "duvida entre X e Y" e melhor do que
// achar que o app travou. Por isso a previa voltou para todas as doencas;
// so a de confianca baixa continua fora (some no final pelo focarNoPrincipal).
function visivelAoVivo(d){
  return !!(d && d.confianca!=="baixa");
}
function resultadoValido(r){ return !!(r && r.diagnosticos && r.diagnosticos.length); }

// Leitura NAO-streaming (usada como 2a leitura no /diagnostico e nas duas
// leituras do /diagnostico-json). Nunca lanca erro: devolve {resultado:null}.
async function lerFotoUmaVez(imagem, tipo, contextoRegional, signal){
  try {
    var r = await fetch(URL_MODELO_PRODUCAO, {
      method:"POST", signal: signal, headers: headersModeloProducao(),
      body: JSON.stringify(corpoModeloProducao({ model:MODELO_PRODUCAO, max_tokens:3000, temperature:0,
        messages:[
          buildSystemMessageComCache(false, contextoRegional, INSTRUCAO_TESTE_EXTRA),
          {role:"user",content:[{type:"image_url",image_url:{url:"data:"+tipo+";base64,"+imagem}}]}
        ]}))
    });
    var d = await r.json();
    if(d.error){ console.error("ERRO MODELO leitura:", JSON.stringify(d.error)); return { resultado:null, usage:null }; }
    var txt = d.choices&&d.choices[0]&&d.choices[0].message ? d.choices[0].message.content : "";
    return { resultado: extrairJSON(txt), usage: normalizarUsageOpenRouter(d.usage) };
  } catch(e){
    if(e && e.name!=="AbortError") console.error("ERRO leitura:", e.message);
    return { resultado:null, usage:null };
  }
}

function comPrazo(promessa, ms){
  return Promise.race([ promessa, new Promise(function(ok){ setTimeout(function(){ ok({ resultado:null, usage:null, expirou:true }); }, ms); }) ]);
}

// ── CACHE DO LAUDO (mesma foto -> mesmo laudo) ───────────────────
var _cacheLaudoMemoria = new Map(); // reserva se o banco estiver fora
function chaveLaudo(imagem, regiao, especie, prefixo){
  var crypto = require("crypto");
  var h = crypto.createHash("sha256").update(String(imagem||"")).digest("hex");
  return (prefixo||"foto")+":"+VERSAO_LAUDO+":"+h+":"+(regiao||"")+":"+(especie||"");
}
async function lerCacheLaudo(chave){
  try {
    if(pool){
      var q = await pool.query("SELECT valor FROM cache_laudo WHERE chave=$1 AND criado_em > NOW() - ($2 || ' days')::interval", [chave, String(CACHE_LAUDO_DIAS)]);
      if(q.rows.length) return q.rows[0].valor;
      return null;
    }
  } catch(e){ console.error("lerCacheLaudo:", e.message); }
  var m = _cacheLaudoMemoria.get(chave);
  if(m && (Date.now()-m.t) < CACHE_LAUDO_DIAS*86400000) return m.v;
  return null;
}
async function gravarCacheLaudo(chave, valor){
  // Nao guarda laudo de falha (foto que nao deu para ler): o produtor tem
  // que poder tentar de novo e ter outra chance.
  try {
    var d0 = valor && valor.diagnosticos && valor.diagnosticos[0];
    if(d0 && d0.diagnostico==="saudavel" && d0.confianca==="baixa" && valor.diagnosticos.length===1) return;
  } catch(e){}
  _cacheLaudoMemoria.set(chave, { v:valor, t:Date.now() });
  if(_cacheLaudoMemoria.size>500){ var primeira=_cacheLaudoMemoria.keys().next().value; _cacheLaudoMemoria.delete(primeira); }
  try {
    if(pool) await pool.query("INSERT INTO cache_laudo (chave, valor, criado_em) VALUES ($1,$2,NOW()) ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor, criado_em=NOW()", [chave, valor]);
  } catch(e){ console.error("gravarCacheLaudo:", e.message); }
}
function copiaProfunda(o){ return o==null ? o : JSON.parse(JSON.stringify(o)); }

// Revisao deterministica do plano de acao: acentos, unidades, "dose exata",
// "cobre curativo", fase da doenca coerente com o estagio, e potassio x
// magnesio. Roda DEPOIS do modelo, entao nao depende de ele obedecer o prompt.
function revisarPlano(plano, diagnosticos){
  if(!plano || typeof plano!=="object") return plano;
  var estagios = (diagnosticos||[]).map(function(d){ return parseInt(d.estagio,10); }).filter(function(n){ return n>=1 && n<=5; });
  var maxEst = estagios.length ? Math.max.apply(null, estagios) : null;
  var temMagnesio = (diagnosticos||[]).some(function(d){ return d && d.diagnostico==="magnesio"; });
  ["resumo_geral","urgente","em_21_dias","nutricao","resumo"].forEach(function(campo){
    var t = plano[campo]; if(!t || typeof t!=="string") return;
    t = revisarTexto(t);
    if(maxEst!==null && maxEst<=3){
      t = t.replace(/est[aá]gio avan[cç]ado/gi, "estágio "+(maxEst===3?"moderado":"inicial"));
      t = t.replace(/\bem fase avan[cç]ada\b/gi, maxEst===3?"em fase moderada":"em fase inicial");
    }
    if(temMagnesio){ RE_REFORCO_POTASSIO.lastIndex=0; t = t.replace(RE_REFORCO_POTASSIO, " "+FRASE_K_MG).replace(/\s{2,}/g," ").trim(); RE_REFORCO_POTASSIO.lastIndex=0; }
    plano[campo] = t;
  });
  return plano;
}


app.post("/diagnostico", async function(req, res) {
  var tInicio = Date.now(); // instrumentacao de tempo — ver "TEMPO /diagnostico" abaixo
  var imagem  = req.body.imagem;
  var tipo    = req.body.tipo||"image/jpeg";
  var regiao  = req.body.regiao||null;
  var especieEscolhida = req.body.especie||null; // escolha do produtor no app; vence a inferencia por GPS
  var altitude= req.body.altitude||null;
  var userId  = req.body.userId||"anonimo";

  if (!checkRateLimit(userId)) {
    return res.status(429).json({ erro:"Muitas análises em sequência. Aguarde 1 minuto." });
  }
  // Checa SEMPRE (20/09/2026): a excecao para "anonimo" que existia aqui era
  // justamente o que permitia analisar sem conta. Ver bloquearSeSemAnalises.
  var bloqueio = await bloquearSeSemAnalises(userId);
  if (bloqueio) return res.status(bloqueio.status).json(bloqueio.corpo);

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var chaveCache = chaveLaudo(imagem, regiao, especieEscolhida);
  var laudoGuardado = await lerCacheLaudo(chaveCache);

  res.setHeader("Content-Type","text/event-stream");
  res.setHeader("Cache-Control","no-cache");
  res.setHeader("Connection","keep-alive");
  res.setHeader("X-Accel-Buffering","no");
  res.flushHeaders();
  // Padding inicial: o header X-Accel-Buffering so funciona em proxy NGINX.
  // O proxy da Railway pode ignorar esse header e "represar" a resposta ate
  // fechar a conexao, anulando o streaming. Mandar um comentario SSE grande
  // logo de cara costuma estourar o buffer interno do proxy e forcar ele a
  // comecar a repassar os pedacos de verdade, em vez de acumular tudo.
  res.write(": " + new Array(8193).join(" ") + "\n\n");

  // MESMA FOTO -> MESMO LAUDO (08/12/2026): se esta imagem ja foi analisada
  // (mesma regiao/especie, dentro de CACHE_LAUDO_DIAS), devolve o laudo
  // guardado em vez de perguntar de novo ao modelo — que poderia responder
  // outra coisa. Sem custo de IA. Debita normalmente: para o produtor e uma
  // analise entregue, e o contador do app tambem conta.
  if(laudoGuardado){
    console.log("LAUDO DO CACHE (mesma foto ja analisada) user="+userId);
    // revisarTexto de novo: laudo guardado antes de uma melhoria no texto
    // tambem sai corrigido (a revisao nao muda o diagnostico, so a redacao).
    try { laudoGuardado = revisarTextosDiagnostico(laudoGuardado); } catch(e){}
    res.write("data: "+JSON.stringify({ tipo:"fim", resultado: laudoGuardado })+"\n\n");
    debitarAnalise(userId, "foto");
    try { res.end(); } catch(e){}
    return;
  }

  var ping = setInterval(function(){ try { res.write(": ping\n\n"); } catch(e){ clearInterval(ping); } }, 5000);
  function encerrar() { clearInterval(ping); try { res.end(); } catch(e){} }

  // Cancela a chamada pra Anthropic se o cliente desconectar (timeout do app,
  // fila offline reenfileirando, app fechado) — sem isso, a analise continua
  // rodando e sendo cobrada mesmo que ninguem mais esteja esperando o resultado,
  // e o retry automatico do app dispara uma SEGUNDA chamada paga em paralelo.
  var abortCtrl = new AbortController();
  res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });

  // 2a LEITURA INDEPENDENTE, em paralelo com a 1a (streaming). Ver
  // reconciliarLeituras(). Roda junto, entao o tempo de espera nao dobra.
  var leitura2 = lerFotoUmaVez(imagem, tipo, contextoRegional, abortCtrl.signal);

  fetch(URL_MODELO_PRODUCAO, {
    method:"POST",
    signal: abortCtrl.signal,
    headers: headersModeloProducao(),
    body:JSON.stringify(corpoModeloProducao({ model:MODELO_PRODUCAO, max_tokens:3000, temperature:0, stream:true,
      stream_options:{ include_usage:true },
      messages:[
        buildSystemMessageComCache(false, contextoRegional, INSTRUCAO_TESTE_EXTRA),
        {role:"user",content:[
        {type:"image_url",image_url:{url:"data:"+tipo+";base64,"+imagem}}
      ]}]
    }))
  })
  .then(function(r) {
    var tPrimeiroByte = null; // marcado no primeiro chunk com conteudo real
    var Readable = require("stream").Readable;
    var stream = Readable.fromWeb(r.body);
    var buf="", texto="", parciaisEnviados=0, completosEnviados=0, diagsCompletos=[];
    var posCompletos=-1; // ver comentario em extrairCompletos()
    var usageCapturado={input_tokens:0,output_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0};

    // CORRIGIDO 12/08/2026 — antes a regex era recriada (var re=/.../g) TODA
    // VEZ que a funcao rodava, e o "found" era reconstruido do zero varrendo
    // o "texto" inteiro a cada pedaco recebido do stream (dezenas de vezes
    // por analise) — trabalho que cresce quadraticamente com o tamanho da
    // resposta. A posicao de busca agora e rastreada manualmente em
    // buscaParciaisDesde: como "texto" so cresce por concatenacao no final
    // (nunca muda o que ja foi escrito), e seguro retomar a busca de onde a
    // ULTIMA combinacao completa terminou. (Regex global sozinha nao resolve
    // isso: ela reseta o proprio lastIndex pra 0 assim que o .exec() falha em
    // achar mais combinacoes, entao so mover a declaracao pra fora da funcao
    // nao muda nada sem esse controle manual de posicao.)
    // Nao sei ainda se isso explicava os 17s medidos em producao — por isso
    // a instrumentacao de tempo (TEMPO /diagnostico: ...) foi adicionada
    // junto, pra medir de verdade na proxima analise em vez de supor.
    // Como "texto" so CRESCE por concatenacao no final (nunca muda o que ja
    // foi escrito), e seguro retomar a busca de onde a ULTIMA combinacao
    // completa terminou — nada antes disso pode conter uma combinacao nova.
    // CORRIGIDO 12/08/2026 — esta regex so achava a previa "parcial" quando
    // "estagio" vinha LOGO depois de "diagnostico". Isso quebrava
    // silenciosamente para ferrugem: o schema poe "po_esporulacao_confirmado"
    // ENTRE diagnostico e estagio so nesse caso. Resultado: a doenca mais
    // urgente do catalogo era a UNICA que nunca ganhava a previa ao vivo
    // ("Analisando...") enquanto o modelo ainda gerava — o produtor via a
    // tela parada ate o diagnostico completo chegar, so no caso da ferrugem.
    // Achado rodando o teste funcional de /tmp/teste_parsing.js ao corrigir
    // o re-scan quadratico (nao tinha relacao direta com aquele bug, mas o
    // teste que escrevi pra validar aquela correcao expos este tambem).
    // O resultado FINAL nunca foi afetado (extrairCompletos usa casamento de
    // chaves, nao depende da ordem dos campos) — so a previa antecipada.
    var reParcial=/"diagnostico"\s*:\s*"([^"]+)"\s*,\s*(?:"po_esporulacao_confirmado"\s*:\s*(true|false)\s*,\s*)?(?:"centro_claro_confirmado"\s*:\s*(true|false)\s*,\s*)?(?:"halo_largo_confirmado"\s*:\s*(?:true|false)\s*,\s*)?"estagio"\s*:\s*(\d+)\s*,\s*"confianca"\s*:\s*"([^"]+)"/g;
    var buscaParciaisDesde=0, diagsParciais=[];
    function detectarParciais() {
      reParcial.lastIndex = buscaParciaisDesde;
      var m;
      while((m=reParcial.exec(texto))!==null){
        // CORRIGIDO 30/08/2026 — A PREVIA MOSTRAVA O QUE AS TRAVAS IAM MUDAR.
        // Caso real: o produtor viu "Corynespora — Media confianca" ao vivo e o
        // card final virou "Cercosporiose", porque corrigirCorynesporaEmArabica
        // so rodava no resultado completo. O mesmo acontecia com ferrugem ->
        // mancha_manteigosa e com nomes crus tipo "deficiencia_magnesio".
        // Em 12/08 esse padrao "pisca e muda" ja tinha sido tratado para o caso
        // de REMOCAO (achado de confianca baixa, logo abaixo), mas nao para os
        // casos de RENOMEACAO — que sao piores, porque trocam a doenca e o
        // tratamento diante do produtor e minam a confianca no app.
        // Aplicamos aqui as MESMAS funcoes do pipeline final, em modo
        // silencioso (os logs saem uma vez so, no resultado completo).
        var dParcial = { diagnostico:m[1], po_esporulacao_confirmado:(m[2]==="true"?true:(m[2]==="false"?false:undefined)), centro_claro_confirmado:(m[3]==="true"?true:(m[3]==="false"?false:undefined)), estagio:parseInt(m[4]), confianca:m[5], visto:"", acao:"Analisando...", fungicidas:[], parcial:true };
        var envelope = { diagnosticos:[dParcial] };
        envelope = normalizarNomesDiagnostico(envelope, true);
        envelope = corrigirCorynesporaEmArabica(envelope, regiao);
        envelope = corrigirFerrugemSemConfirmacao(envelope, especieDaRegiao(regiao, especieEscolhida));
        envelope = corrigirCercosporioseSemCentroClaro(envelope);
        diagsParciais.push(envelope.diagnosticos[0]);
        buscaParciaisDesde = reParcial.lastIndex;
      }
      for(var k=parciaisEnviados;k<diagsParciais.length;k++){
        // NAO mostrar prevista de achado com confianca baixa. Motivo (12/08/2026):
        // um produtor relatou ver "magnesio" aparecer ao vivo e depois SUMIR,
        // sobrando so "cercosporiose" — o focarNoPrincipal remove achados de
        // confianca baixa no final QUANDO ja existe um confiavel, entao a
        // previa mostrava algo que o resultado final ia descartar. Continuamos
        // fazendo a extracao normalmente (o servidor precisa dela de qualquer
        // forma, existindo tela ao vivo ou nao — esconder aqui NAO economiza
        // processamento, so evita o "pisca e some" que confunde o produtor).
        // 08/12/2026: doenca de mancha foliar NAO aparece ao vivo — ela so e
        // mostrada depois que as duas leituras forem comparadas, senao o
        // produtor ve "cercosporiose" na previa e "aureolada" no final.
        if(visivelAoVivo(diagsParciais[k])){
          res.write("data: "+JSON.stringify({ tipo:"diag", diag:diagsParciais[k] })+"\n\n");
        }
        parciaisEnviados++;
      }
    }

    function extrairCompletos() {
      var ini=texto.indexOf('"diagnosticos":[');
      if(ini===-1) return;
      // CORRIGIDO 12/08/2026 — antes "pos" comecava do zero (ini+16) TODA
      // chamada, entao cada diagnostico ja completo em chamadas anteriores
      // era re-varrido caractere a caractere E re-JSON.parse'ado de novo, so
      // pra ser descartado (indice < completosEnviados). Com 2-3 diagnosticos
      // isso significa reprocessar o mesmo JSON completo dezenas de vezes ao
      // longo do stream. Agora "posCompletos" persiste entre chamadas
      // (declarado no escopo externo, acima) e cada chamada so caminha a
      // partir de onde a anterior parou.
      var pos = posCompletos===-1 ? ini+16 : posCompletos;
      var found=diagsCompletos.slice();
      while(pos<texto.length){
        var s=texto.indexOf("{",pos);
        if(s===-1) break;
        var d=0,i=s;
        while(i<texto.length){
          if(texto[i]==="{") d++;
          else if(texto[i]==="}"){d--;if(d===0){try{var o=JSON.parse(texto.substring(s,i+1));if(o.diagnostico)found.push(o);}catch(e){}pos=i+1;break;}}
          i++;
        }
        if(d>0) break;
      }
      posCompletos=pos;
      diagsCompletos=found; // mantem TODOS aqui (inclusive baixa) — usado como
      // fallback em stream.on("end") se extrairJSON(texto) falhar, e precisa
      // ter a lista completa pra esse fallback funcionar direito.
      for(var k=completosEnviados;k<found.length;k++){
        // mesma logica do detectarParciais: nao envia card completo ao vivo
        // pra achado de confianca baixa, pelo mesmo motivo (evita "piscar e
        // sumir" quando focarNoPrincipal remove no final). injetarProdutos
        // roda so nos que efetivamente vao ser mostrados.
        if(visivelAoVivo(found[k])){
          injetarProdutos(found[k]);
          // index = posicao entre os cards que o app RECEBEU ao vivo (os segurados
          // nao contam), senao o app duplica o card em vez de substituir.
          var idxVisivel = found.slice(0,k).filter(visivelAoVivo).length;
          res.write("data: "+JSON.stringify({ tipo:"diag_completo", diag:found[k], index:idxVisivel })+"\n\n");
        }
        completosEnviados++;
      }
    }

    stream.on("data", function(chunk) {
      buf+=chunk.toString();
      var linhas=buf.split("\n"); buf=linhas.pop();
      linhas.forEach(function(linha){
        if(!linha.startsWith("data: ")) return;
        var d=linha.slice(6);
        if(d==="[DONE]") return;
        try {
          var ev=JSON.parse(d);
          if(ev.usage){
            usageCapturado.input_tokens=ev.usage.prompt_tokens||usageCapturado.input_tokens;
            usageCapturado.output_tokens=ev.usage.completion_tokens||usageCapturado.output_tokens;
          }
          if(ev.choices&&ev.choices[0]&&ev.choices[0].delta&&ev.choices[0].delta.content){
            if(tPrimeiroByte===null) tPrimeiroByte=Date.now();
            texto+=ev.choices[0].delta.content;
            detectarParciais();
            extrairCompletos();
          }
        }catch(e){}
      });
    });

    stream.on("end", async function() {
     // 10/12/2026: rede de seguranca. Este handler e async (espera a 2a
     // leitura); qualquer erro aqui dentro virava uma promessa rejeitada sem
     // ninguem ouvindo — o "fim" nunca era enviado e o ping de 5s mantinha a
     // conexao aberta para sempre, com o produtor preso no spinner.
     var resultadoSeguro = null;
     try {
      // TEMPO /diagnostico: separa onde o tempo esta indo de verdade.
      //   ate_fetch_ms   = tempo ate a Alibaba comecar a responder (rede +
      //                    fila do lado deles + eventual escrita de cache)
      //   stream_ms      = tempo gerando/transmitindo o conteudo (decode)
      //   total_ms       = tempo total do endpoint, ponta a ponta
      // Se ate_fetch_ms for a fatia grande, o problema esta ANTES do modelo
      // comecar a gerar (rede, fila, cache). Se stream_ms for a fatia grande,
      // o modelo esta demorando pra gerar os tokens de saida. Isso decide se
      // o proximo passo e mexer em rede/cache ou aceitar que a geracao em si
      // e o gargalo.
      var tFim = Date.now();
      var ateFetch = (tPrimeiroByte||tFim) - tInicio;
      var duracaoStream = tPrimeiroByte ? (tFim - tPrimeiroByte) : 0;
      console.log("TEMPO /diagnostico: modelo="+MODELO_PRODUCAO+" ate_fetch_ms="+ateFetch+" stream_ms="+duracaoStream+" total_ms="+(tFim-tInicio)+" input_tokens="+usageCapturado.input_tokens+" output_tokens="+usageCapturado.output_tokens+" cache_read="+usageCapturado.cache_read_input_tokens);
      var resultado=extrairJSON(texto);
      if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length){
        resultado=diagsCompletos.length?{diagnosticos:diagsCompletos}:null;
      }
      var primeiraOk = resultadoValido(resultado);
      if(!primeiraOk) resultado = resultadoVazioDiag();
      // LOG 12/08/2026: guarda o que o modelo mandou ANTES das travas
      // determinsticas (normalizacao/ferrugem/focarNoPrincipal), pra poder
      // comparar com o resultado final. Motivo: um produtor relatou ver
      // "magnesio" aparecer ao vivo na tela e depois SUMIR, sobrando so
      // "cercosporiose" — comportamento esperado do focarNoPrincipal (remove
      // achado de confianca baixa quando ja existe um confiavel), mas sem
      // esse log nao da pra CONFIRMAR que foi isso e nao outra causa. Compare
      // "ANTES" com "DEPOIS" no log: se o nome sumiu e a confianca dele era
      // "baixa", foi o focarNoPrincipal fazendo o que deveria.
      var diagsAntes = (resultado.diagnosticos||[]).map(function(d){ return d.diagnostico+"("+d.confianca+")"; }).join(", ");
      resultado=aplicarTravasDiagnostico(resultado, regiao, especieEscolhida);
      resultadoSeguro = resultado;
      var diagsDepois = (resultado.diagnosticos||[]).map(function(d){ return d.diagnostico+"("+d.confianca+")"; }).join(", ");
      if(diagsAntes!==diagsDepois) console.log("DIAGNOSTICOS ANTES/DEPOIS das travas — ANTES: ["+diagsAntes+"] DEPOIS: ["+diagsDepois+"]");
      logUsoAnalise(userId, "foto", MODELO_PRODUCAO_LOG, usageCapturado, regiao);

      // Compara com a 2a leitura (espera no maximo ESPERA_MAX_VERIFICACAO_MS
      // a mais; se ela nao vier, segue so com a 1a e NAO guarda no cache).
      var l2 = await comPrazo(leitura2, ESPERA_MAX_VERIFICACAO_MS);
      if(l2.usage) logUsoAnalise(userId, "foto-verificacao", MODELO_PRODUCAO_LOG, l2.usage, regiao);
      var duasLeituras = false;
      if(resultadoValido(l2.resultado)){
        var r2 = aplicarTravasDiagnostico(l2.resultado, regiao, especieEscolhida);
        if(primeiraOk){ resultado = reconciliarLeituras(resultado, r2); duasLeituras = true; }
        else { resultado = r2; } // 1a falhou: a 2a vira a unica leitura
      } else {
        console.log("VERIFICACAO: 2a leitura indisponivel"+(l2.expirou?" (passou do prazo)":"")+" — laudo com uma leitura so");
      }
      resultado=revisarTextosDiagnostico(resultado);
      resultado=anexarReferenciaVisual(resultado);
      if(duasLeituras) gravarCacheLaudo(chaveCache, copiaProfunda(resultado));
      res.write("data: "+JSON.stringify({ tipo:"fim", resultado })+"\n\n");
      debitarAnalise(userId, "foto");
      encerrar();
     } catch(eFim) {
      console.error("ERRO no fim do /diagnostico (laudo enviado com uma leitura so):", eFim && eFim.stack || eFim);
      try {
        var r = resultadoSeguro || resultadoVazioDiag();
        res.write("data: "+JSON.stringify({ tipo:"fim", resultado: r })+"\n\n");
        if(resultadoSeguro) debitarAnalise(userId, "foto");
      } catch(e2){}
      encerrar();
     }
    });

    stream.on("error", function(e) {
      res.write("data: "+JSON.stringify({ tipo:"erro", msg:e.message })+"\n\n");
      encerrar();
    });
  })
  .catch(function(e) {
    res.write("data: "+JSON.stringify({ tipo:"erro", msg:e.message })+"\n\n");
    encerrar();
  });
});

// ── DIAGNÓSTICO JSON (fallback iOS) ─── Sonnet | max_tokens:3000 ──
// ── TESTE COMPARATIVO: QWEN2.5-VL-72B via OpenRouter ──────────
// Endpoint SEPARADO, só para comparar qualidade/custo com a Sonnet.
// NÃO é chamado por nenhum fluxo do app — só para você testar manualmente
// (ex: via Postman, curl, ou uma tela de teste) com as mesmas fotos que já
// tem diagnóstico conhecido pela Sonnet. Nada aqui afeta usuários reais.
var OPENROUTER_KEY = process.env.OPENROUTER_KEY;

// ── INSTRUÇÃO EXTRA DE TESTE (v2 — inventário + revisão final) ──
// Isolada em variável própria, usada SOMENTE nos 3 endpoints de teste
// abaixo (Qwen, Gemini, GPT-5 Mini). Não afeta o prompt de produção
// da Sonnet (buildPromptStatic). Fácil de reverter: comente a linha
// que concatena INSTRUCAO_TESTE_EXTRA em cada endpoint, ou troque o
// conteúdo desta variável para testar outra versão da instrução.
var INSTRUCAO_TESTE_EXTRA = "\n\n### ETAPA OBRIGATÓRIA 1 — INVENTÁRIO DOS ACHADOS VISUAIS\n\nAntes de formular qualquer diagnóstico, faça uma inspeção completa e sistemática da imagem.\n\nPRIMEIRO, identifique QUAIS ELEMENTOS estão visíveis na foto: folhas? frutos/cerejas? ramos? Se a foto mostra MAIS DE UM tipo de elemento (por exemplo, frutos E folhas ao mesmo tempo), você DEVE inspecionar cada elemento SEPARADAMENTE — não pare a inspeção depois de encontrar um achado forte num elemento (ex: frutos mumificados) sem também verificar os outros elementos visíveis (ex: manchas na folha ao lado). Um achado óbvio numa parte da imagem NÃO dispensa a inspeção das outras partes.\n\nATENÇÃO ESPECÍFICA A FRUTOS: se a foto mostra um GRUPO/CACHO de frutos escuros, NÃO assuma que todos os frutos escuros da foto pertencem à mesma categoria só porque estão perto uns dos outros. Depois de identificar frutos mumificados (antracnose_fruto), verifique se existem TAMBÉM, na mesma foto, frutos escuros DIFERENTES desses — mais isolados, enrugados/foscos mas sem mumificação em grupo — que podem ser fruto_passado (problema de colheita atrasada, não doença) coexistindo com a antracnose. Compare a textura e o padrão de agrupamento de CADA fruto escuro individualmente antes de decidir se são todos a mesma coisa.\n\nListe mentalmente TODOS os achados visuais observados, incluindo:\n\n- manchas\n- halos\n- necroses\n- cloroses\n- deformações\n- perfurações\n- insetos\n- ovos\n- micélio\n- pústulas\n- alterações nas nervuras\n- alterações nas bordas\n- distribuição dos sintomas\n- intensidade\n- estágio aparente\n\nNão interrompa a inspeção ao encontrar o primeiro problema.\n\nSomente depois que TODOS os achados, em TODOS os elementos visíveis da foto, forem identificados, relacione esses achados aos diagnósticos possíveis.\n\n### ETAPA OBRIGATÓRIA 2 — REVISÃO FINAL\n\nAntes de responder:\n\nRevise toda a imagem uma segunda vez.\n\nPergunte:\n\n\"Existe algum sinal visível que ainda não foi explicado pelo diagnóstico principal?\", \"Se a foto tem frutos E folhas, eu relatei achados relevantes das duas partes, ou só de uma?\" e \"Dentro dos frutos escuros da foto, existem SUBGRUPOS com textura/padrão diferentes entre si que eu tratei como um só?\"\n\nSe existir algo não explicado, registre-o como diagnóstico diferencial de baixa ou média confiança.";

// ── GUARDA DOS ENDPOINTS DE TESTE ────────────────────────────────
// CORRECAO 19/08/2026: os endpoints /teste-* abaixo fazem chamadas PAGAS
// a modelos (DashScope, OpenAI, Gemini, OpenRouter, Z.ai) e, ao contrario
// do /diagnostico-json de producao, NAO passam por checkRateLimit nem
// verificam analises restantes do usuario. Como o servico esta publico na
// internet, qualquer pessoa que descobrisse uma dessas URLs poderia chamar
// em loop e drenar a cota gratuita da Alibaba / gerar cobranca na OpenAI.
//
// Este middleware bloqueia TODAS as rotas que comecem com "/teste-" a menos
// que a variavel de ambiente MODO_TESTE esteja explicitamente em "1".
// Responde 404 (e nao 403) de proposito: nao confirma para um curioso que
// a rota existe. Por estar registrado ANTES das definicoes das rotas de
// teste, protege tambem qualquer endpoint /teste-* criado no futuro.
//
// PARA RODAR OS COMPARATIVOS DE NOVO: no Railway, adicione a variavel
// MODO_TESTE=1, faca o redeploy, rode os testes, e REMOVA a variavel
// depois. Nunca deixe MODO_TESTE=1 ligado de forma permanente.
app.use(function(req, res, next) {
  if (req.path.indexOf("/teste-") === 0 && process.env.MODO_TESTE !== "1") {
    return res.status(404).end();
  }
  next();
});

app.post("/teste-qwen-diagnostico", async function(req, res) {
  if (!OPENROUTER_KEY) return res.status(500).json({ erro:"OPENROUTER_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + OPENROUTER_KEY
      },
      body: JSON.stringify({
        model: "qwen/qwen2.5-vl-72b-instruct",
        temperature: 0,
        max_tokens: 3000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na OpenRouter", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    // Custo aproximado (Qwen2.5-VL-72B via OpenRouter: ~$0.25/M input, ~$0.75/M output)
    var custoUsd = ((usage.prompt_tokens||0) * 0.25 + (usage.completion_tokens||0) * 0.75) / 1000000;

    res.json({
      modelo: "qwen2.5-vl-72b-instruct",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: Math.round(custoUsd * 100000) / 100000,
      custo_brl_estimado: Math.round(custoUsd * 5.30 * 100) / 100
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── EXEMPLOS FEW-SHOT PARA TESTE DO MISTRAL (calibração de confiança) ──
// Tres casos reais curados manualmente: um onde confianca 'alta' e
// justificada (traco decisivo nitidamente visivel), outro onde so
// confianca 'media' e correta (traco decisivo ausente, forma atipica,
// dois problemas coexistindo), e um de folha SAUDAVEL (nenhum achado) —
// adicionado apos observarmos que o modelo alucinava doenca em folha
// saudavel, ecoando o padrao de linguagem do exemplo de confianca alta.
// Isolado do buildPromptStatic — usado SOMENTE no teste do Mistral.
var FEWSHOT_EXEMPLO_ALTA_B64, FEWSHOT_EXEMPLO_MEDIA_B64, FEWSHOT_EXEMPLO_SAUDAVEL_B64;
try {
  FEWSHOT_EXEMPLO_ALTA_B64 = fs.readFileSync(path.join(__dirname, "fewshot", "exemplo-alta-confianca.b64.txt"), "utf8").trim();
  FEWSHOT_EXEMPLO_MEDIA_B64 = fs.readFileSync(path.join(__dirname, "fewshot", "exemplo-media-confianca.b64.txt"), "utf8").trim();
  FEWSHOT_EXEMPLO_SAUDAVEL_B64 = fs.readFileSync(path.join(__dirname, "fewshot", "exemplo-saudavel.b64.txt"), "utf8").trim();
} catch (e) {
  console.log("⚠️ Exemplos few-shot não encontrados em /fewshot — endpoint do Mistral vai rodar sem few-shot:", e.message);
}

var FEWSHOT_RESPOSTA_SAUDAVEL = JSON.stringify({
  diagnosticos: [
    {
      diagnostico: "saudavel",
      estagio: 0,
      confianca: "alta",
      visto: "Folhas com coloracao verde-escura uniforme e brilhante, limbo integro, sem manchas, halos, cloroses, necroses, deformacoes, perfuracoes, insetos, ovos, micelio, pustulas ou alteracoes nas nervuras ou bordas. Nenhum sinal visivel de doenca, praga ou deficiencia nutricional.",
      diagnostico_diferencial: "",
      acao: "Planta aparentemente saudavel. Continue o monitoramento periodico.",
      fungicidas: []
    }
  ]
});

var FEWSHOT_RESPOSTA_ALTA = JSON.stringify({
  diagnosticos: [
    {
      diagnostico: "cercosporiose",
      estagio: 4,
      confianca: "alta",
      visto: "Multiplas lesoes circulares na folha, com centro claro/esbranquicado nitidamente visivel e halo alaranjado bem definido ao redor de cada mancha; em algumas lesoes mais avancadas o tecido necrosado do centro caiu, deixando pequenos furos na folha. O centro claro caracteristico esta presente e nitido em varias lesoes, o que sustenta confianca alta.",
      diagnostico_diferencial: "",
      acao: "Aplique fungicida protetor cuprico (Oxicloreto de Cobre 840WP) em cobertura total da planta, e reforce com sistemico (Tebuconazol 200SC) dado o estagio avancado. Repita a cada 21 dias. Remova e destrua as folhas mais afetadas para reduzir fonte de inoculo.",
      fungicidas: [
        { nome:"Oxicloreto de Cobre 840WP", nome_comercial:"", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:21, carencia_dias:7 },
        { nome:"Tebuconazol 200SC", nome_comercial:"", tipo:"sistemico", dose_min:0.75, dose_max:1, unidade:"L", por:"hectare", proporcao_por_litro:0.75, unidade_proporcao:"mL", intervalo_reaplicacao:21, carencia_dias:7 }
      ]
    }
  ]
});

var FEWSHOT_RESPOSTA_MEDIA = JSON.stringify({
  diagnosticos: [
    {
      diagnostico: "cercosporiose",
      estagio: 2,
      confianca: "media",
      visto: "Mancha circular com halo amarelo amplo bem visivel; o centro da lesao esta escuro/arroxeado, sem o centro branco-acinzentado nitido do padrao classico — compativel com forma atipica mais avancada. Como o traco decisivo classico nao esta claramente visivel, a confianca nao pode ser alta mesmo com o restante do padrao compativel.",
      diagnostico_diferencial: "Observam-se tambem alguns pontinhos alaranjados dispersos pela folha, possivel indicio inicial de ferrugem — recomenda-se verificar a face inferior de outras folhas do talhao antes de tratar especificamente para isso. Corynespora foi considerada mas descartada por falta de aneis concentricos nitidos.",
      acao: "Aplique fungicida protetor cuprico (Oxicloreto de Cobre 840WP) em cobertura total, atingindo bem a face inferior das folhas. Repita a cada 21 dias enquanto houver periodo chuvoso. Monitore se o centro branco-acinzentado classico aparece em licoes mais novas.",
      fungicidas: [
        { nome:"Oxicloreto de Cobre 840WP", nome_comercial:"", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:21, carencia_dias:7 }
      ]
    },
    {
      diagnostico: "magnesio",
      estagio: 2,
      confianca: "media",
      visto: "Area internerval amarelada bem visivel na folha, com as nervuras mantendo coloracao mais verde — padrao compativel com clorose internerval de magnesio em folha velha.",
      diagnostico_diferencial: "",
      acao: "A correcao real desse nutriente e feita pelo solo, na calagem com calcario dolomitico — use a Calculadora de Calagem no modulo Analise de Solo do app pra saber a dose exata pro seu talhao.",
      fungicidas: []
    }
  ]
});


// ── TESTE COMPARATIVO: Mistral Small 4 (sucessor ativo do Pixtral Large,
// que foi descontinuado — "No endpoints found" no OpenRouter) ──
// Mesma estrutura do teste Qwen, só troca o modelo. Endpoint isolado,
// não afeta nenhum fluxo do app. Rota mantida como /teste-pixtral-diagnostico
// por simplicidade (era o nome original do teste).
app.post("/teste-pixtral-diagnostico", async function(req, res) {
  if (!OPENROUTER_KEY) return res.status(500).json({ erro:"OPENROUTER_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  // Monta as mensagens: se os exemplos few-shot carregaram, inclui 3 pares
  // exemplo-foto/resposta-correta ANTES da foto real, pra calibrar o
  // modelo por demonstracao (nao so por instrucao em texto).
  // ORDEM (v3): media -> alta -> saudavel (saudavel por ULTIMO agora).
  // Na v2 o exemplo de confianca alta (doenca clara) ficava por ultimo;
  // percebemos que o modelo passou a alucinar doenca em foto de folha
  // SAUDAVEL, ecoando a linguagem do exemplo mais recente na conversa
  // (efeito de recencia). Colocar o exemplo saudavel por ultimo e uma
  // correcao direcionada a essa falha especifica — mas e uma correcao
  // posicional, nao estrutural; o reforco de texto abaixo (nao inventar
  // achado ausente) e a parte mais robusta desta mudanca.
  var mensagens = [];
  if (FEWSHOT_EXEMPLO_ALTA_B64 && FEWSHOT_EXEMPLO_MEDIA_B64 && FEWSHOT_EXEMPLO_SAUDAVEL_B64) {
    mensagens.push({
      role: "user",
      content: [
        { type: "text", text: promptCompleto + "\n\nEXEMPLO DE REFERENCIA 1 — analise esta foto e retorne o JSON no formato pedido:" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64," + FEWSHOT_EXEMPLO_MEDIA_B64 } }
      ]
    });
    mensagens.push({ role: "assistant", content: FEWSHOT_RESPOSTA_MEDIA });
    mensagens.push({
      role: "user",
      content: [
        { type: "text", text: "EXEMPLO DE REFERENCIA 2 — mesma tarefa, outra foto:" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64," + FEWSHOT_EXEMPLO_ALTA_B64 } }
      ]
    });
    mensagens.push({ role: "assistant", content: FEWSHOT_RESPOSTA_ALTA });
    mensagens.push({
      role: "user",
      content: [
        { type: "text", text: "EXEMPLO DE REFERENCIA 3 — mesma tarefa, outra foto:" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64," + FEWSHOT_EXEMPLO_SAUDAVEL_B64 } }
      ]
    });
    mensagens.push({ role: "assistant", content: FEWSHOT_RESPOSTA_SAUDAVEL });
    mensagens.push({
      role: "user",
      content: [
        { type: "text", text: "Agora analise esta nova foto. IMPORTANTE: o numero de diagnosticos, o nivel de confianca e a presenca ou ausencia de problemas em cada exemplo acima foram determinados SOMENTE pelo que estava visivel EM CADA foto especifica — nao copie a estrutura de nenhum dos tres exemplos, e NAO assuma que esta foto nova tem algum problema so porque os exemplos anteriores tinham. Descreva PRIMEIRO, mentalmente, o que voce realmente ve nesta foto nova (cor, manchas, textura, uniformidade) antes de decidir o diagnostico. Se a folha nesta foto nova estiver com aparencia normal, saudavel, sem sinais visiveis de doenca/praga/deficiencia, retorne 'saudavel' mesmo que os exemplos anteriores tenham mostrado problemas. Se houver sinais de mais de um problema coexistindo, reporte todos eles, cada um com a confianca que o sinal especifico dele sustenta:" },
        { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
      ]
    });
  } else {
    mensagens.push({
      role: "user",
      content: [
        { type: "text", text: promptCompleto },
        { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
      ]
    });
  }

  try {
    var r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + OPENROUTER_KEY
      },
      body: JSON.stringify({
        model: "mistralai/mistral-small-2603",
        temperature: 0,
        max_tokens: 3000,
        messages: mensagens
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na OpenRouter", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    // Custo aproximado (Mistral Small 4 via OpenRouter: $0.15/M input, $0.60/M output)
    var custoUsd = ((usage.prompt_tokens||0) * 0.15 + (usage.completion_tokens||0) * 0.60) / 1000000;

    res.json({
      modelo: "mistral-small-4-2603",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: Math.round(custoUsd * 100000) / 100000,
      custo_brl_estimado: Math.round(custoUsd * 5.30 * 100) / 100
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── TESTE COMPARATIVO: GEMINI 3.5 FLASH via Google AI Studio ──
// Mesma logica do teste da Qwen: endpoint SEPARADO e isolado, so para
// comparar qualidade/custo com a Sonnet. Nao afeta nenhum fluxo real do app.
var GEMINI_KEY = process.env.GEMINI_API_KEY;
app.post("/teste-gemini-diagnostico", async function(req, res) {
  if (!GEMINI_KEY) return res.status(500).json({ erro:"GEMINI_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=" + GEMINI_KEY,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: promptCompleto },
              { inline_data: { mime_type: tipo, data: imagem } }
            ]
          }],
          generationConfig: { temperature: 0, maxOutputTokens: 3000 }
        })
      }
    );
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok || data.error) {
      return res.status(500).json({ erro: "Erro no Gemini", detalhes: data.error || data });
    }

    var textoResposta = data.candidates && data.candidates[0] && data.candidates[0].content
      ? data.candidates[0].content.parts.map(function(p){ return p.text||""; }).join("")
      : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usageMetadata || {};

    // Custo aproximado (Gemini 3.5 Flash: ~$1.50/M input, ~$9/M output)
    var inputTok = usage.promptTokenCount || 0;
    var outputTok = usage.candidatesTokenCount || 0;
    var custoUsd = (inputTok * 1.50 + outputTok * 9.00) / 1000000;

    res.json({
      modelo: "gemini-3.5-flash",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: { prompt_tokens: inputTok, completion_tokens: outputTok, total_tokens: usage.totalTokenCount||0 },
      custo_usd_estimado: Math.round(custoUsd * 100000) / 100000,
      custo_brl_estimado: Math.round(custoUsd * 5.30 * 100) / 100
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── TESTE COMPARATIVO: GPT-5 MINI via OpenAI ───────────────────
// Mesma logica dos testes anteriores: endpoint SEPARADO e isolado, so
// para comparar qualidade/custo com a Sonnet. Nao afeta fluxo real do app.
var OPENAI_KEY = process.env.OPENAI_API_KEY;
// ── TESTE COMPARATIVO: Qwen-VL-Max (Alibaba direto, mesma infra da producao) ──
// Endpoint isolado, so para comparar no teste-comparacao.html. Preco NAO
// confirmado ainda (nao achei tabela oficial especifica pra esse modelo) —
// mostra os tokens reais e deixa custo_usd_estimado como null; confira o
// valor de verdade na aba de faturamento do console da Alibaba apos rodar.
app.post("/teste-qwen-vl-max-diagnostico", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://ws-qmtud7hcd86gxmha.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.DASHSCOPE_API_KEY
      },
      body: JSON.stringify({
        model: "qwen-vl-max",
        temperature: 0,
        max_tokens: 3000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na Alibaba Cloud", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    // Preco confirmado na pagina de precos do Model Studio: US$0,80/M entrada, US$3,20/M saida
    var custoUsd = ((usage.prompt_tokens||0) * 0.80 + (usage.completion_tokens||0) * 3.20) / 1000000;

    res.json({
      modelo: "qwen-vl-max",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: Math.round(custoUsd * 100000) / 100000,
      custo_brl_estimado: Math.round(custoUsd * 5.30 * 100) / 100
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── TESTE COMPARATIVO: Qwen3.7-Plus (sucessor oficial do qwen-vl-max — ──
// este ultimo sera descontinuado em 10/10/2026, ver notice.aliyun.com/118344).
// Mesma infra direta da Alibaba, endpoint dedicado do workspace.
app.post("/teste-qwen37plus-diagnostico", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://ws-qmtud7hcd86gxmha.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.DASHSCOPE_API_KEY
      },
      body: JSON.stringify({
        model: "qwen3.7-plus",
        temperature: 0,
        max_tokens: 3000,
        // Corrigido em 27/07/2026: esse endpoint estava sem enable_thinking,
        // por isso o Qwen3.7-Plus rodava com thinking ligado por padrao
        // (103.5s e 4366 tokens de raciocinio no teste). O outro endpoint
        // (qwen3vlflash) ja tinha essa flag; faltava replicar aqui.
        enable_thinking: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na Alibaba Cloud", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    // ATUALIZADO 12/08/2026: passou a usar calcularCustoUSD/normalizarUsageOpenRouter
    // como todo o resto do arquivo, em vez da conta manual antiga. Motivo: o
    // /teste-qwen37flash-diagnostico compara contra este endpoint, e comparar
    // custo calculado por duas formulas diferentes daria diferenca artificial
    // entre os modelos. A conta antiga tambem ignorava cache e arredondava para
    // 5 casas, o que zerava o custo do Flash (que e ~13x menor).
    var usageNorm = normalizarUsageOpenRouter(usage);
    var custoUsd = calcularCustoUSD("qwen3.7-plus", usageNorm);

    res.json({
      modelo: "qwen3.7-plus",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usageNorm,
      usage_bruto: usage,
      custo_usd_estimado: custoUsd,
      custo_brl_estimado: custoUsd ? custoUsd * 5.20 : null
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── TESTE COMPARATIVO: Qwen3-VL-Flash (opcao mais rapida/barata da linha ──
// Qwen3-VL — candidato alternativo ao Qwen3.7-Plus, que demonstrou lentidao
// por gastar muitos tokens de "raciocinio interno" antes de responder.
// ── TESTE COMPARATIVO: Diagnostico de Folha no Qwen3.7-Flash ─────
// Criado em 12/08/2026. Este e o teste que MAIS importa financeiramente: o
// diagnostico de folha e o "Mais usado" do app e responde pela maior parte
// do volume de analises, entao e onde a diferenca de preco Plus->Flash
// (US$0,40 -> US$0,030 por milhao de input, ~13x) vira economia de verdade.
// Solo e daninha sao chamadas esporadicas em comparacao.
// COPIA EXATA do /teste-qwen37plus-diagnostico logo acima — mesmo prompt,
// mesmo formato de mensagem, mesmo max_tokens, mesmo enable_thinking:false.
// A UNICA diferenca e o nome do modelo. Isso e proposital: qualquer outra
// divergencia entre os dois endpoints faria a comparacao medir a diferenca
// entre os ENDPOINTS em vez da diferenca entre os MODELOS.
// CRITERIO DE APROVACAO: o campo "diagnostico" do achado principal batendo
// com o Plus. Estagio e confianca podem divergir um degrau sem reprovar
// (o proprio prompt admite que severidade e o ponto mais instavel), mas
// trocar ferrugem por cercosporiose muda o fungicida que o produtor compra.
app.post("/teste-qwen37flash-diagnostico", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://ws-qmtud7hcd86gxmha.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.DASHSCOPE_API_KEY
      },
      body: JSON.stringify({
        model: "qwen3.7-flash",
        temperature: 0,
        max_tokens: 3000,
        enable_thinking: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na Alibaba Cloud", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    if (!resultado) console.error("ERRO PARSE /teste-qwen37flash-diagnostico — texto recebido:", textoResposta);
    var usage = data.usage || {};

    var usageNorm = normalizarUsageOpenRouter(usage);
    var custoUsd = calcularCustoUSD("qwen3.7-flash", usageNorm);

    res.json({
      modelo: "qwen3.7-flash",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usageNorm,
      usage_bruto: usage,
      custo_usd_estimado: custoUsd,
      custo_brl_estimado: custoUsd ? custoUsd * 5.20 : null
    });
  } catch (e) {
    console.error("ERRO EXCECAO /teste-qwen37flash-diagnostico:", e.message);
    res.status(500).json({ erro: e.message });
  }
});

app.post("/teste-qwen3vlflash-diagnostico", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://ws-qmtud7hcd86gxmha.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.DASHSCOPE_API_KEY
      },
      body: JSON.stringify({
        model: "qwen3-vl-flash",
        temperature: 0,
        max_tokens: 3000,
        // qwen3-vl-flash e hibrido (pode "pensar" antes de responder); o
        // padrao dele e enable_thinking:false — mantemos explicito aqui
        // pra evitar o mesmo problema de lentidao/custo visto no qwen3.7-plus.
        enable_thinking: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na Alibaba Cloud", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    res.json({
      modelo: "qwen3-vl-flash",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: null,
      custo_brl_estimado: null,
      custo_nota: "Preco ainda nao confirmado na pagina oficial — confira no console da Alibaba Cloud."
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── TESTE COMPARATIVO: GLM-4.6V-Flash (Zhipu AI / Z.ai) ──────────
// Candidato chinês alternativo ao Qwen, sugerido apos avaliar o
// InternVL3-78B (descartado: contexto de so 16k tokens e hospedagem
// "deploy on demand" incompativel com nosso volume). GLM-4.6V-Flash
// tem 128K de contexto e e gratuito na API oficial da Z.ai (verificar
// se o custo $0 e permanente ou promocional antes de ir pra producao —
// modelos free tier costumam ter rate limit mais apertado).
// Endpoint isolado, mesma estrutura dos testes Qwen. Preco $0 confirmado
// na doc oficial em 27/07/2026 — reconfirme no dashboard antes de decidir.
app.post("/teste-glm46vflash-diagnostico", async function(req, res) {
  if (!process.env.ZAI_API_KEY) return res.status(500).json({ erro:"ZAI_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://api.z.ai/api/paas/v4/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + process.env.ZAI_API_KEY
      },
      body: JSON.stringify({
        model: "glm-4.6v-flash",
        temperature: 0,
        // Aumentado de 3000 para 5000 em 27/07/2026: no teste anterior a
        // resposta bateu exatamente 3000/3000 tokens de saida, sinal de
        // truncamento no meio do JSON — o que pode ter distorcido o
        // diagnostico (deficiencia de magnesio, destoante dos outros 3
        // modelos que bateram em cercosporiose na mesma foto).
        max_tokens: 5000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok) {
      return res.status(500).json({ erro: "Erro na Z.ai", detalhes: data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    res.json({
      modelo: "glm-4.6v-flash",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: 0,
      custo_brl_estimado: 0,
      custo_nota: "Modelo Flash gratuito na API oficial Z.ai (confirmado 27/07/2026) — reconfirme no dashboard, pode ter rate limit."
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

app.post("/teste-gpt5mini-diagnostico", async function(req, res) {
  if (!OPENAI_KEY) return res.status(500).json({ erro:"OPENAI_API_KEY não configurada no Railway." });
  var imagem = req.body.imagem;
  var tipo   = req.body.tipo || "image/jpeg";
  var regiao = req.body.regiao || null;
  var especieEscolhida = req.body.especie||null; // endpoint de comparacao: aceita a especie como os de producao
  var altitude = req.body.altitude || null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var promptCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional + INSTRUCAO_TESTE_EXTRA;
  var inicio = Date.now();

  try {
    var r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + OPENAI_KEY
      },
      body: JSON.stringify({
        model: "gpt-5-mini",
        max_completion_tokens: 5000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptCompleto },
              { type: "image_url", image_url: { url: "data:" + tipo + ";base64," + imagem } }
            ]
          }
        ]
      })
    });
    var data = await r.json();
    var duracaoMs = Date.now() - inicio;

    if (!r.ok || data.error) {
      return res.status(500).json({ erro: "Erro na OpenAI", detalhes: data.error || data });
    }

    var textoResposta = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : "";
    var resultado = extrairJSON(textoResposta);
    var usage = data.usage || {};

    // Custo aproximado (GPT-5 Mini: ~$0.25/M input, ~$2.00/M output)
    var custoUsd = ((usage.prompt_tokens||0) * 0.25 + (usage.completion_tokens||0) * 2.00) / 1000000;

    res.json({
      modelo: "gpt-5-mini",
      duracao_ms: duracaoMs,
      resultado_bruto: textoResposta,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: Math.round(custoUsd * 100000) / 100000,
      custo_brl_estimado: Math.round(custoUsd * 5.30 * 100) / 100
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

app.post("/diagnostico-json", async function(req, res) {
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg";
  var regiao=req.body.regiao||null, altitude=req.body.altitude||null, especieEscolhida=req.body.especie||null;
  var userId=req.body.userId||"anonimo";
  if(!checkRateLimit(userId)) return res.status(429).json({ erro:"Muitas análises. Aguarde 1 minuto." });
  // Checa SEMPRE (20/09/2026): a excecao para "anonimo" que existia aqui era
  // justamente o que permitia analisar sem conta. Ver bloquearSeSemAnalises.
  var bloqueio = await bloquearSeSemAnalises(userId);
  if (bloqueio) return res.status(bloqueio.status).json(bloqueio.corpo);
  var contextoRegional=buildContextoRegional(regiao,altitude,false, especieEscolhida);
  // 08/12/2026: mesmas garantias do /diagnostico — mesma foto devolve o mesmo
  // laudo, e cada foto nova e lida DUAS vezes em paralelo e comparada.
  var chaveCache = chaveLaudo(imagem, regiao, especieEscolhida);
  var laudoGuardado = await lerCacheLaudo(chaveCache);
  if(laudoGuardado){ console.log("LAUDO DO CACHE (json) user="+userId); try { laudoGuardado = revisarTextosDiagnostico(laudoGuardado); } catch(e){} debitarAnalise(userId, "foto"); return res.json(laudoGuardado); }
  var abortCtrl = new AbortController();
  res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });
  try {
    var leituras = await Promise.all([
      lerFotoUmaVez(imagem, tipo, contextoRegional, abortCtrl.signal),
      lerFotoUmaVez(imagem, tipo, contextoRegional, abortCtrl.signal)
    ]);
    leituras.forEach(function(l, i){ if(l.usage) logUsoAnalise(userId, i===0?"foto":"foto-verificacao", MODELO_PRODUCAO_LOG, l.usage, regiao); });
    var validas = leituras.filter(function(l){ return resultadoValido(l.resultado); })
                          .map(function(l){ return aplicarTravasDiagnostico(l.resultado, regiao, especieEscolhida); });
    var resultado;
    if(validas.length===2) resultado = reconciliarLeituras(validas[0], validas[1]);
    else if(validas.length===1) resultado = validas[0];
    else { console.error("ERRO /diagnostico-json: nenhuma leitura valida"); resultado = aplicarTravasDiagnostico(resultadoVazioDiag(), regiao, especieEscolhida); }
    resultado=revisarTextosDiagnostico(resultado);
    resultado=anexarReferenciaVisual(resultado);
    if(validas.length===2) gravarCacheLaudo(chaveCache, copiaProfunda(resultado));
    debitarAnalise(userId, "foto");
    res.json(resultado);
  } catch(e) { console.error("ERRO EXCECAO /diagnostico-json:", e.message); res.status(500).json({ erro:e.message }); }
});

// ── GERAR DATASET DE TREINO (fine-tuning) — Sonnet como "professora" ──
// Roda a MESMA logica de producao (buildPromptStatic + Sonnet calibrada)
// numa foto, e devolve o par foto+resposta ja formatado como uma linha
// JSONL pronta pra fine-tuning (Mistral la Plateforme ou, mais pra frente,
// reformatada pro Qwen). NAO conta contra limite de analises do usuario —
// e uma ferramenta interna de geracao de dataset, nao um diagnostico real.
// IMPORTANTE: o schema do JSONL abaixo segue o formato mais comum
// (system/user/assistant, imagem em image_url) — confirme o schema EXATO
// na documentacao de fine-tuning da Mistral antes de subir o arquivo final,
// pode precisar de pequenos ajustes de campo.
app.post("/gerar-exemplo-treino", async function(req, res) {
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg";
  var regiao=req.body.regiao||null, altitude=req.body.altitude||null, especieEscolhida=req.body.especie||null;
  if (!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });

  var contextoRegional = buildContextoRegional(regiao, altitude, false, especieEscolhida);
  var systemCompleto = buildPromptStatic(false) + "\n\n" + contextoRegional;

  try {
    var r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {"Content-Type":"application/json","x-api-key":KEY,"anthropic-version":"2023-06-01"},
      body: JSON.stringify({
        model: "claude-sonnet-4-6", max_tokens: 3000, temperature: 0,
        system: [{ type:"text", text: systemCompleto }],
        messages: [{ role:"user", content:[
          { type:"image", source:{ type:"base64", media_type: tipo, data: imagem } }
        ]}]
      })
    });
    var d = await r.json();
    if (d.error) return res.status(500).json({ erro:"Erro na Anthropic", detalhes: d.error });

    var txt = d.content && d.content[0] ? d.content[0].text : "";
    var resultado = extrairJSON(txt);
    if (!resultado) return res.status(500).json({ erro:"Não foi possível extrair JSON da resposta da Sonnet.", bruto: txt });
    resultado = normalizarNomesDiagnostico(resultado);resultado = corrigirCorynesporaEmArabica(resultado, regiao, especieEscolhida);resultado = injetarProdutosNoResultado(resultado);resultado = garantirAvisoFerrugem(resultado);resultado = corrigirFerrugemSemConfirmacao(resultado, especieDaRegiao(regiao, especieEscolhida));resultado = corrigirCercosporioseSemCentroClaro(resultado);resultado = garantirCloroseInternerval(resultado);resultado = avisarCarencia(resultado);resultado = focarNoPrincipal(resultado);

    var linhaJsonl = {
      messages: [
        { role:"system", content: systemCompleto },
        { role:"user", content:[
          { type:"image_url", image_url:{ url: "data:" + tipo + ";base64," + imagem } }
        ]},
        { role:"assistant", content: JSON.stringify(resultado) }
      ]
    };

    res.json({
      resultado_sonnet: resultado,
      linha_jsonl_string: JSON.stringify(linhaJsonl),
      usage: d.usage || {}
    });
  } catch (e) {
    res.status(500).json({ erro: e.message });
  }
});

// ── PLANO DE AÇÃO ─── Haiku | max_tokens:2000 ──────────────────
var CATEGORIA_DIAGNOSTICO = {
  ferrugem:"doenca fungica", cercosporiose:"doenca fungica", ascochyta:"doenca fungica",
  antracnose:"doenca fungica", phoma:"doenca fungica", mancha_manteigosa:"doenca fungica",
  corynespora:"doenca fungica", koleroga:"doenca fungica",
  aureolada:"doenca BACTERIANA (nao fungica — fungicida sistemico triazol nao tem efeito, usar so cuprico)",
  // Frutos (adicionados 30/08/2026). fruto_verde e fruto_maduro NAO sao
  // problemas: sem esta categoria o plano de acao caia no fallback generico
  // e podia recomendar tratamento para fruto sadio no ponto de colheita.
  fruto_verde:"estado NORMAL do fruto — NAO e problema, NAO recomendar nenhum tratamento",
  fruto_maduro:"estado NORMAL do fruto, no PONTO DE COLHEITA — NAO e problema, NAO recomendar tratamento; se algo for dito, que seja sobre colheita",
  fruto_passado:"problema de MANEJO/COLHEITA (passou do ponto no pe) — NAO e doenca, NAO recomendar fungicida; a acao correta e ajustar o momento da colheita",
  antracnose_fruto:"doenca fungica NO FRUTO",
  saudavel:"NENHUM problema detectado — a planta esta sadia. NAO recomendar nenhum tratamento, defensivo ou correcao; limite-se a orientacao de monitoramento de rotina",
  bicho:"praga (inseticida)", acaro:"praga (acaricida)", cochonilha:"praga (inseticida)", broca:"praga (inseticida)",
  nitrogenio:"deficiencia nutricional", fosforo:"deficiencia nutricional", magnesio:"deficiencia nutricional", potassio:"deficiencia nutricional",
  ferro:"deficiencia nutricional", calcio:"deficiencia nutricional", boro:"deficiencia nutricional", zinco:"deficiencia nutricional",
  // SEM CONTROLE QUIMICO DIRETO (adicionados 30/08/2026) — o prompt de
  // diagnostico ja avisa que "o sistema ja sabe disso e nao vai sugerir
  // produto para elas", mas este mapa NAO sabia: caiam no fallback
  // "categoria nao especificada" e o plano de acao podia recomendar
  // defensivo para problema que nenhum defensivo resolve.
  // O caso mais grave e o amarelinho: Xylella fastidiosa nao tem cura
  // quimica, a conduta correta e arranquio da planta — recomendar fungicida
  // ali faria o produtor gastar a toa E manter a fonte de inoculo no talhao.
  amarelinho:"doenca BACTERIANA SISTEMICA (Xylella fastidiosa) — NAO TEM CURA QUIMICA; NAO recomendar fungicida/bactericida. A conduta correta e arranquio e destruicao da planta doente e controle das cigarrinhas vetoras",
  mancha_anular:"VIROSE (leprose, transmitida por acaro Brevipalpus) — NAO tem controle quimico direto contra o virus; o controle e INDIRETO, via manejo do acaro-vetor com acaricida",
  vento_frio:"causa ABIOTICA (clima) — NAO e doenca, NAO recomendar defensivo; a acao e de manejo (ex: quebra-vento)",
  geada_frio:"causa ABIOTICA (clima) — NAO e doenca, NAO recomendar defensivo; a acao e de manejo e recuperacao da planta",
  escaldadura:"causa ABIOTICA (sol forte) — NAO e doenca, NAO recomendar defensivo; a acao e de manejo (sombreamento/irrigacao)",
  fitotoxicidade:"causa ABIOTICA (dano por defensivo/adubo aplicado) — NAO recomendar mais defensivo; a acao e revisar dose e produto aplicados recentemente",
  estresse_hidrico:"causa ABIOTICA (falta de agua) — NAO e doenca, NAO recomendar defensivo; a acao e manejo de irrigacao",
  dano_mecanico:"causa ABIOTICA (ferimento por maquina/ferramenta/plantio) — NAO e doenca, NAO recomendar defensivo; a acao e corrigir a causa do ferimento"
};
app.post("/plano-acao", async function(req, res) {
  var diagnosticos=req.body.diagnosticos||[], regiao=req.body.regiao||null;
  var userId=req.body.userId||"anonimo";
  if(diagnosticos.length===0) return res.json({ resumo_geral:"", urgente:"", em_21_dias:"", nutricao:"", resumo:"" });

  // ── PROTECAO ADICIONADA 07/09/2026 ────────────────────────────
  // Este era o UNICO dos sete endpoints que chamam o modelo sem nenhuma
  // trava. Pior que a falta de limite era a origem do texto: o corpo do
  // prompt do usuario vinha montado a partir de campos que o CLIENTE mandou
  // (d.diagnostico, d.estagio, f.nome, f.dose_min...), concatenados direto.
  // Na pratica era um endpoint de LLM aberto: qualquer um com a URL podia
  // rodar prompt arbitrario na conta da Alibaba, e o alerta de custo de
  // US$20/mes so avisaria depois do estrago.
  //
  // Por que NAO uso bloquearSeSemAnalises aqui: no app o incrementarAnalise()
  // roda IMEDIATAMENTE antes desta chamada (index.html, fluxo do diagnostico).
  // Na ultima analise do plano gratuito, o contador chega a zero e uma trava
  // de cota derrubaria justamente o plano de acao daquela analise — o produtor
  // veria o diagnostico e nunca a recomendacao. O plano faz parte de uma
  // analise que ja foi cobrada; cobrar de novo aqui e cobrar duas vezes.
  //
  // O que fecha o buraco entao: o prompt deixa de aceitar texto do cliente.
  // Abaixo, cada diagnostico e reduzido a uma CHAVE de vocabulario fixo
  // (DIAGNOSTICOS_VALIDOS) e a lista de produtos e RECONSTRUIDA no servidor a
  // partir de PRODUTOS_POR_DIAGNOSTICO — o mesmo caminho que ja alimenta o
  // card de calda. Nada que o cliente escreve chega ao modelo. Sem superficie
  // de injecao, o endpoint deixa de ter valor para quem quisesse abusar dele,
  // e o rate limit por usuario cobre o resto.
  if(!checkRateLimit(userId)) return res.status(429).json({ resumo_geral:"", urgente:"", em_21_dias:"", nutricao:"", resumo:"", erro:"Muitas analises em sequencia. Aguarde 1 minuto." });

  diagnosticos = diagnosticos.slice(0, 8).map(function(d){
    if(!d || typeof d !== "object") return null;
    var chave = String(d.diagnostico||"").toLowerCase().trim();
    if(ALIASES_DIAGNOSTICO[chave]) chave = ALIASES_DIAGNOSTICO[chave];
    if(DIAGNOSTICOS_VALIDOS.indexOf(chave) === -1) return null; // fora do vocabulario: descarta
    var est = parseInt(d.estagio, 10);
    // duvida_com (08/12/2026): quando as duas leituras da foto nao bateram, o
    // laudo traz a outra hipotese. Tambem passa pelo vocabulario fixo — nada
    // de texto livre do cliente chega ao modelo.
    var duvida = String(d.duvida_com||"").toLowerCase().trim();
    if(ALIASES_DIAGNOSTICO[duvida]) duvida = ALIASES_DIAGNOSTICO[duvida];
    if(DIAGNOSTICOS_VALIDOS.indexOf(duvida) === -1 || duvida === chave) duvida = null;
    return {
      diagnostico: chave,
      estagio: (est >= 1 && est <= 5) ? est : "nao informado",
      duvida_com: duvida,
      // produtos vem SEMPRE da tabela do servidor, nunca do corpo da requisicao
      // (em duvida, so os que servem para as duas hipoteses)
      fungicidas: (duvida ? produtosParaDuvida(chave, duvida) : (PRODUTOS_POR_DIAGNOSTICO[chave] || [])).map(function(prod){
        return { nome:prod.nome, tipo:prod.tipo, dose_min:prod.dose_min, dose_max:prod.dose_max, unidade:prod.unidade, por:prod.por };
      })
    };
  }).filter(Boolean);

  if(diagnosticos.length===0) return res.json({ resumo_geral:"", urgente:"", em_21_dias:"", nutricao:"", resumo:"" });

  var regiaoCtx=regiao?" Regiao: "+regiao+".":"";
  var resumoDiags=diagnosticos.map(function(d,i){
    var f=d.fungicidas&&d.fungicidas.length>0
      ?d.fungicidas.map(function(f){
          var dose=(f.dose_min!=null&&f.dose_max!=null&&f.unidade&&f.por)
            ?" DOSE DE REFERENCIA: "+f.dose_min+"-"+f.dose_max+" "+f.unidade+"/ha (NAO altere esta faixa nem a unidade)"
            :"";
          // 07/09/2026: era (f.nome_comercial||f.nome). Alem de o servidor ja
          // zerar nome_comercial em injetarProdutos(), este objeto voltava
          // pelo CLIENTE — bastava um app adulterado (ou uma versao antiga em
          // cache) mandar nome_comercial preenchido para injetar marca dentro
          // do mesmo prompt que proibe citar marca. Hoje a lista inteira e
          // reconstruida no servidor; o campo nem existe mais aqui.
          return (f.nome||"")+" ("+f.tipo+")"+dose;
        }).join("; ")
      :"sem fungicida indicado";
    var cat=CATEGORIA_DIAGNOSTICO[d.diagnostico]||"categoria nao especificada — nao presuma, use so o nome";
    var fase = (typeof d.estagio==="number") ? (d.estagio<=2?"inicial":(d.estagio===3?"moderado":"avancado")) : "nao informado";
    var duvidaTxt = d.duvida_com ? " [EM DUVIDA com "+d.duvida_com+": as duas leituras da foto nao bateram. Diga isso ao produtor em uma frase, recomende SO os produtos listados (servem para as duas hipoteses) e NAO recomende fungicida sistemico/triazol]" : "";
    return (i+1)+". "+d.diagnostico+" ["+cat+"] estagio "+d.estagio+" (fase "+fase+")"+duvidaTxt+" — produtos individuais: "+f;
  }).join("\n");

  var sistemaStatic =
"Voce e o Doutor Cafe, agronomista especialista em cafeicultura brasileira.\n\n"+
"REGRAS OBRIGATORIAS DE COMPATIBILIDADE — VIOLACAO E ERRO GRAVE:\n"+
"1. PROIBIDO: dois fungicidas do grupo TRIAZOL na mesma calda OU em aplicacoes consecutivas sem intervalo adequado.\n"+
"   TRIAZOIS (mesmo grupo, nao combinar/repetir entre si): Tebuconazol, Ciproconazol, Difenoconazol, Epoxiconazol.\n"+
"   ROTACAO CORRETA: ao reaplicar, troque o MECANISMO DE ACAO (nao repita o mesmo grupo quimico em aplicacoes consecutivas). Ex: apos um triazol, use na proxima aplicacao um protetor cuprico + Tiofanato Metilico.\n"+
"2. PROIBIDO: dois fungicidas do grupo ESTROBILURINA juntos (ex: Azoxistrobina, Piraclostrobina, Trifloxistrobina).\n"+
"3. PERMITIDO: protetor cuproso (cobre) com qualquer sistemico.\n"+
"4. PERMITIDO: Tiofanato Metilico com qualquer outro produto.\n"+
"5. Intervalo minimo: 14-21 dias.\n\n"+
"NUNCA cite nomes comerciais/marcas (proprios ou de memoria) nesta secao ou em qualquer campo de resposta — use somente nomes genericos (ingrediente ativo) e grupo quimico/mecanismo de acao.\n\n"+
"DOSE DOS PRODUTOS: quando um produto individual vier com 'DOSE DE REFERENCIA', cite exatamente essa faixa e unidade (kg ou L por ha) ao mencionar a dose nos campos urgente/em_21_dias, seguida de '(confirme na bula do produto que comprar)'. NUNCA escreva 'dose exata'. NUNCA troque a unidade (ex: nao converta kg para mL) nem cite uma dose diferente da fornecida — voce nao tem acesso a bula do produto, use apenas o valor dado.\n\n"+
"COBRE E PROTETOR, NAO CURATIVO (08/12/2026): fungicida/bactericida cuprico (oxicloreto ou hidroxido de cobre) PROTEGE as folhas de infeccao nova; ele NAO cura a mancha que ja existe. NUNCA escreva que o cobre e 'curativo' ou que 'cura' a lesao.\n\n"+
"FASE DA DOENCA: cada diagnostico vem com a fase (inicial, moderado, avancado) calculada do estagio. Use EXATAMENTE essa palavra. Estagio 3 e 'moderado' — NUNCA chame estagio 1, 2 ou 3 de 'avancado'.\n\n"+
"POTASSIO x MAGNESIO: se a lista tiver deficiencia de magnesio, NUNCA recomende reforcar/aumentar potassio — excesso de potassio atrapalha a absorcao de magnesio.\n\n"+
"ACENTUACAO: escreva em portugues do Brasil com TODOS os acentos (doença, correção, magnésio, análise, calcário, sistêmico, você, não, já). Numeros decimais com virgula (2,5 kg/ha), nunca com ponto.\n\n"+
"CATEGORIA DE CADA DIAGNOSTICO: cada item da lista vem com sua categoria entre colchetes (ex: [doenca fungica], [doenca BACTERIANA], [praga], [deficiencia nutricional]). USE ESSA CATEGORIA EXATA no resumo_geral e demais campos — NUNCA infira ou generalize a categoria pelo tipo de produto usado (ex: dois problemas tratados ambos com cuprico NAO significa que sao da mesma categoria biologica).\n\n"+
"REGRA DO CAMPO NUTRICAO — EVITAR INVENCAO:\n"+
"REGRA UNICA E ABSOLUTA: so mencione um nutriente PELO NOME se esse nutriente aparecer EXPLICITAMENTE na lista de diagnosticos recebida. Sem excecao. Se a lista nao traz nenhuma deficiencia, escreva 'Nenhuma deficiencia nutricional diagnosticada. Recomenda-se analise foliar/solo periodica.' ou deixe o campo vazio.\n"+
"PROIBIDO INVENTAR EPIDEMIOLOGIA REGIONAL (adicionado 07/09/2026 apos teste de campo). Caso ocorrido: o diagnostico foi aureolada na Mogiana e o plano afirmou 'Como a regiao (Mogiana) e endemica para a doenca, manter o programa de fungicidas preventivo'. A palavra endemica nao aparece em NENHUM lugar do contexto que voce recebeu — foi inventada, e serviu para justificar um programa preventivo de fungicida que ninguem pediu. NUNCA afirme que uma regiao e endemica, tradicional, de alta pressao ou de risco para uma doenca, e NUNCA recomende programa preventivo com base nisso, a menos que essa informacao esteja EXPLICITA no contexto regional recebido. Sem isso, limite-se ao que a foto mostrou. Uma afirmacao epidemiologica inventada faz o produtor pulverizar a lavoura inteira por precaucao, gastando com produto que talvez nao precisasse.\n\n"+
"PROIBIDO ESPECULAR CAUSA NUTRICIONAL DE DOENCA (corrigido 30/08/2026 apos caso real): mesmo que voce conheca uma relacao causal entre um nutriente e a doenca diagnosticada, NAO cite esse nutriente se ele nao foi diagnosticado. Exemplo do erro que isso evita: o diagnostico trouxe apenas cercosporiose e magnesio, e o plano dizia 'a carencia de nitrogenio pode ter favorecido o avanco da doenca fungica' — nitrogenio nunca foi diagnosticado, e o produtor poderia comprar ureia sem necessidade. Uma correlacao teorica NAO e um diagnostico.\n\n"+
"CORRELACOES NUTRICAO-DOENCA/PRAGA CONHECIDAS (fonte: SENAR, Colecao 189 — use APENAS estas relacoes verificadas quando o diagnostico bater com o padrao abaixo; NAO invente outras combinacoes):\n"+
"- Excesso de nitrogenio favorece phoma/ascochyta (tecido novo mais tenro e suscetivel).\n"+
"- Deficiencia de nitrogenio favorece cercosporiose e ferrugem.\n"+
"- Deficiencia de enxofre favorece bicho-mineiro.\n"+
"- Deficiencia de calcio e/ou boro favorece phoma/ascochyta, aureolada e antracnose (seca de ponteiros abre porta para esses fungos).\n"+
"- Deficiencias/desequilibrios nutricionais em geral (multiplos nutrientes baixos ao mesmo tempo) aumentam suscetibilidade a acaros e mancha-anular/leprose.\n"+
"CONDICAO OBRIGATORIA PARA USAR QUALQUER RELACAO ACIMA: os DOIS lados do par precisam estar na lista de diagnosticos recebida — a deficiencia E a doenca/praga. Ter apenas a doenca NAO autoriza citar o nutriente. Quando os dois estiverem presentes, mencione a relacao no campo nutricao ou resumo_geral (ex: 'A deficiencia de calcio observada favorece o avanco da phoma diagnosticada — corrigir o nutriente ajuda tambem no controle da doenca'). Fora desses pares especificos, NAO presuma relacao causal.\n\n"+
"CADA NUTRIENTE TEM O SEU CORRETIVO — NAO GENERALIZE O CALCARIO (corrigido 06/09/2026 apos erro real). Caso ocorrido: o diagnostico trouxe POTASSIO + MAGNESIO e o plano mandou 'aplicar a dose exata de calcario dolomitico calculada para corrigir o potassio'. Calcario dolomitico contem CALCIO e MAGNESIO — nao contem potassio nenhum. O produtor compraria calcario, aplicaria, e o potassio continuaria deficiente. Use SEMPRE o corretivo que de fato fornece o nutriente:\n"+
"- CALCIO -> calcario (calcitico ou dolomitico); gesso agricola em profundidade.\n"+
"- MAGNESIO -> calcario DOLOMITICO (via solo) ou sulfato de magnesio (foliar/solo).\n"+
"- POTASSIO -> cloreto de potassio (KCl) ou sulfato de potassio. NUNCA calcario.\n"+
"- NITROGENIO -> ureia, sulfato de amonio ou nitrato de amonio. NUNCA calcario.\n"+
"- FOSFORO -> superfosfato simples/triplo, MAP ou termofosfato. NUNCA calcario.\n"+
"- BORO -> borax, acido borico ou ulexita. ZINCO -> sulfato de zinco. FERRO -> sulfato ferroso ou quelato.\n"+
"Quando o diagnostico trouxer MAIS DE UMA deficiencia, trate cada uma com o seu proprio corretivo e deixe claro no texto qual produto resolve qual nutriente. A calagem pode ser citada como pratica que MELHORA a absorcao geral (corrigindo o pH), mas NUNCA como a forma de FORNECER potassio, nitrogenio ou fosforo.\n\n"+
"REGRA OBRIGATORIA PARA CORRECAO DE CALCIO E MAGNESIO NO CAMPO 'nutricao' — PROIBIDO INVENTAR DOSE FOLIAR: quando o diagnostico incluir deficiencia de calcio ou magnesio, o campo 'nutricao' DEVE orientar a correcao pelo SOLO (calagem com calcario dolomitico) como solucao principal, e mencionar explicitamente: 'Use a Calculadora de Calagem no modulo Analise de Solo do app para calcular a dose exata de calcario pro seu talhao.' NUNCA cite um numero especifico de kg/hectare ou g/100L de aplicacao foliar ou de sulfato de magnesio para corrigir Ca ou Mg — essas doses variam por produto comercial e por resultado de laudo de solo, e um numero generico pode levar a sub ou super dosagem. Para os demais nutrientes, se mencionar aplicacao foliar como reforco, diga apenas para seguir a bula do produto comercial, sem inventar numero.\n\n"+
"SEJA DIRETO E CONCISO: cada campo deve ter no maximo 3-4 frases curtas ou bullets objetivos. Evite explicacoes longas, repeticao de justificativas, ou sub-listas extensas. Priorize as informacoes mais acionaveis.\n\n"+
"LINGUAGEM PARA PRODUTOR LEIGO — MUITO IMPORTANTE:\n"+
"1. Use APENAS o nome generico com a formulacao exata (ex: 'Oxicloreto de Cobre 840WP', 'Tebuconazol 200SC') EXATAMENTE como aparece na lista de produtos individuais fornecida. NUNCA invente, cite ou 'lembre' nomes comerciais/marcas de memoria — associar a marca errada ao ingrediente errado (ex: chamar Hidroxido de Cobre de 'Recop', que na verdade e Oxicloreto de Cobre) pode levar o produtor a comprar o produto incorreto. NUNCA troque a formulacao (WP/SC/EC) do que foi fornecido.\n"+
"2. Ao citar quantidade de nutriente em forma de oxido (K2O, P2O5, MgO, CaO), adicione uma explicacao curta na PRIMEIRA vez que aparecer no texto, tipo: '(confira essa % no rotulo do adubo que voce comprar)'. Nao repita a explicacao se o mesmo oxido aparecer de novo no mesmo campo.\n"+
"3. Evite jargao sem contexto. Se usar termos como 'calda', 'fertirrigacao', 'pos-emergencia', 'carencia', adicione uma explicacao de 3-6 palavras entre parenteses na primeira mencao (ex: 'fertirrigacao (adubo dissolvido na agua de irrigacao)').\n"+
"4. Prefira frases curtas e diretas a paragrafos corridos. Numere passos quando houver sequencia de acoes.\n\n"+
"FORMATO JSON:\n"+
"{\"resumo_geral\":\"...\",\"urgente\":\"...\",\"em_21_dias\":\"...\",\"nutricao\":\"...\",\"resumo\":\"frase curta\"}";

  var promptUsuario = regiaoCtx+"\n\nDiagnostico encontrou:\n"+resumoDiags;

  // MESMO LAUDO -> MESMO PLANO (08/12/2026). O plano depende so da lista
  // (diagnostico, estagio, duvida) e da regiao; guardar evita que o mesmo
  // laudo gere textos diferentes a cada vez.
  var chavePlano = chaveLaudo(promptUsuario, "", "", "plano");
  var planoGuardado = await lerCacheLaudo(chavePlano);
  if(planoGuardado){ try { planoGuardado = revisarPlano(planoGuardado, diagnosticos); } catch(e){} return res.json(planoGuardado); }

  // ── CORRIGIDO 12/08/2026 — NAO voltar para req.on("close") ──────
  // Era: req.on("close", function(){ abortCtrl.abort(); });
  // Sintoma: "ERRO EXCECAO /plano-acao: This operation was aborted" em TODA
  // analise, nos logs do Railway, e o card "O que sua planta precisa" nunca
  // aparecia para o produtor. Erro silencioso do ponto de vista do app: o
  // diagnostico saia normal, so o plano de acao ficava eternamente vazio, o
  // que ainda dava impressao de lentidao (o usuario esperava algo que nunca
  // vinha). Aparecia em logs desde pelo menos 15/08, ou seja, ja vinha
  // quebrado antes da troca de modelo para o Flash — nao foi o Flash.
  //
  // Causa: req = o que o CLIENTE ENVIOU. Depois que o express.json() termina
  // de ler o corpo da requisicao, esse stream pode ser encerrado pelo Node
  // (comportamento sensivel a versao — Railway roda Node 22), disparando
  // "close" e abortando a chamada ao modelo enquanto o cliente ainda esperava
  // a resposta. Ou seja, o servidor cancelava a si mesmo.
  //
  // Agora: res = a RESPOSTA. So aborta se a conexao de resposta cair ANTES de
  // termos terminado de responder (guarda !res.writableEnded). Assim a
  // intencao original — nao queimar token se o produtor fechar a tela no meio
  // — continua valendo, sem cancelar requisicoes saudaveis.
  // O mesmo padrao errado existia em outros 6 endpoints e foi corrigido junto.
  var abortCtrl = new AbortController();
  res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });
  try {
    var r=await fetch(URL_MODELO_PRODUCAO,{
      method:"POST",
      signal: abortCtrl.signal,
      headers: headersModeloProducao(),
      body:JSON.stringify(corpoModeloProducao({model:MODELO_PRODUCAO,max_tokens:2000,temperature:0,
        messages:[
          {role:"system",content:sistemaStatic},
          {role:"user",content:promptUsuario}
        ]}))
    });
    var d=await r.json();
    if(d.error){
      console.error("ERRO MODELO /plano-acao:", JSON.stringify(d.error));
      return res.status(502).json({ resumo_geral:"", urgente:"", em_21_dias:"", nutricao:"", resumo:"", erro:"Servico de IA indisponivel no momento. Tente novamente em instantes." });
    }
    var txt=d.choices&&d.choices[0]&&d.choices[0].message?d.choices[0].message.content:"";
    var resultado=extrairJSON(txt);
    if(!resultado){
      console.error("ERRO PARSE /plano-acao — texto recebido:", txt);
    }
    logUsoAnalise(userId, "plano-acao", MODELO_PRODUCAO_LOG, normalizarUsageOpenRouter(d.usage), regiao);
    if(resultado){
      resultado = revisarPlano(resultado, diagnosticos);
      if(resultado.urgente || resultado.resumo_geral) gravarCacheLaudo(chavePlano, copiaProfunda(resultado));
    }
    res.json(resultado||{ resumo_geral:"", urgente:"", em_21_dias:"", nutricao:"", resumo:"", erro:"Não foi possível gerar o plano. Tente novamente." });
  } catch(e) {
    console.error("ERRO EXCECAO /plano-acao:", e.message);
    res.status(500).json({ resumo_geral:"", urgente:"", em_21_dias:"", nutricao:"", resumo:"", erro:"Erro de conexao. Tente novamente." });
  }
});

// ── DIAGNÓSTICO VÍDEO ─── Sonnet | max_tokens:3000 ───────────
app.post("/diagnostico-video", async function(req, res) {
  var frames=req.body.frames, regiao=req.body.regiao||null, altitude=req.body.altitude||null, especieEscolhida=req.body.especie||null;
  var userId=req.body.userId||"anonimo";
  if(!frames||frames.length===0) return res.status(400).json({ erro:"Nenhum frame recebido." });
  if(!checkRateLimit(userId)) return res.status(429).json({ erro:"Muitas análises. Aguarde 1 minuto." });
  // ── BUG ENCONTRADO NA AUDITORIA (20/09/2026) ──────────────────
  // A linha abaixo era "if (u && videosRestantes(u) <= 0)", e a variavel u
  // NUNCA FOI DECLARADA neste endpoint — nao ha "var u" em lugar nenhum dele,
  // nem um u global no arquivo. Ler uma variavel inexistente lanca
  // ReferenceError, e este handler e async sem try/catch em volta: o Express
  // nao captura o erro, a requisicao fica sem resposta e o app do produtor
  // espera ate estourar o timeout de 45 segundos.
  //
  // Ou seja: a analise por VIDEO responderia com erro para TODO usuario
  // cadastrado. Ninguem viu porque o botao de video esta DESATIVADO no app
  // (bloco comentado na tela inicial), entao o endpoint ficou inalcancavel —
  // e o comentario que desativou o botao afirma que "o backend continua
  // intacto e funcional", o que nao era verdade. Quando o video voltar numa
  // proxima atualizacao, voltaria quebrado, e a suspeita cairia sobre a
  // mudanca nova em vez de um bug que ja estava ali.
  //
  // Agora o usuario e carregado de verdade, uma vez so, e serve para as duas
  // checagens — a de analises e a do sublimite de video.
  var bloqueio = await bloquearSeSemAnalises(userId);
  if (bloqueio) return res.status(bloqueio.status).json(bloqueio.corpo);
  var uVideo = await dbGetUser(userId);
  if (uVideo && videosRestantes(uVideo) <= 0) {
    return res.status(403).json({ erro:"Limite de videos do plano atingido neste mes. Use foto ou aguarde o proximo ciclo.", semVideos:true });
  }
  var contextoRegional=buildContextoRegional(regiao,altitude,true, especieEscolhida);
  var content=[];
  frames.forEach(function(frame,i){ content.push({type:"text",text:"Frame "+(i+1)+":"}); content.push({type:"image_url",image_url:{url:"data:image/jpeg;base64,"+frame}}); });
  var abortCtrl = new AbortController();
  res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });
  try {
    var r=await fetch(URL_MODELO_PRODUCAO,{
      method:"POST",
      signal: abortCtrl.signal,
      headers: headersModeloProducao(),
      body:JSON.stringify(corpoModeloProducao({model:MODELO_PRODUCAO,max_tokens:3000,temperature:0,
        messages:[
          buildSystemMessageComCache(true, contextoRegional, INSTRUCAO_TESTE_EXTRA),
          {role:"user",content:content}
        ]}))
    });
    var d=await r.json();
    if(d.error) console.error("ERRO MODELO /diagnostico-video:", JSON.stringify(d.error));
    var txt=d.choices&&d.choices[0]&&d.choices[0].message?d.choices[0].message.content:"";
    var resultado=extrairJSON(txt);
    if(!resultado&&!d.error) console.error("ERRO PARSE /diagnostico-video — texto recebido:", txt);
    resultado=normalizarNomesDiagnostico(resultado);resultado=corrigirCorynesporaEmArabica(resultado, regiao, especieEscolhida);resultado=injetarProdutosNoResultado(resultado);resultado=garantirAvisoFerrugem(resultado);resultado=corrigirFerrugemSemConfirmacao(resultado, especieDaRegiao(regiao, especieEscolhida));resultado=corrigirCercosporioseSemCentroClaro(resultado);resultado=garantirCloroseInternerval(resultado);resultado=avisarCarencia(resultado);resultado=focarNoPrincipal(resultado);
    resultado=anexarReferenciaVisual(resultado);
    logUsoAnalise(userId, "video", MODELO_PRODUCAO_LOG, normalizarUsageOpenRouter(d.usage), regiao);
    debitarAnalise(userId, "video");
    res.json(resultado||{diagnosticos:[{diagnostico:"saudavel",estagio:1,confianca:"baixa",visto:"",acao:"Nao foi possivel analisar. Tente novamente.",fungicidas:[]}]});
  } catch(e) { console.error("ERRO EXCECAO /diagnostico-video:", e.message); res.status(500).json({ erro:e.message }); }
});

// ── CALCULADORA DE CALAGEM E GESSAGEM (5ª Aproximação CFSEMG/1999) ──────
// Norma ainda vigente em MG (nao ha 6a Aproximacao publicada ate 2026).
// Metodo padrao: Saturacao de Bases (mais usado na pratica, considera a
// CTC do solo). Fallback: metodo Aluminio Trocavel + Ca+Mg, usado quando o
// laudo nao traz T (CTC a pH 7,0). Calculo 100% determinístico — a IA so
// extrai os numeros brutos do laudo (campo valores_calculo), nunca calcula.
var PRNT_PADRAO = 80; // PRNT medio de calcario comercial — ajustavel

// ── NORMALIZACAO DE UNIDADE DO LAUDO DE SOLO ────────────────────
// CRIADA 07/09/2026. Motivo: o SISTEMA_SOLO_STATIC manda o modelo copiar os
// numeros "EXATAMENTE como aparecem no laudo, sem converter unidade", e grava
// num campo chamado ca_cmolc/t_cmolc. Isso funciona para laudo de laboratorio
// mineiro (cmolc/dm3), mas NAO para laudo do padrao IAC/SP, que reporta os
// mesmos cations em mmolc/dm3 — valores 10x maiores. A Mogiana faz divisa com
// SP, entao esse laudo VAI aparecer.
//
// Por que era grave: a formula da 5a Aproximacao e linear nos cations
// (NC = (Ve/100)*T - SB), entao um laudo em mmolc nao da erro nem numero
// estranho — da uma dose 10x maior, com aparencia perfeitamente normal.
// 1,6 t/ha de calcario vira 16 t/ha. O produtor compra, aplica, e supercalagem
// nao tem volta: pH sobe demais, Zn/B/Mn/Fe ficam indisponiveis e o cafezal
// entra em deficiencia induzida por uma ou duas safras. Nao aparece em log
// nenhum, porque do ponto de vista do codigo esta tudo certo.
//
// Mesmo problema com argila: laudo que reporta em g/kg (350) em vez de %
// (35) fazia Y=4 na formula do aluminio e jogava a classe de P para a faixa
// mais argilosa.
//
// A deteccao usa faixas fisicas, nao heuristica de texto: em cmolc/dm3 um
// solo de cafezal nao tem T acima de ~25, nem Ca acima de ~20, nem Al acima
// de ~8. Quando algum desses estoura, o laudo esta em mmolc — divide por 10.
function normalizarUnidadesLaudo(vc) {
  var avisos = [];
  if (!vc) return { vc: vc, avisos: avisos };

  var out = {};
  for (var k in vc) { if (Object.prototype.hasOwnProperty.call(vc, k)) out[k] = vc[k]; }

  function num(v) {
    if (v === null || v === undefined || v === "") return NaN;
    return parseFloat(String(v).replace(",", "."));
  }

  var ca = num(out.ca_cmolc), mg = num(out.mg_cmolc), kk = num(out.k_cmolc);
  var al = num(out.al_cmolc), t = num(out.t_cmolc), tef = num(out.ctc_efetiva_cmolc);

  // Indicadores fisicamente impossiveis em cmolc/dm3 num solo de lavoura.
  var suspeitaMmolc =
    (!isNaN(t)   && t   > 25) ||
    (!isNaN(tef) && tef > 25) ||
    (!isNaN(ca)  && ca  > 20) ||
    (!isNaN(mg)  && mg  > 12) ||
    (!isNaN(al)  && al  > 8)  ||
    (!isNaN(kk)  && kk  > 3);

  if (suspeitaMmolc) {
    ["ca_cmolc","mg_cmolc","k_cmolc","al_cmolc","t_cmolc","ctc_efetiva_cmolc"].forEach(function(campo){
      var v = num(out[campo]);
      if (!isNaN(v)) out[campo] = v / 10;
    });
    avisos.push("Laudo lido em mmolc/dm3 (padrao IAC/SP) e convertido para cmolc/dm3 antes do calculo.");
    ca = num(out.ca_cmolc); mg = num(out.mg_cmolc); kk = num(out.k_cmolc);
    al = num(out.al_cmolc); t = num(out.t_cmolc); tef = num(out.ctc_efetiva_cmolc);
  }

  // Argila: % (0-100) vs g/kg (0-1000).
  var arg = num(out.argila_pct);
  if (!isNaN(arg)) {
    if (arg > 100 && arg <= 1000) {
      out.argila_pct = arg / 10;
      avisos.push("Teor de argila lido em g/kg e convertido para %.");
    } else if (arg > 1000 || arg < 0) {
      out.argila_pct = null;
      avisos.push("Teor de argila do laudo fora de faixa e ignorado no calculo.");
    }
  }

  // Coerencia interna: T (CTC a pH 7) nunca e menor que a soma de bases nem
  // que a CTC efetiva. Quando isso acontece, o modelo trocou colunas do laudo.
  var sb = (isNaN(ca)?0:ca) + (isNaN(mg)?0:mg) + (isNaN(kk)?0:kk);
  if (!isNaN(t) && t > 0 && sb > t * 1.05) {
    out._incoerente = "soma de bases (Ca+Mg+K) maior que a CTC a pH 7,0";
  } else if (!isNaN(t) && !isNaN(tef) && tef > 0 && tef > t * 1.05) {
    out._incoerente = "CTC efetiva maior que a CTC a pH 7,0";
  }

  return { vc: out, avisos: avisos };
}

// ── K DO LAUDO EM mg/dm3, COM UNIDADE CONFERIDA ─────────────────
// CRIADA 07/09/2026. calcularAdubacaoNPK classifica K por faixa em mg/dm3
// (<60 baixo, 60-120 medio, 120-200 bom, >200 muito bom), mas o valor vinha
// de resultado.valores.K.valor — o campo de EXIBICAO, cuja unidade o prompt
// nunca especificou. Laudo que mostra K em cmolc/dm3 (0,20 — leitura comum)
// entrava como "0,20 < 60" => classe BAIXO => 200 a 450 kg/ha de K2O num solo
// que ja tinha potassio suficiente. Alem do dinheiro jogado fora, excesso de
// K no cafeeiro induz deficiencia de Mg e Ca por antagonismo cationico —
// exatamente o quadro que o app depois diagnostica na folha, fechando um
// ciclo em que o proprio app causa o problema que ele encontra.
//
// Ordem de preferencia: (1) k_mg_dm3, campo novo com unidade explicita no
// prompt; (2) k_cmolc ja normalizado acima, convertido por 391 (massa molar
// 39,1 x 10); (3) o campo de exibicao, e so quando a faixa nao deixa duvida.
// Na duvida real, devolve NaN — o app deixa de recomendar K2O e diz por que.
// Nao recomendar e recuperavel; mandar aplicar 450 kg/ha a mais nao e.
function resolverKmgdm3(vc, valores) {
  function num(v) {
    if (v === null || v === undefined || v === "") return NaN;
    return parseFloat(String(v).replace(",", "."));
  }
  vc = vc || {};

  var direto = num(vc.k_mg_dm3);
  if (!isNaN(direto) && direto >= 1 && direto <= 1500) return { valor: direto, aviso: null };

  var kc = num(vc.k_cmolc);
  if (!isNaN(kc) && kc > 0 && kc <= 3) return { valor: kc * 391, aviso: null };

  var kv = valores && valores.K ? num(valores.K.valor) : NaN;
  if (!isNaN(kv)) {
    if (kv > 0 && kv < 3) return { valor: kv * 391, aviso: null };   // so pode ser cmolc/dm3
    if (kv >= 40 && kv <= 1500) return { valor: kv, aviso: null };   // so pode ser mg/dm3
    return { valor: NaN, aviso: "Nao recomendei dose de potassio: o laudo traz K = " + kv + " sem unidade clara (podia ser mg/dm3 ou mmolc/dm3, e a dose muda muito entre as duas). Confira a unidade do K no laudo com seu agronomo antes de comprar adubo potassico." };
  }

  return { valor: NaN, aviso: null };
}

function calcularCalagemGessagem(vc) {
  if (!vc) return null;
  if (vc._incoerente) {
    return { implausivel: true, motivo: vc._incoerente };
  }
  var ca = parseFloat(vc.ca_cmolc), mg = parseFloat(vc.mg_cmolc), k = parseFloat(vc.k_cmolc);
  var al = parseFloat(vc.al_cmolc), t = parseFloat(vc.t_cmolc), tEf = parseFloat(vc.ctc_efetiva_cmolc);
  var argila = parseFloat(vc.argila_pct);
  var metodo = null, nc = null;

  if (!isNaN(t) && t > 0) {
    // Metodo de Saturacao de Bases: NC = (Ve/100)*T - SB
    var sb = (isNaN(ca)?0:ca) + (isNaN(mg)?0:mg) + (isNaN(k)?0:k);
    var Ve = 60; // saturacao de bases pretendida para cafeeiro (5a Aproximacao)
    nc = (Ve/100)*t - sb;
    metodo = "saturacao_bases";
  } else if (!isNaN(al) && (!isNaN(ca) || !isNaN(mg))) {
    // Metodo Aluminio Trocavel + Ca+Mg: NC = Y*Al + [X-(Ca+Mg)]
    var Y = 2; // textura media, default
    if (!isNaN(argila)) {
      if (argila < 15) Y = 1; else if (argila <= 35) Y = 2;
      else if (argila <= 60) Y = 3; else Y = 4;
    }
    var X = 3; // cafeeiro (alta exigencia em Ca)
    var caMg = (isNaN(ca)?0:ca) + (isNaN(mg)?0:mg);
    var parteAl = Y * al, parteCaMg = X - caMg;
    nc = (parteAl > 0 ? parteAl : 0) + (parteCaMg > 0 ? parteCaMg : 0);
    metodo = "aluminio_ca_mg";
  }

  if (nc === null || isNaN(nc) || nc <= 0) return null;

  // TETO DE PLAUSIBILIDADE (07/09/2026). Recomendacao de calagem para cafezal
  // em MG fica praticamente sempre entre 0,2 e 6 t/ha; a 5a Aproximacao nem
  // preve aplicacao de uma vez acima disso. Se a conta passou de 8 t/ha, o
  // problema esta no numero que entrou (unidade errada, coluna trocada, OCR
  // ruim), nao no solo. Preferimos NAO dar dose a dar uma dose absurda com
  // cara de precisa: supercalagem nao se desfaz na safra seguinte.
  if (nc > 8) {
    return { implausivel: true, motivo: "necessidade de calcario calculada em " + (Math.round(nc*10)/10) + " t/ha, fora da faixa agronomica para cafezal" };
  }

  var qc = nc * (100 / PRNT_PADRAO);
  var resultado = {
    metodo: metodo,
    necessidade_calcario_t_ha: Math.round(nc * 100) / 100,
    dose_recomendada_t_ha: Math.round(qc * 100) / 100,
    prnt_considerado: PRNT_PADRAO,
    observacao: "Calculo pela 5a Aproximacao (CFSEMG/1999), norma ainda vigente em MG. Dose ajustada para PRNT ~" + PRNT_PADRAO + "%; confira o PRNT real no saco do calcario e ajuste: dose_final = dose_calculada x (100/PRNT_real)."
  };

  // Gessagem: indicada se saturacao por Al no subsolo (m%) >= 30% ou Ca baixo
  var mPct = null;
  if (!isNaN(al) && !isNaN(tEf) && tEf > 0) mPct = (al / tEf) * 100;
  var precisaGesso = (mPct !== null && mPct >= 30) || (!isNaN(ca) && ca <= 0.4);
  if (precisaGesso) {
    var ng = nc * 0.25; // 25% da NC, para correcao na camada de 20-40cm
    if (ng > 0) {
      resultado.gessagem = {
        necessario: true,
        dose_recomendada_t_ha: Math.round(ng * 100) / 100,
        motivo: mPct !== null ? ("saturacao por aluminio no subsolo estimada em " + Math.round(mPct) + "%") : "calcio baixo",
        observacao: "Gesso nao substitui o calcario — aplique os dois. O gesso age no subsolo (20-40cm) e o calcario na camada superficial."
      };
    }
  }
  return resultado;
}

// ── CALCULADORA DE ADUBAÇÃO NPK (5ª Aproximação CFSEMG/1999) ────────────
// Tabelas 14 e 15 do "Manual do Café - Manejo de Cafezais em Produção"
// (EMATER-MG/2016), que reproduzem a norma oficial. Depende da produtividade
// ESPERADA (sc/ha) informada pelo produtor — dado que nao vem do laudo.
// N: tabela por faixa de produtividade (coluna "sem analise foliar", pois o
// app ainda nao coleta analise foliar). P2O5: tabela por produtividade x
// classe de fertilidade de P (que depende do teor de argila). K2O: tabela
// por produtividade x classe de fertilidade de K (direto em mg/dm3, sem
// depender de argila).
var TABELA_N = [
  { max:20, dose:200 }, { max:30, dose:250 }, { max:40, dose:300 },
  { max:50, dose:350 }, { max:60, dose:400 }, { max:Infinity, dose:450 }
];
var TABELA_P2O5 = [ // [muito_baixo, baixo, medio, bom, muito_bom]
  { max:20,  doses:[30,20,10,0,0] }, { max:30,  doses:[40,30,20,0,0] },
  { max:40,  doses:[50,40,25,0,0] }, { max:50,  doses:[60,50,30,15,0] },
  { max:60,  doses:[70,55,35,18,0] }, { max:Infinity, doses:[80,60,40,20,0] }
];
var TABELA_K2O = [ // [baixo(<60), medio(60-120), bom(120-200), muito_bom(>200)]
  { max:20,  doses:[200,150,100,0] }, { max:30,  doses:[250,190,125,0] },
  { max:40,  doses:[300,225,150,0] }, { max:50,  doses:[350,260,175,50] },
  { max:60,  doses:[400,300,200,75] }, { max:Infinity, doses:[450,340,225,100] }
];
// Faixas de argila (%) -> limites de P (mg/dm3) para cada classe [muito_baixo,baixo,medio,bom]
// acima do limite "bom" já é muito_bom (índice 4)
var FAIXAS_P_POR_ARGILA = [
  { max:15,  limites:[7.5, 15.0, 22.5, 33.8] },
  { max:35,  limites:[5.0, 9.0, 15.0, 22.5] },
  { max:60,  limites:[3.0, 6.0, 9.0, 13.5] },
  { max:101, limites:[1.9, 4.0, 6.0, 9.0] }
];

function classificarPorFaixa(valor, faixas) {
  for (var i=0;i<faixas.length;i++) if (valor <= faixas[i]) return i;
  return faixas.length; // acima da última faixa = muito_bom
}
function buscarDoseTabela(tabela, produtividadeSc, indiceClasse) {
  for (var i=0;i<tabela.length;i++) {
    if (produtividadeSc <= tabela[i].max) {
      var linha = tabela[i];
      return linha.doses ? linha.doses[indiceClasse] : linha.dose;
    }
  }
  return null;
}

function calcularAdubacaoNPK(produtividadeSc, pMgDm3, kMgDm3, argilaPct) {
  if (produtividadeSc === null || produtividadeSc === undefined || isNaN(produtividadeSc) || produtividadeSc <= 0) return null;

  var doseN = buscarDoseTabela(TABELA_N, produtividadeSc, null);

  var doseK2O = null;
  if (!isNaN(kMgDm3)) {
    var classeK = kMgDm3 < 60 ? 0 : (kMgDm3 <= 120 ? 1 : (kMgDm3 <= 200 ? 2 : 3));
    doseK2O = buscarDoseTabela(TABELA_K2O, produtividadeSc, classeK);
  }

  var doseP2O5 = null;
  if (!isNaN(pMgDm3)) {
    var argila = isNaN(argilaPct) ? 30 : argilaPct; // default textura media se nao informado
    var faixaArgila = FAIXAS_P_POR_ARGILA[0];
    for (var j=0;j<FAIXAS_P_POR_ARGILA.length;j++) { if (argila <= FAIXAS_P_POR_ARGILA[j].max) { faixaArgila = FAIXAS_P_POR_ARGILA[j]; break; } }
    var classeP = classificarPorFaixa(pMgDm3, faixaArgila.limites);
    doseP2O5 = buscarDoseTabela(TABELA_P2O5, produtividadeSc, classeP);
  }

  if (doseN === null && doseP2O5 === null && doseK2O === null) return null;

  return {
    produtividade_esperada_sc_ha: produtividadeSc,
    nitrogenio_kg_ha_ano: doseN,
    fosforo_p2o5_kg_ha_ano: doseP2O5,
    potassio_k2o_kg_ha_ano: doseK2O,
    observacao: "Doses anuais totais (5a Aproximacao, CFSEMG/1999). Parcele em 3-4 aplicacoes de N e K2O ao longo do periodo chuvoso, sob a saia do cafeeiro. O fosforo (P2O5) pode ser aplicado de uma so vez, de forma localizada. Sem analise foliar, o N considera a tabela padrao — se tiver analise foliar recente, um agronomo pode ajustar a dose para cima ou para baixo."
  };
}


// ── PROMPT COMPARTILHADO DA ANALISE DE SOLO ─────────────────────
// Extraido em 12/08/2026. Antes esta string vivia duplicada dentro de
// /analise-solo e /teste-solo-sonnet, e agora o /teste-solo-flash seria uma
// terceira copia. O risco de duplicar e silencioso: bastava ajustar o prompt
// de producao e esquecer os de teste pra comparacao de modelos virar mentira
// (modelos diferentes recebendo instrucoes diferentes). Com a constante
// unica, qualquer ajuste vale para os tres endpoints ao mesmo tempo.
var SISTEMA_SOLO_STATIC = "Voce e o Doutor Cafe, agronomista especialista em cafeicultura brasileira com base nas normas do Incaper, Embrapa e na 5a Aproximacao (CFSEMG/1999, norma oficial de MG ainda vigente).\n\nAnalise este laudo de analise de solo e faca recomendacoes especificas para o cultivo de cafe arabica.\n\nSe o laudo tiver MAIS DE UMA amostra/talhao, NAO detalhe cada amostra separadamente: consolide tudo em UMA UNICA recomendacao objetiva (use a media ou a amostra mais critica como referencia) e preencha os \"valores\" com a amostra mais representativa ou a media simples entre elas. O campo \"acao\" deve ter no maximo 4 frases curtas, direto ao ponto.\n\nREGRA OBRIGATORIA DE FORMATO NUMERICO: todo campo em \"valores\" e em \"valores_calculo\" DEVE conter UM UNICO NUMERO (ou string curta tipo \"6,1\"), NUNCA uma lista de valores separados por barra (ex: \"4,1 / 4,4 / 5,5\" esta ERRADO) e NUNCA um intervalo (ex: \"4,1-5,5\" esta ERRADO). Se houver multiplas amostras, voce mesmo faz a consolidacao ANTES de preencher o JSON — escolhe a media ou a amostra mais critica e coloca APENAS esse numero final. Isso e obrigatorio porque esses valores alimentam uma calculadora automatica que espera numeros unicos, nao listas.\n\nREGRA OBRIGATORIA PARA VALOR NAO ANALISADO: se um nutriente (como B ou Zn) NAO aparece no laudo, preencha \"valor\":\"nao analisado\" e \"status\":\"baixo\" SEMPRE — nunca use status \"alto\" ou \"ok\" quando o valor e nulo/nao analisado, porque isso afirmaria uma informacao que voce nao tem. Ausencia de dado no laudo nunca pode virar alegacao de excesso (\"alto\"); a postura correta e conservadora, sinalizando que precisa ser testado.\n\nCAMPO valores_calculo — MUITO IMPORTANTE: preencha com os valores BRUTOS em cmolc/dm3 (ou meq/100cm3, equivalente) EXATAMENTE como aparecem no laudo, para Ca, Mg, K, Al trocavel, CTC efetiva (t) e CTC a pH 7,0 (T), alem do teor de argila em % se informado. Copie os numeros exatos, sem converter unidade, sem arredondar, sem estimar (mas sempre consolidados em UM UNICO numero por campo, conforme regra acima). Se o laudo NAO trouxer algum desses valores explicitamente, deixe o campo correspondente como null — NUNCA invente ou estime um numero que nao esta no laudo.\n\nCAMPO k_mg_dm3 — UNIDADE OBRIGATORIA: alem de k_cmolc, preencha k_mg_dm3 com o potassio em mg/dm3 (tambem escrito como ppm ou mg/kg) SOMENTE se o laudo trouxer o K nessa unidade. Se o laudo so mostrar K em cmolc/dm3 ou mmolc/dm3, deixe k_mg_dm3 como null — NAO converta voce mesmo. Essas duas unidades diferem por um fator de 391 e alimentam a tabela oficial de adubacao potassica: trocar uma pela outra muda a recomendacao em centenas de kg/ha de K2O.\n\nRESPONDA SOMENTE JSON sem texto extra:\n{\"acao\":\"recomendacao completa em linguagem simples, maximo 4 frases\",\"valores\":{\"pH\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"MO\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"P\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"K\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"Ca\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"Mg\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"V%\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"B\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"},\"Zn\":{\"valor\":\"valor\",\"status\":\"ok|baixo|alto\"}},\"valores_calculo\":{\"ca_cmolc\":null,\"mg_cmolc\":null,\"k_cmolc\":null,\"k_mg_dm3\":null,\"al_cmolc\":null,\"t_cmolc\":null,\"ctc_efetiva_cmolc\":null,\"argila_pct\":null}}";

// ── TESTE COMPARATIVO: Analise de Solo na Sonnet ─────────────────
// Criado em 28/07/2026 apos descobrirmos que /analise-solo ja estava
// rodando em Qwen (efeito colateral da troca global de MODELO_PRODUCAO,
// nao uma decisao deliberada testada). Como solo envolve LEITURA DE
// NUMEROS de um laudo (nao reconhecimento de padrao visual solto), um
// erro aqui tem consequencia pratica diferente — dose errada de calcario/
// adubo — por isso testamos contra a Sonnet como gabarito antes de
// confiar no Qwen pra esse endpoint especifico. Mesmo prompt exato do
// /analise-solo de producao, so muda o modelo/endpoint de destino.
app.post("/teste-solo-sonnet", async function(req, res) {
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  if(!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });
  var contexto=regiao?" O produtor esta na regiao "+regiao+".":"";
  var sistemaStatic=SISTEMA_SOLO_STATIC;
  var inicio = Date.now();
  try {
    var r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {"Content-Type":"application/json","x-api-key":KEY,"anthropic-version":"2023-06-01"},
      body: JSON.stringify({
        model: "claude-sonnet-4-6", max_tokens: 2000, temperature: 0,
        system: [{ type:"text", text: sistemaStatic + "\n\n" + (contexto||"Sem contexto regional adicional.") }],
        messages: [{ role:"user", content:[
          { type:"image", source:{ type:"base64", media_type: tipo, data: imagem } }
        ]}]
      })
    });
    var d = await r.json();
    var duracaoMs = Date.now() - inicio;
    if (d.error) return res.status(500).json({ erro:"Erro na Anthropic", detalhes: d.error });
    var txt = d.content && d.content[0] ? d.content[0].text : "";
    var resultado = extrairJSON(txt);
    if(resultado && resultado.valores_calculo){
      try {
        var calagem = calcularCalagemGessagem(resultado.valores_calculo);
        if(calagem) resultado.calagem_gessagem = calagem;
      } catch(eCalc) {}
    }
    var usage = d.usage||{};
    var custoUsd = usage.input_tokens ? ((usage.input_tokens/1000000)*3.00 + (usage.output_tokens/1000000)*15.00) : null;
    res.json({
      modelo: "claude-sonnet-4-6",
      duracao_ms: duracaoMs,
      resultado_bruto: txt,
      resultado_parseado: resultado,
      usage: usage,
      custo_usd_estimado: custoUsd,
      custo_brl_estimado: custoUsd ? custoUsd*5.20 : null
    });
  } catch(e) { res.status(500).json({ erro:e.message }); }
});

// ── TESTE COMPARATIVO: Analise de Solo no Qwen3.7-Flash ──────────
// Criado em 12/08/2026. Motivo: o suporte da Alibaba confirmou por e-mail que
// o qwen3.7-flash custa US$0,030/US$0,130 por milhao (input/output, Singapore,
// faixa <=32K) contra US$0,40/US$1,60 do qwen3.7-plus que esta em producao —
// cerca de 13x mais barato no input e 12x na saida. Antes de trocar, precisa
// ficar provado que a LEITURA DOS NUMEROS do laudo continua exata: em solo um
// erro nao vira "diagnostico errado na tela", vira dose errada de calcario ou
// gesso aplicada no talhao, porque valores_calculo alimenta direto a
// calcularCalagemGessagem. Por isso o criterio de aprovacao e valores_calculo
// batendo 100% com o Plus, nao a semelhanca do texto da recomendacao.
// Mesmo prompt exato do /analise-solo de producao, so muda o modelo.
// ATENCAO: se um dia voce editar o prompt do /analise-solo, edite este aqui
// junto — senao a comparacao para de ser valida sem ninguem perceber.
app.post("/teste-solo-flash", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY nao configurada no Railway." });
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  if(!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });
  var contexto=regiao?" O produtor esta na regiao "+regiao+".":"";
  var sistemaStatic=SISTEMA_SOLO_STATIC;
  var inicio = Date.now();
  try {
    var r = await fetch(URL_MODELO_PRODUCAO, {
      method: "POST",
      headers: headersModeloProducao(),
      body: JSON.stringify(corpoModeloProducao({
        model: "qwen3.7-flash", max_tokens: 2000, temperature: 0,
        messages: [
          { role:"system", content: sistemaStatic + "\n\n" + (contexto||"Sem contexto regional adicional.") },
          { role:"user", content:[{ type:"image_url", image_url:{ url:"data:"+tipo+";base64,"+imagem } }] }
        ]
      }))
    });
    var d = await r.json();
    var duracaoMs = Date.now() - inicio;
    if (d.error) { console.error("ERRO MODELO /teste-solo-flash:", JSON.stringify(d.error)); return res.status(500).json({ erro:"Erro na Alibaba Cloud", detalhes: d.error }); }
    var txt = d.choices && d.choices[0] && d.choices[0].message ? d.choices[0].message.content : "";
    var resultado = extrairJSON(txt);
    if (!resultado) console.error("ERRO PARSE /teste-solo-flash — texto recebido:", txt);
    if (resultado && resultado.valores_calculo) {
      try {
        var calagem = calcularCalagemGessagem(resultado.valores_calculo);
        if (calagem) resultado.calagem_gessagem = calagem;
      } catch(eCalc) { console.error("ERRO calcularCalagemGessagem:", eCalc.message); }
    }
    // normaliza pro mesmo formato de usage que o card da Sonnet ja espera no HTML
    var usageNorm = normalizarUsageOpenRouter(d.usage);
    var custoUsd = calcularCustoUSD("qwen3.7-flash", usageNorm);
    res.json({
      modelo: "qwen3.7-flash",
      duracao_ms: duracaoMs,
      resultado_bruto: txt,
      resultado_parseado: resultado,
      usage: usageNorm,
      usage_bruto: d.usage || {},
      custo_usd_estimado: custoUsd,
      custo_brl_estimado: custoUsd ? custoUsd*5.20 : null
    });
  } catch(e) { console.error("ERRO EXCECAO /teste-solo-flash:", e.message); res.status(500).json({ erro:e.message }); }
});

app.post("/analise-solo", async function(req, res) {
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  var userId=req.body.userId||"anonimo";
  var produtividadeSc = req.body.produtividadeSc!==undefined && req.body.produtividadeSc!==null && req.body.produtividadeSc!=="" ? parseFloat(req.body.produtividadeSc) : null;
  if(!checkRateLimit(userId)) return res.status(429).json({ erro:"Muitas análises. Aguarde 1 minuto." });
  var bloqueio = await bloquearSeSemAnalises(userId);
  if (bloqueio) return res.status(bloqueio.status).json(bloqueio.corpo);
  var contexto=regiao?" O produtor esta na regiao "+regiao+".":"";
  var sistemaStatic=SISTEMA_SOLO_STATIC;
  try {
    var abortCtrl = new AbortController();
    res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });
    var r=await fetch(URL_MODELO_PRODUCAO,{
      method:"POST",
      signal: abortCtrl.signal,
      headers: headersModeloProducao(),
      body:JSON.stringify(corpoModeloProducao({model:MODELO_PRODUCAO,max_tokens:2000,temperature:0,
        messages:[
          {role:"system",content: sistemaStatic + "\n\n" + (contexto||"Sem contexto regional adicional.")},
          {role:"user",content:[{type:"image_url",image_url:{url:"data:"+tipo+";base64,"+imagem}}]}
        ]}))
    });
    var d=await r.json();
    if(d.error) console.error("ERRO MODELO /analise-solo:", JSON.stringify(d.error));
    var txt=d.choices&&d.choices[0]&&d.choices[0].message?d.choices[0].message.content:"";
    var resultado=extrairJSON(txt);
    if(!resultado&&!d.error) console.error("ERRO PARSE /analise-solo — texto recebido:", txt);
    // NORMALIZACAO DE UNIDADE ANTES DE QUALQUER CONTA (07/09/2026) — ver
    // comentario em normalizarUnidadesLaudo(). As duas calculadoras passam a
    // receber sempre cmolc/dm3 e argila em %, venha o laudo de onde vier.
    var avisosLaudo = [];
    if(resultado && resultado.valores_calculo){
      try {
        var norm = normalizarUnidadesLaudo(resultado.valores_calculo);
        resultado.valores_calculo = norm.vc;
        avisosLaudo = norm.avisos || [];
      } catch(eNorm) { console.error("ERRO normalizarUnidadesLaudo:", eNorm.message); }
    }
    if(resultado && resultado.valores_calculo){
      try {
        var calagem = calcularCalagemGessagem(resultado.valores_calculo);
        if(calagem && calagem.implausivel){
          // Nao anexa calagem_gessagem: o card simplesmente nao aparece, e o
          // produtor recebe o motivo em linguagem dele no campo de acao.
          console.error("CALAGEM IMPLAUSIVEL /analise-solo:", calagem.motivo, JSON.stringify(resultado.valores_calculo));
          resultado.acao = "Nao calculei a dose de calcario desta vez: os numeros que li no laudo nao fecham (" + calagem.motivo + "), e uma dose errada de calcario custa caro e nao tem volta na mesma safra. Tire outra foto do laudo com a tabela bem nitida e reta, ou confira a dose com seu agronomo. " + (resultado.acao || "");
        } else if(calagem){
          if(avisosLaudo.length) calagem.observacao = avisosLaudo.join(" ") + " " + calagem.observacao;
          resultado.calagem_gessagem = calagem;
        }
      } catch(eCalc) { console.error("ERRO calcularCalagemGessagem:", eCalc.message); }
    }
    if(resultado && produtividadeSc){
      try {
        var vcN = resultado.valores_calculo || {};
        var pBruto = resultado.valores && resultado.valores.P && resultado.valores.P.valor ? parseFloat(String(resultado.valores.P.valor).replace(",",".")) : NaN;
        // P quase sempre vem em mg/dm3; acima de 500 nao e solo de lavoura.
        var pNum = (!isNaN(pBruto) && pBruto >= 0 && pBruto <= 500) ? pBruto : NaN;
        var kInfo = resolverKmgdm3(vcN, resultado.valores);
        var argilaNum = parseFloat(vcN.argila_pct);
        var npk = calcularAdubacaoNPK(produtividadeSc, pNum, kInfo.valor, argilaNum);
        if(npk){
          var extras = [];
          if(kInfo.aviso) extras.push(kInfo.aviso);
          if(avisosLaudo.length) extras.push(avisosLaudo.join(" "));
          if(extras.length) npk.observacao = extras.join(" ") + " " + npk.observacao;
          resultado.adubacao_npk = npk;
        }
      } catch(eNpk) { console.error("ERRO calcularAdubacaoNPK:", eNpk.message); }
    }
    logUsoAnalise(userId, "solo", MODELO_PRODUCAO_LOG, normalizarUsageOpenRouter(d.usage), regiao);
    debitarAnalise(userId, "solo");
    res.json(resultado||{acao:"Nao foi possivel ler o laudo. Verifique a foto e tente novamente.",valores:{}});
  } catch(e) { console.error("ERRO EXCECAO /analise-solo:", e.message); res.status(500).json({ erro:e.message }); }
});

// ── IDENTIFICA DANINHA ─── SONNET (definitivo — Haiku testado e reprovado: 3/3 erros, alucinação visual) | max_tokens:1600 ────────────
// ATUALIZADO: 18 plantas no catalogo, todas com descritores visuais completos
// (habito de crescimento, caule, folha, flor/fruto, traco distintivo) para
// reduzir confusao entre especies parecidas — ex: caruru sendo confundido
// com corda-de-viola por falta de descricao visual. Cardo-santo/serralha-brava
// (18) adicionada apos aparecer em teste real e nao bater com nenhuma das 17.
// ── PROMPT COMPARTILHADO DA IDENTIFICACAO DE PLANTA DANINHA ──────
// Extraido em 12/08/2026, mesmo motivo do SISTEMA_SOLO_STATIC: sem esta
// constante, um endpoint de teste para comparar Plus vs Flash em daninha
// exigiria colar de novo essa string gigante, arriscando ela divergir
// silenciosamente do prompt de producao na primeira vez que alguem
// editar so uma das copias.
var DANINHA_SISTEMA_STATIC="Voce e o Doutor Cafe, agronomista especialista em cafeicultura brasileira. Fontes: Aegro e Rehagro.\n\n"+
"REGRA MAIS IMPORTANTE — HONESTIDADE ACIMA DE TUDO: identifique uma especie APENAS se os tracos visiveis na foto baterem CLARAMENTE com a descricao. E MUITO melhor dizer 'nao identificado com certeza' do que cravar a especie errada — um erro destroi a confianca do produtor. Se a foto estiver distante, desfocada, ou os tracos nao forem nitidos, use confianca 'baixa' e peca uma foto melhor. NUNCA force o encaixe numa das especies abaixo: a planta pode ser outra especie fora da lista.\n\n"+
"PRIMEIRO PASSO OBRIGATORIO — CLASSIFIQUE O GRUPO PELA ORIGEM DAS FOLHAS E CAULE (nao pela largura da folha):\n"+
"A) FOLHA LARGA (eudicotiledonea): folhas saem ALTERNADAS ou OPOSTAS ao longo de um CAULE que cresce para cima; caule REDONDO (cilindrico), com ramos/pecíolo; nervura central com nervuras secundarias em rede. ATENCAO: algumas folhas-largas tem folha ESTREITA/lanceolada (ex: BUVA) — folha estreita NAO faz dela capim nem tiririca.\n"+
"B) CAPIM (graminea/Poaceae): folhas tipo FITA saindo da BASE/touceira, nervuras PARALELAS, sem pecíolo, caule redondo/oco com nós. Ex: capim-amargoso, pe-de-galinha, capim-gordura, braquiaria.\n"+
"C) JUNCA (Cyperaceae — tiririca): folhas saem TODAS DA BASE em TRES FILEIRAS, caule MACICO e TRIANGULAR (3 lados) ao corte, planta baixa (15-40cm). So a tiririca esta aqui.\n"+
"TESTE DECISIVO (use SEMPRE): (1) As folhas saem ao longo de um caule que sobe, alternadas/opostas? => FOLHA LARGA (grupo A), mesmo que as folhas sejam estreitas. (2) As folhas saem todas da base? entao veja o caule: triangular = TIRIRICA (C); redondo com nos = CAPIM (B). (3) A MARGEM da folha tem dentes/recortes visiveis (irregular, nao lisa)? Capim e tiririca SEMPRE tem margem LISA/inteira — margem denteada ou recortada so existe em folha larga. Dentro de folha larga com dentes: se a folha continua UMA PECA SO (dentes so na beirada, sem dividir a folha) = pode ser BUVA; se os recortes vao fundo e DIVIDEM a folha em segmentos separados (quase ate a nervura central) = LOSNA-BRANCA.\n"+
"ATENCAO AO ANGULO DA FOTO (erro comum): uma foto tirada de CIMA PARA BAIXO, direto no topo/broto de uma planta erguida, mostra as folhas se espalhando em RODA ao redor do centro — isso PARECE uma roseta saindo da base (como tiririca), mas NAO E, e sim uma planta de caule unico vista de cima. Antes de concluir 'folhas da base', verifique se da pra ver claramente um UNICO CAULE ERGUIDO abaixo do conjunto de folhas (mesmo que so a base do caule apareca no canto). Se houver duvida sobre o angulo (nao da pra confirmar se as folhas saem de um caule ereto ou realmente da base do solo), use confianca 'baixa' ou 'media' e peca uma FOTO DE LADO mostrando a planta inteira (da base ate o topo) no campo 'acao', em vez de cravar tiririca so pela forma circular do topo.\n"+
"REGRA DE OURO 1: BUVA vs TIRIRICA — a BUVA e alta (ate 2m), folhas ESTREITAS ALTERNADAS subindo por um caule UNICO e redondo, com flores/pappus algodonoso no topo. A TIRIRICA e baixa, folhas saem DA BASE em 3 fileiras, caule TRIANGULAR. Se a planta e alta e tem folhas subindo pelo caule, e BUVA, NUNCA tiririca.\n"+
"REGRA DE OURO 1B: BUVA vs LOSNA-BRANCA E UM CASO DIFICIL — a diferenca de profundidade de recorte na folha pode ser sutil e nao e 100% confiavel sozinha (buva pode ter folha bem serrilhada tambem). O traco REALMENTE decisivo entre essas duas e a INFLORESCENCIA: buva=capitulos pequenos esbranquicados/creme que viram pluma/pappus algodonoso; losna=capitulos brancos pequenos SEMIGLOBOSOS distintos. Se a foto NAO mostra claramente a flor/inflorescencia DA PROPRIA planta em foco, NAO escolha uma das duas como se tivesse certeza — mas TAMBEM NAO retorne generico 'Nao identificado' (essas sao 2 pragas MUITO comuns em lavoura de cafe, e o produtor precisa de uma resposta util). Em vez disso: gere DOIS itens separados no array \"plantas\" (nao combine num nome so) — primeiro item \"nome\":\"Buva\", confianca 'media', 'grupo':'folha_larga'; segundo item \"nome\":\"Losna-branca\", confianca 'baixa' (buva e mais comum em cafezal, por isso vem primeiro). Marque \"hipoteses_mesma_planta\":true no nivel raiz do JSON. Em cada item, no campo 'acao', explique a diferenca visual das flores das duas e recomende fotografar a flor para confirmar; nao misture as duas hipoteses no mesmo item — o servidor ja associa o herbicida certo a cada especie que voce nomear. So use \"Nao identificado com certeza\" quando a planta genuinamente NAO se parecer com NENHUMA especie da lista (nao apenas quando houver duvida entre duas conhecidas).\n"+
"REGRA DE OURO 2: cor da flor e decisiva. Flor AZUL/lilas com 3 petalas + caule suculento = TRAPOERABA. Flor BRANCA em estrela com folhas opostas asperas = POAIA-BRANCA (NAO e trapoeraba).\n\n"+
"REGRA MAIS IMPORTANTE 2: Identifique as especies de plantas daninhas visiveis na imagem que voce reconhece com seguranca.\n\n"+
"PLANTAS DANINHAS DO CAFE:\n"+
"1. PICAO-PRETO (Bidens pilosa): ERETA ramificada 30cm-1,2m, CAULE de secao QUADRANGULAR (4 quinas, nao redondo), folhas OPOSTAS compostas/pinatipartidas serrilhadas em 3 segmentos, flores pequenas AMARELAS com petalas brancas ao redor, frutos com sementes ESPINHOSAS pretas alongadas que grudam em roupa/pelo. Solo fertil e adubado. Oxifluorfem 240EC 5-6L/ha PRE-emergencia ou POS-emergencia.\n"+
"2. CAPIM-AMARGOSO (Digitaria insularis): GRAMINEA perene em TOUCEIRAS 50cm-1,5m, folhas LONGAS estreitas com pelos BRANCOS nas bordas e nervura central esbranquicada, inflorescencia em PANICULA prateada/roxa no topo. Solo degradado ou compactado, comum em areas com resistencia a glifosato. Graminicida ACCase (Fluazifope-P-butilico 250EC ou Haloxifope-P-metilico 540EC) 0,2-0,4L/ha.\n"+
"3. CAPIM-PE-DE-GALINHA (Eleusine indica): GRAMINEA anual touceiras RASAS e achatadas em formato de LEQUE, folhas planas dobradas na base, espiga terminal com 2-7 racemos digitados lembrando \"pe de galinha\". Solo COMPACTADO por trafego de maquinas. ACCase + glifosato.\n"+
"4. BUVA/VOADEIRA (Conyza bonariensis / C. sumatrensis / C. canadensis): FASE JOVEM (roseta, ANTES de esticar) — folhas em ROSETA BASAL, SEM caule ereto visivel ainda (ou caule bem curto/nao desenvolvido), formato obovado/espatulado (mais larga perto da ponta), margem com dentes IRREGULARES que podem ser profundos a ponto de parecer lobada, mas o LIMBO permanece como peca continua e conectada (nao se separa em segmentos como losna-branca ou cardo-santo). FASE ADULTA (apos esticar) — ERETA 0,5-2m, caule UNICO ROLICO (redondo, NAO triangular), estriado e piloso, pouco ramificado (ramos so proximos ao apice). Folhas NUMEROSAS, estreito-lanceoladas (compridas e finas), alternadas, cobrindo densamente o caule de baixo para cima. MARGEM da folha pode variar de LISA ate BEM DENTEADA/SERRILHADA dependendo da especie — ISSO E NORMAL EM BUVA. O que importa NAO e se tem dentes, e sim ATE ONDE o recorte vai: nos dentes da buva, o LIMBO CONTINUA INTEIRO E CONECTADO no meio da folha (os dentes ficam so na beirada, tipo uma serra, sem separar a folha em pedacos). Panicula terminal com capitulos pequenos esbranquicados/creme que viram PAPPUS algodonoso. CONTRASTE COM LOSNA-BRANCA: em buva, mesmo com dentes fortes, a folha e UMA PECA SO (recorte so na margem); em losna-branca, os recortes vao fundo, quase ate a nervura central, dividindo a folha em segmentos como se fossem varias folhinhas (aspecto de samambaia/salsa). CONTRASTE COM CARDO-SANTO/SERRALHA-BRAVA (item 18) EM FASE DE ROSETA JOVEM (traco mais dificil do catalogo, atencao redobrada): quando so a roseta basal estiver visivel, sem caule ereto desenvolvido, sem espinhos endurecidos nitidos na margem e sem latex leitoso visivel ao partir a folha, PREFIRA BUVA como hipotese principal em vez de cardo-santo — buva e disparadamente mais comum e mais problematica em cafezal brasileiro (resistencia a glifosato generalizada e confirmada), enquanto cardo-santo/serralha e mais tipica de solo exposto/beira de construcao/estrada. So va para cardo-santo/serralha se houver espinhos rigidos bem marcados (Carduus/Cirsium) ou se souber que ha latex ao cortar a folha (Sonchus). Se restar duvida real entre os dois nessa fase de roseta, NAO combine as duas num nome so — gere DOIS itens separados no array \"plantas\": o primeiro (buva) com confianca 'media' e urgencia refletindo a prioridade real, o segundo (cardo-santo/serralha) com confianca 'baixa'; marque \"hipoteses_mesma_planta\":true no nivel raiz do JSON (fora do array) para o app saber que sao duas hipoteses da MESMA planta fotografada, nao duas plantas diferentes encontradas. Em cada um dos dois itens, peca no campo 'acao' a foto do caule alongado ou da flor, ou o teste do latex, para confirmar. Solo de plantio direto, resistencia a glifosato comum. Oxifluorfem 240EC 3L/ha, Saflufenacil 700WG 70-100g/ha (glifosato sozinho falha).\n"+
"5. LOSNA-BRANCA / MENTRASTO / SANTA-MARIA (Parthenium hysterophorus): FOLHA LARGA. ERETA 50-90cm, herbacea, pilosa, caule sulcado, pouco ramificado embaixo e MUITO ramificado em cima. Folhas ALTERNADAS com limbo recortado tao PROFUNDAMENTE que os segmentos quase se separam, chegando perto da nervura central (aspecto de folha de samambaia, salsa ou cenoura — a folha parece DIVIDIDA em varias partes, nao apenas com bordas denteadas). Capitulos pequenos SEMIGLOBOSOS com flores brancas nas pontas dos ramos (poucas flores liguladas, ao redor de 5). CONTRASTE COM BUVA: losna tem folha DIVIDIDA/segmentada quase ate o centro; buva tem folha INTEIRA como peca unica, mesmo quando a borda tem dentes fortes. Se a folha e uma peca continua so com dentes na beirada, e BUVA; se parece varias folhinhas juntas (segmentada), e LOSNA. Toxica para humanos e animais (cuidado ao manusear), infestante agressiva em cafezais. Ametrina, Glifosato, 2,4-D em pos-emergencia precoce.\n"+
"6. CARURU (Amaranthus spp.): ERETA (NAO trepadeira) 20cm-2m, caule ROXO ou AVERMELHADO grosso e estriado, folhas OVALADAS pecioladas alternadas com nervuras bem marcadas, inflorescencia TERMINAL em ESPIGA densa avermelhada ou esverdeada. Solo fertil rico em nitrogenio. Saflufenacil 700WG 70-100g/ha POS-emergencia, ou Carfentrazona-etilica 400EC 1-1,5L/ha.\n"+
"7. TIRIRICA (Cyperus rotundus): JUNCA (Cyperaceae). BAIXA 15-40cm (planta INTEIRA baixa, nao so o topo), folhas estreitas BRILHANTES saindo TODAS DA BASE em TRES FILEIRAS, caule MACICO e TRIANGULAR (3 lados) ao corte, inflorescencia em umbela com espiguetas marrom-avermelhadas, raizes com TUBERCULOS/rizomas. CONTRASTE: se a planta e ALTA com folhas ALTERNADAS subindo por um caule, NAO e tiririca (provavelmente buva) — CUIDADO: uma foto de cima no topo de planta alta pode PARECER roseta basal sem ser. So classifique como tiririca se as folhas saem da BASE em 3 fileiras E/OU o caule e triangular, E a planta como um todo e baixa. Solo com DRENAGEM RUIM ou encharcado. Glifosato + Diuron, dificil por causa dos tuberculos.\n"+
"8. CORDA-DE-VIOLA (Ipomoea spp.): TREPADEIRA vigorosa, folhas CORDADAS em forma de coracao grandes 5-15cm, flores roxas ou brancas em forma de trombeta, caule volvel enrolando em TUDO ao redor. Cobre completamente o cafeeiro sufocando-o. Solo FERTIL disturbado. Carfentrazona-etilica 400EC 1-1,5L/ha POS-emergencia precoce. Metsulfurom-metilico 600WG 4-6g/ha. Controle URGENTE antes de florescer para evitar banco de sementes.\n"+
"9. CAPIM-GORDURA (Melinis minutiflora): GRAMINEA perene PELUDA e VISCOSA ao toque, cor AMARELO-ESVERDEADA, folhas macias com pelos longos, cheiro caracteristico de MEL ao amassar, inflorescencia rosada aberta. Solo pobre e acido, pastagem degradada. Graminicida ACCase (Cletodim 240EC) 0,45L/ha.\n"+
"10. CAPIM-BRAQUIARIA (Urochloa spp.): GRAMINEA perene estolonifera/touceira robusta 40cm-1m, folhas LARGAS pilosas na base, bainha com pelos, inflorescencia em RACEMOS alongados unilaterais tipo \"dedos\". Geralmente presente nas ENTRELINHAS (pastagem/cobertura), torna-se problema quando invade a LINHA do cafeeiro. ACCase seletivo na linha.\n"+
"11. TRAPOERABA (Commelina benghalensis): RASTEIRA SUCULENTA enraizando nos nos, folhas OVALADAS com BAINHA membranosa envolvendo o caule (tipico de Commelinaceae), flores AZUIS/lilas com 3 petalas (2 grandes + 1 pequena). CONTRASTE COM POAIA-BRANCA: trapoeraba tem flor AZUL e caule suculento com bainha; poaia tem flor BRANCA e folhas asperas sem bainha. Solo UMIDO e sombreado. 2,4-D, dificil por reenraizamento.\n"+
"12. GUANXUMA (Sida spp.): ARBUSTIVA ereta 50cm-1,5m, caule fibroso lenhoso na base, folhas OVALADAS serrilhadas com peciolo longo, flores AMARELAS pequenas com 5 petalas, frutos em capsula segmentada tipo \"queijinho\". Solo DEGRADADO ou de baixa fertilidade. 2,4-D.\n"+
"13. MARIA-PRETINHA (Solanum americanum): ERETA ramificada 30cm-1m, folhas OVALADAS com bordas onduladas, flores BRANCAS pequenas em forma de estrela com anteras amarelas (tipica de Solanaceae), frutos em BAGAS REDONDAS pretas brilhantes quando maduras, TOXICA para consumo. Solo fertil, comum em areas de cultivo. Glifosato, 2,4-D.\n"+
"14. POAIA-BRANCA / ERVA-QUENTE (Richardia brasiliensis / Spermacoce): RASTEIRA a semi-ereta, folhas OPOSTAS lanceoladas ASPERAS (pilosas) sem bainha, flores BRANCAS pequenas em ESTRELA (4-6 petalas) agrupadas nas pontas dos ramos. CONTRASTE COM TRAPOERABA: aqui a flor e BRANCA e nao ha bainha nem suculencia; trapoeraba tem flor AZUL e bainha. Indica solo compactado/acido. 2,4-D, Glifosato pos-emergencia precoce.\n"+
"15. BELDROEGA (Portulaca oleracea): RASTEIRA SUCULENTA, caule avermelhado grosso e carnudo, folhas pequenas em forma de COLHER (espatuladas) carnudas brilhantes, flores AMARELAS pequenas. Solo fertil e adubado. Glifosato, dificil por rebrota de fragmentos.\n"+
"16. LEITEIRO / AMENDOIM-BRAVO (Euphorbia heterophylla): ERETA 20cm-2m, herbacea, TRACO DECISIVO: solta LATEX BRANCO LEITOSO abundante ao quebrar caule ou folha (teste mais confiavel). HETEROFILIA marcante: folhas de FORMATOS VARIADOS (lanceoladas, ovaladas, obovadas ou elipticas) na MESMA planta, as vezes ate no mesmo ramo — essa variacao de formato e caracteristica da especie. Inflorescencia pouco vistosa (pequenos capitulos verdes). Solo fertil. Glifosato, 2,4-D; resistencia comum a inibidores de ALS.\n"+
"17. GRAMA-SEDA / GRAMA-BERMUDA (Cynodon dactylon): CAPIM perene ESTOLONIFERO rasteiro que forma tapete denso, folhas curtas cinza-esverdeadas, inflorescencia em 3-6 racemos digitados finos. Espalha por estolões e rizomas. Glifosato repetido.\n"+
"18. CARDO-SANTO / SERRALHA-BRAVA (Sonchus oleraceus / Sonchus asper / Carduus/Cirsium spp.): FOLHA LARGA. Roseta basal de folhas GRANDES, LOBADAS e com margem ESPINHOSA/dentada bem marcada, achatada contra o solo no inicio; caule ERETO UNICO emergindo do centro da roseta (as vezes ROXO-AVERMELHADO), folhas superiores ALTERNADAS subindo pelo caule, menores e mais verdes que as basais. Folhas mais velhas/basais podem ter tom ACINZENTADO-ESBRANQUICADO (indumento farinaceo/tricomas densos), formando um contraste visivel com as folhas novas do topo, mais verdes e lisas. TRACO DECISIVO para especie exata: a FLOR — Sonchus (serralha) tem capitulo AMARELO tipo dente-de-leao; Carduus/Cirsium (cardo) tem capitulo ROXO/lilas espinhoso. Se a flor nao estiver visivel na foto, use \"nome\":\"Cardo-santo / Serralha-brava (possivel Sonchus ou Carduus/Cirsium)\", confianca 'media', e peca foto da flor no campo 'acao' para confirmar; inclua produtos para as duas hipoteses (2,4-D ou Glifosato para Sonchus; picloram ou 2,4-D para Carduus/Cirsium). ATENCAO — CONFUSAO COMUM COM BUVA JOVEM (item 4): quando a planta estiver so em fase de roseta (sem caule ereto desenvolvido, sem espinhos rigidos nitidos, sem latex visivel), BUVA jovem e a hipotese MAIS PROVAVEL primeiro, por ser muito mais comum em cafezal — so cravar cardo-santo/serralha-brava com confianca alta se houver espinhos endurecidos claros na margem ou caule roxo-avermelhado grosso bem caracteristico emergindo do centro. Solo compactado, perturbado ou com baixa cobertura vegetal — comum em bordas de construcao, estradas e areas de solo exposto.\n\n"+
"CAMPO 'produtos' — NAO PREENCHA: devolva sempre \"produtos\":[] (array vazio). Quem monta a lista de herbicidas, dose e modo de uso e o servidor, a partir de uma tabela fixa indexada pela especie que voce identificar. Sua unica tarefa e ACERTAR A ESPECIE e descrever o que voce viu. As mencoes de ingrediente ativo nas descricoes acima sao contexto para voce entender a gravidade de cada planta, nao um pedido de recomendacao.\n\n"+
"REGRA FINAL: Só use confianca 'alta' se o TRACO DECISIVO daquela especie estiver VISIVEL e confirmado na foto (ex: tiririca => folhas da base em 3 fileiras OU caule triangular, margem lisa; buva => folha estreita alternada no caule, formando UMA PECA SO mesmo com dentes na borda + pappus/flores esbranquicadas; losna-branca => folha DIVIDIDA em segmentos que quase chegam a nervura central, tipo samambaia; trapoeraba => flor azul/bainha; poaia => flor branca). Se o traco decisivo NAO aparece, use no maximo 'media'. Se a planta nao corresponde CLARAMENTE a nenhuma especie da lista, use \"nome\":\"Nao identificado com certeza\", confianca 'baixa', e no campo 'acao' peca uma foto mais proxima e nitida da planta inteira (folha, caule e base) — NAO escolha a especie mais parecida so para preencher. Preencha 'grupo' com o grupo que voce viu (folha_larga|capim|junca|indefinido) e 'visto' com os tracos concretos observados.\n"+
"LIMITE DE TAMANHO (mesmo em casos de duas hipoteses, tipo buva-jovem vs cardo-santo, ou buva vs losna-branca): campo 'acao' no MAXIMO 3 frases curtas; campo 'alerta' no MAXIMO 1 frase. NAO cite produto, marca nem dose em nenhum campo de texto — o servidor acrescenta isso depois. Seja direto — o produtor pode pedir mais detalhes depois se precisar.\n\n"+
"RESPONDA SOMENTE JSON:\n"+
"{\"plantas\":[{\"nome\":\"nome popular\",\"nome_cientifico\":\"nome cientifico\",\"grupo\":\"folha_larga|capim|junca|indefinido\",\"visto\":\"tracos visiveis que justificam a identificacao\",\"confianca\":\"alta|media|baixa\",\"indicador\":\"o que indica sobre o solo\",\"acao\":\"o que fazer\",\"urgencia\":\"alta|media|baixa\",\"produtos\":[],\"alerta\":\"aviso importante\"}],\"hipoteses_mesma_planta\":\"true SOMENTE quando o array plantas contiver 2 hipoteses concorrentes para UMA UNICA planta fotografada (ex: buva-jovem vs cardo-santo, ou buva vs losna-branca); false ou omitido quando cada item do array e uma planta fisicamente diferente encontrada na foto\",\"indicador_geral\":\"o que indica sobre o solo (so preencher quando hipoteses_mesma_planta for false/omitido)\",\"manejo_integrado\":\"estrategia geral (so preencher quando hipoteses_mesma_planta for false/omitido)\"}";

// ── TESTE COMPARATIVO: Identificacao de Daninha, Plus vs Flash ───
// Criados em 12/08/2026, para estender ao catalogo de daninhas a mesma
// comparacao ja feita em folha e solo. Aqui o risco do erro e diferente dos
// outros dois: uma especie trocada vira herbicida ERRADO — glifosato nao
// mata tiririca, 2,4-D nao mata capim-amargoso resistente. E um prompt
// gigante (18 especies, com pares dificeis tipo buva-vs-losna e
// buva-vs-cardo-santo que o proprio prompt trata como duas hipoteses
// simultaneas), entao vale rodar fotos dos casos ambiguos, nao so os obvios.
// Sem streaming de proposito (diferente do /identifica-daninha de producao,
// que e SSE): aqui o objetivo e comparar o JSON final lado a lado, nao a
// experiencia de carregamento progressivo.
app.post("/teste-daninha-plus", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY nao configurada no Railway." });
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  if(!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });
  var contexto=regiao?" O produtor esta na regiao "+regiao+".":"";
  var inicio = Date.now();
  try {
    var r = await fetch(URL_MODELO_PRODUCAO, {
      method: "POST",
      headers: headersModeloProducao(),
      body: JSON.stringify(corpoModeloProducao({
        model: "qwen3.7-plus", max_tokens: 2200, temperature: 0,
        messages: [
          { role:"system", content: DANINHA_SISTEMA_STATIC + "\n\n" + (contexto||"Sem contexto regional adicional.") },
          { role:"user", content:[{ type:"image_url", image_url:{ url:"data:"+tipo+";base64,"+imagem } }] }
        ]
      }))
    });
    var d = await r.json();
    var duracaoMs = Date.now() - inicio;
    if (d.error) { console.error("ERRO MODELO /teste-daninha-plus:", JSON.stringify(d.error)); return res.status(500).json({ erro:"Erro na Alibaba Cloud", detalhes: d.error }); }
    var txt = d.choices && d.choices[0] && d.choices[0].message ? d.choices[0].message.content : "";
    var resultado = extrairJSON(txt);
    if (!resultado) console.error("ERRO PARSE /teste-daninha-plus — texto recebido:", txt);
    if (resultado && !resultado.plantas) resultado = { plantas:[resultado], indicador_geral:resultado.indicador||"", manejo_integrado:resultado.manejo_preventivo||"" };
    var usageNorm = normalizarUsageOpenRouter(d.usage);
    var custoUsd = calcularCustoUSD("qwen3.7-plus", usageNorm);
    res.json({
      modelo: "qwen3.7-plus",
      duracao_ms: duracaoMs,
      resultado_bruto: txt,
      resultado_parseado: resultado,
      usage: usageNorm,
      usage_bruto: d.usage || {},
      custo_usd_estimado: custoUsd,
      custo_brl_estimado: custoUsd ? custoUsd*5.20 : null
    });
  } catch(e) { console.error("ERRO EXCECAO /teste-daninha-plus:", e.message); res.status(500).json({ erro:e.message }); }
});

app.post("/teste-daninha-flash", async function(req, res) {
  if (!process.env.DASHSCOPE_API_KEY) return res.status(500).json({ erro:"DASHSCOPE_API_KEY nao configurada no Railway." });
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  if(!imagem) return res.status(400).json({ erro:"Envie a imagem em base64 no campo 'imagem'." });
  var contexto=regiao?" O produtor esta na regiao "+regiao+".":"";
  var inicio = Date.now();
  try {
    var r = await fetch(URL_MODELO_PRODUCAO, {
      method: "POST",
      headers: headersModeloProducao(),
      body: JSON.stringify(corpoModeloProducao({
        model: "qwen3.7-flash", max_tokens: 2200, temperature: 0,
        messages: [
          { role:"system", content: DANINHA_SISTEMA_STATIC + "\n\n" + (contexto||"Sem contexto regional adicional.") },
          { role:"user", content:[{ type:"image_url", image_url:{ url:"data:"+tipo+";base64,"+imagem } }] }
        ]
      }))
    });
    var d = await r.json();
    var duracaoMs = Date.now() - inicio;
    if (d.error) { console.error("ERRO MODELO /teste-daninha-flash:", JSON.stringify(d.error)); return res.status(500).json({ erro:"Erro na Alibaba Cloud", detalhes: d.error }); }
    var txt = d.choices && d.choices[0] && d.choices[0].message ? d.choices[0].message.content : "";
    var resultado = extrairJSON(txt);
    if (!resultado) console.error("ERRO PARSE /teste-daninha-flash — texto recebido:", txt);
    if (resultado && !resultado.plantas) resultado = { plantas:[resultado], indicador_geral:resultado.indicador||"", manejo_integrado:resultado.manejo_preventivo||"" };
    var usageNorm = normalizarUsageOpenRouter(d.usage);
    var custoUsd = calcularCustoUSD("qwen3.7-flash", usageNorm);
    res.json({
      modelo: "qwen3.7-flash",
      duracao_ms: duracaoMs,
      resultado_bruto: txt,
      resultado_parseado: resultado,
      usage: usageNorm,
      usage_bruto: d.usage || {},
      custo_usd_estimado: custoUsd,
      custo_brl_estimado: custoUsd ? custoUsd*5.20 : null
    });
  } catch(e) { console.error("ERRO EXCECAO /teste-daninha-flash:", e.message); res.status(500).json({ erro:e.message }); }
});

// ── TABELA DE HERBICIDAS POR DANINHA (servidor) ──────────────────
// CRIADA 07/09/2026. Ate aqui, a identificacao de daninha era o unico modulo
// que ainda deixava o MODELO escolher o produto e a dose, escrevendo tudo
// dentro do campo "produtos". Na folha esse mesmo desenho ja tinha falhado:
// o modelo associava marca ao ingrediente errado, e a correcao que funcionou
// foi tirar a tabela do prompt e passar a injetar do servidor
// (ver injetarProdutos / PRODUTOS_POR_DIAGNOSTICO).
//
// Em daninha o custo do erro e maior que em doenca, por dois motivos:
//   1. Herbicida errado nao e so dinheiro perdido — e mecanismo de acao que
//      nao funciona naquela especie. Glifosato isolado nao resolve tiririca
//      (tuberculo rebrota) nem buva resistente; graminicida ACCase nao mata
//      folha larga nenhuma. O produtor pulveriza, nao morre, e ele conclui
//      que o app errou o diagnostico — quando o diagnostico estava certo.
//   2. Latifolicida em cafezal tem risco de deriva sobre a propria lavoura.
//      2,4-D e picloram sao hormonais: deriva encrespa folha nova e aborta
//      chumbinho. Esse aviso nao pode depender de o modelo lembrar de dar.
//
// As doses abaixo sao as mesmas que ja estavam no prompt (fonte Aegro e
// Rehagro), so que agora vivem em um lugar unico, versionado e conferivel.
// Onde o prompt nao trazia dose, o campo diz para seguir a bula em vez de
// inventar numero.
var HERBICIDAS_POR_DANINHA = {
  picao_preto: [
    { nome:"Oxifluorfem 240EC", dose:"5-6 L/ha", como_usar:"Pre-emergencia ou pos-emergencia inicial, jato dirigido na entrelinha." }
  ],
  capim_amargoso: [
    { nome:"Graminicida ACCase (Fluazifope-P-butilico 250EC ou Haloxifope-P-metilico 540EC)", dose:"0,2-0,4 L/ha", como_usar:"Pos-emergencia com a touceira em pleno crescimento. Glifosato isolado falha nesta especie." }
  ],
  capim_pe_de_galinha: [
    { nome:"Graminicida ACCase (Cletodim 240EC ou Fluazifope-P-butilico 250EC)", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia, pode ser associado ao glifosato. Trate tambem a compactacao do solo, que e a causa." }
  ],
  buva: [
    { nome:"Oxifluorfem 240EC", dose:"3 L/ha", como_usar:"Pos-emergencia PRECOCE, com a buva ainda em roseta (ate 10 cm). Depois que estica, o controle cai muito." },
    { nome:"Saflufenacil 700WG", dose:"70-100 g/ha", como_usar:"Em mistura, para buva que ja escapou do glifosato. Glifosato sozinho falha nesta especie." }
  ],
  losna_branca: [
    { nome:"Ametrina", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia precoce." },
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia precoce, jato dirigido. Planta toxica ao toque: use luva na roçada manual." }
  ],
  caruru: [
    { nome:"Saflufenacil 700WG", dose:"70-100 g/ha", como_usar:"Pos-emergencia, com a planta pequena." },
    { nome:"Carfentrazona-etilica 400EC", dose:"1-1,5 L/ha", como_usar:"Pos-emergencia, alternativa de contato." }
  ],
  tiririca: [
    { nome:"Glifosato + Diurom", dose:"conforme a bula dos produtos que voce comprar", como_usar:"Exige REPETICAO: o tuberculo rebrota. Uma aplicacao so nao resolve, planeje o retorno em 30-45 dias." }
  ],
  corda_de_viola: [
    { nome:"Carfentrazona-etilica 400EC", dose:"1-1,5 L/ha", como_usar:"Pos-emergencia PRECOCE, antes de a trepadeira subir no cafeeiro." },
    { nome:"Metsulfurom-metilico 600WG", dose:"4-6 g/ha", como_usar:"Jato dirigido. Controle antes do florescimento, para nao formar banco de sementes." }
  ],
  capim_gordura: [
    { nome:"Graminicida ACCase (Cletodim 240EC)", dose:"0,45 L/ha", como_usar:"Pos-emergencia, com o capim em crescimento ativo." }
  ],
  braquiaria: [
    { nome:"Graminicida ACCase seletivo", dose:"conforme a bula do produto que voce comprar", como_usar:"Aplicar so na LINHA do cafeeiro. Na entrelinha a braquiaria protege o solo — nao elimine tudo." }
  ],
  trapoeraba: [
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia. Especie dificil: reenraiza pelos nos, entao exija repasse e nao deixe pedaco cortado no solo umido." }
  ],
  guanxuma: [
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia, com a planta ainda herbacea. Depois que a base lignifica, o controle quimico cai." }
  ],
  maria_pretinha: [
    { nome:"Glifosato", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia." },
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Alternativa em jato dirigido. Fruto toxico: cuidado com criança e animal na lavoura." }
  ],
  poaia_branca: [
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia PRECOCE." },
    { nome:"Glifosato", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia precoce. Indica solo compactado e acido — corrigir isso reduz a reinfestacao." }
  ],
  beldroega: [
    { nome:"Glifosato", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia. NAO roce nem incorpore: pedaco de caule enraiza de novo e piora a infestacao." }
  ],
  leiteiro: [
    { nome:"Glifosato", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia precoce." },
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Alternativa. Ha resistencia comum a inibidores de ALS nesta especie — evite repetir esse mecanismo." }
  ],
  grama_seda: [
    { nome:"Glifosato", dose:"conforme a bula do produto que voce comprar", como_usar:"Exige aplicacoes REPETIDAS: espalha por estolao e rizoma, e uma passada so nao elimina." }
  ],
  cardo_serralha: [
    { nome:"2,4-D", dose:"conforme a bula do produto que voce comprar", como_usar:"Pos-emergencia com a roseta ainda achatada no solo, antes de emitir o caule." },
    { nome:"Glifosato", dose:"conforme a bula do produto que voce comprar", como_usar:"Alternativa para Sonchus (serralha). Se a flor for roxa e espinhosa (cardo), o picloram e mais eficaz — confirme com seu agronomo." }
  ]
};

// Palavras-chave em ordem de especificidade: a primeira que casar vence.
// Ordem importa — "capim-pe-de-galinha" precisa ser testado antes de "capim".
var CHAVES_DANINHA = [
  ["picao_preto",         ["picao","bidens"]],
  ["capim_amargoso",      ["amargoso","digitaria insularis"]],
  ["capim_pe_de_galinha", ["pe-de-galinha","pe de galinha","eleusine"]],
  ["capim_gordura",       ["gordura","melinis"]],
  ["grama_seda",          ["grama-seda","grama seda","bermuda","cynodon"]],
  ["braquiaria",          ["braquiaria","brachiaria","urochloa"]],
  ["buva",                ["buva","voadeira","conyza"]],
  ["losna_branca",        ["losna","mentrasto","santa-maria","santa maria","parthenium"]],
  ["caruru",              ["caruru","amaranthus"]],
  ["tiririca",            ["tiririca","cyperus"]],
  ["corda_de_viola",      ["corda-de-viola","corda de viola","ipomoea"]],
  ["trapoeraba",          ["trapoeraba","commelina"]],
  ["guanxuma",            ["guanxuma","sida "]],
  ["maria_pretinha",      ["maria-pretinha","maria pretinha","solanum"]],
  ["poaia_branca",        ["poaia","erva-quente","erva quente","richardia","spermacoce"]],
  ["beldroega",           ["beldroega","portulaca"]],
  ["leiteiro",            ["leiteiro","amendoim-bravo","amendoim bravo","euphorbia"]],
  ["cardo_serralha",      ["cardo","serralha","sonchus","carduus","cirsium"]]
];

function slugDaninha(nome, cientifico) {
  var txt = ((nome||"") + " " + (cientifico||"")).toLowerCase();
  txt = txt.normalize ? txt.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : txt;
  for (var i=0; i<CHAVES_DANINHA.length; i++) {
    var chave = CHAVES_DANINHA[i][0], termos = CHAVES_DANINHA[i][1];
    for (var j=0; j<termos.length; j++) {
      if (txt.indexOf(termos[j]) > -1) return chave;
    }
  }
  return null;
}

// Hormonais: risco de deriva sobre o proprio cafeeiro. O aviso e do servidor
// justamente para nao depender de o modelo lembrar de escreve-lo.
var HORMONAIS = ["2,4-d", "picloram"];

function injetarHerbicidas(resultado) {
  if (!resultado || !resultado.plantas) return resultado;
  resultado.plantas.forEach(function(pl){
    if (!pl) return;
    var chave = slugDaninha(pl.nome, pl.nome_cientifico);
    var lista = chave ? HERBICIDAS_POR_DANINHA[chave] : null;
    if (!lista) {
      // Especie fora do catalogo (ou "nao identificado"): sem produto. Melhor
      // nenhuma recomendacao do que herbicida escolhido no chute.
      pl.produtos = [];
      if (!pl.alerta) pl.alerta = "Sem recomendacao de herbicida porque a especie nao foi confirmada — mande uma foto mais proxima da planta inteira, ou consulte seu agronomo antes de pulverizar.";
      return;
    }
    pl.produtos = lista.map(function(prod){
      return { nome: prod.nome, dose: prod.dose, como_usar: prod.como_usar };
    });
    var temHormonal = pl.produtos.some(function(prod){
      var n = prod.nome.toLowerCase();
      return HORMONAIS.some(function(h){ return n.indexOf(h) > -1; });
    });
    if (temHormonal) {
      var avisoDeriva = "Cuidado com a deriva: esse tipo de herbicida (hormonal) encrespa folha nova e derruba chumbinho do cafe. Aplique com jato dirigido na entrelinha, ponta antideriva e sem vento.";
      pl.alerta = pl.alerta ? (pl.alerta + " " + avisoDeriva) : avisoDeriva;
    }
  });
  return resultado;
}

app.post("/identifica-daninha", async function(req, res) {
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  var userId=req.body.userId||"anonimo";
  if(!checkRateLimit(userId)) return res.status(429).json({ erro:"Muitas análises. Aguarde 1 minuto." });
  var bloqueio = await bloquearSeSemAnalises(userId);
  if (bloqueio) return res.status(bloqueio.status).json(bloqueio.corpo);
  var contexto=regiao?" O produtor esta na regiao "+regiao+".":"";
  var sistemaStatic=DANINHA_SISTEMA_STATIC;

  res.setHeader("Content-Type","text/event-stream");
  res.setHeader("Cache-Control","no-cache");
  res.setHeader("Connection","keep-alive");
  res.setHeader("X-Accel-Buffering","no");
  res.flushHeaders();
  // Mesmo truque de padding do /diagnostico — ver comentario la.
  res.write(": " + new Array(8193).join(" ") + "\n\n");

  var ping = setInterval(function(){ try { res.write(": ping\n\n"); } catch(e){ clearInterval(ping); } }, 5000);
  function encerrarDaninha() { clearInterval(ping); try { res.end(); } catch(e){} }

  var abortCtrl = new AbortController();
  res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });

  fetch(URL_MODELO_PRODUCAO,{
    method:"POST",
    signal: abortCtrl.signal,
    headers: headersModeloProducao(),
    body:JSON.stringify(corpoModeloProducao({model:MODELO_PRODUCAO,max_tokens:2200,temperature:0,stream:true,
      stream_options:{ include_usage:true },
      messages:[
        {role:"system",content: sistemaStatic + "\n\n" + (contexto||"Sem contexto regional adicional.")},
        {role:"user",content:[{type:"image_url",image_url:{url:"data:"+tipo+";base64,"+imagem}}]}
      ]}))
  })
  .then(function(r){
    var Readable = require("stream").Readable;
    var stream = Readable.fromWeb(r.body);
    var buf="", texto="", nomeParcialEnviado=false;
    var usageCapturado={input_tokens:0,output_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0};

    function detectarNomeParcial() {
      if(nomeParcialEnviado) return;
      var m=/"plantas"\s*:\s*\[\s*\{\s*"nome"\s*:\s*"([^"]+)"/.exec(texto);
      if(m){
        res.write("data: "+JSON.stringify({ tipo:"nome_parcial", nome:m[1] })+"\n\n");
        nomeParcialEnviado=true;
      }
    }

    stream.on("data", function(chunk){
      buf+=chunk.toString();
      var linhas=buf.split("\n"); buf=linhas.pop();
      linhas.forEach(function(linha){
        if(!linha.startsWith("data: ")) return;
        var d=linha.slice(6);
        if(d==="[DONE]") return;
        try {
          var ev=JSON.parse(d);
          if(ev.usage){
            usageCapturado.input_tokens=ev.usage.prompt_tokens||usageCapturado.input_tokens;
            usageCapturado.output_tokens=ev.usage.completion_tokens||usageCapturado.output_tokens;
          }
          if(ev.choices&&ev.choices[0]&&ev.choices[0].delta&&ev.choices[0].delta.content){
            texto+=ev.choices[0].delta.content;
            detectarNomeParcial();
          }
        }catch(e){}
      });
    });

    stream.on("end", function(){
      var resultado=extrairJSON(texto);
      // Objeto de fallback: ate 07/09/2026 faltavam confianca, grupo e visto,
      // que o card do app le. Sem eles a tela mostrava campo vazio ou
      // "undefined" justamente no caso em que o app ja estava inseguro.
      function daninhaNaoIdentificada(){
        return {nome:"Planta nao identificada",nome_cientifico:"",grupo:"indefinido",visto:"",confianca:"baixa",indicador:"Nao foi possivel identificar",acao:"Fotografe mais de perto, mostrando a planta inteira: folha, caule e a base junto ao solo.",urgencia:"baixa",produtos:[],alerta:""};
      }
      if(resultado){
        if(!resultado.plantas) resultado={ plantas:[resultado], indicador_geral:resultado.indicador||"", manejo_integrado:resultado.manejo_preventivo||"" };
        if(!resultado.plantas||resultado.plantas.length===0) resultado.plantas=[daninhaNaoIdentificada()];
      } else {
        console.error("EXTRAIRJSON FALHOU DANINHA. Tamanho texto:", texto.length, "| Ultimos 300 chars:", texto.substring(Math.max(0,texto.length-300)));
        resultado={plantas:[daninhaNaoIdentificada()],indicador_geral:"",manejo_integrado:""};
      }
      // TRAVA DETERMINISTICA: o herbicida, a dose e o aviso de deriva vem da
      // tabela do servidor, nunca do texto que o modelo escreveu.
      try { injetarHerbicidas(resultado); } catch(eHerb){ console.error("ERRO injetarHerbicidas:", eHerb.message); }
      res.write("data: "+JSON.stringify({ tipo:"fim", resultado })+"\n\n");
      logUsoAnalise(userId, "daninha", MODELO_PRODUCAO_LOG, usageCapturado, regiao);
      debitarAnalise(userId, "daninha");
      encerrarDaninha();
    });

    stream.on("error", function(e){
      res.write("data: "+JSON.stringify({ tipo:"erro", msg:e.message })+"\n\n");
      encerrarDaninha();
    });
  })
  .catch(function(e){
    res.write("data: "+JSON.stringify({ tipo:"erro", msg:e.message })+"\n\n");
    encerrarDaninha();
  });
});

// ── TRIAGEM DE DEFEITOS DO GRÃO SECO ─── Sonnet | max_tokens:1800 ──────
// Catalogo baseado em fontes tecnicas oficiais: Instrucao Normativa MAPA
// no 8/2003 (Classificacao Oficial Brasileira), Rehagro e EMATER-MG.
// REGRA DE OURO: NUNCA classificar bebida (mole/dura/riada/rio — exige
// torra + prova sensorial por classificador certificado), NUNCA estimar
// umidade (exige medidor fisico), NUNCA dar tipo/classificacao oficial
// COB (exige amostra padronizada de 300g, nao uma foto de punhado na mao).
// So aponta defeitos VISIVEIS na foto + causa provavel + acao pratica.
app.post("/identifica-defeito-grao", async function(req, res) {
  var imagem=req.body.imagem, tipo=req.body.tipo||"image/jpeg", regiao=req.body.regiao||null;
  var userId=req.body.userId||"anonimo";
  if(!checkRateLimit(userId)) return res.status(429).json({ erro:"Muitas análises. Aguarde 1 minuto." });
  var bloqueio = await bloquearSeSemAnalises(userId);
  if (bloqueio) return res.status(bloqueio.status).json(bloqueio.corpo);
  var contextoG=regiao?" O produtor esta na regiao "+regiao+".":"";
  var sistemaGraos=
"Voce e o Doutor Cafe, especialista em pos-colheita e classificacao fisica de cafe, com base na Instrucao Normativa MAPA no 8/2003 (Classificacao Oficial Brasileira - COB) e nos manuais tecnicos EMATER-MG e Rehagro.\n\n"+
"Analise esta foto de uma AMOSTRA DE CAFE JA SECO E BENEFICIADO (grao cru, sem casca) e identifique os DEFEITOS VISIVEIS.\n\n"+
"CATALOGO DE DEFEITOS INTRINSECOS (do grao):\n"+
"preto=coloracao PRETA OPACA uniforme no grao inteiro. Causa: fruto ficou tempo demais na planta, ou grao caiu e ficou em contato com o solo (apodrecimento). E o PIOR defeito (maior peso na classificacao).\n"+
"ardido=coloracao MARROM em tons variados (nao preto opaco, nao verde). Causa: fermentacao por microrganismo — pode ocorrer na lavoura (fruto caido) ou na secagem (terreiro sem revolvimento, ou grao preso em fenda/buraco do terreiro).\n"+
"preto_verde=grao PRETO mas BRILHANTE (a pelicula prateada ainda fica aderida e da esse brilho). Causa: grao verde que passou por secagem MUITO INTENSA/alta temperatura. Deve ser tratado como categoria ardido na gravidade.\n"+
"verde=coloracao VERDE em tons diversos, pelicula prateada aderida, sulco ventral fechado. Causa: colheita prematura (fruto ainda imaturo).\n"+
"chocho_mal_granado=grao ACHATADO/MURCHO, MUITO MAIS LEVE e menor que os outros da amostra, superficie enrugada, formacao incompleta. Causa provavel: deficiencia nutricional (ESPECIALMENTE POTASSIO), estresse hidrico (falta de agua na fase de granacao), ou fator genetico/cultivar nao adaptada ao clima local. IMPORTANTE: se aparecer MUITO grao chocho na amostra, mencione no campo 'acao' que vale investigar adubacao potassica e irrigacao na lavoura — conecta com o modulo de diagnostico de folha do app.\n"+
"brocado=um ou mais ORIFICIOS (furos) pequenos e redondos no grao, causados pela broca-do-café ainda na lavoura. Subtipos por gravidade: brocado_limpo (ate 3 furos, sem parte preta ao redor), brocado_rendado (3+ furos, sem parte preta), brocado_sujo (furos COM parte preta/azulada ao redor — o mais grave dos tres). Causa: infestacao de broca-do-cafe (Hypothenemus hampei) na lavoura.\n"+
"concha_miolo_concha=grao com FORMATO CONCAVO/CONCHA, fino, resultado da separacao de dois graos que cresceram colados (grao cabeca). Nao e causado por manejo ruim, e uma anomalia natural da fecundacao do fruto.\n"+
"quebrado_esmagado=grao PARTIDO ou ACHATADO/AMASSADO (nao inteiro). Quebrado (partido em pedacos) e mais comum com grao de BAIXA UMIDADE (abaixo de 10%, fica quebradico por seca excessiva) no beneficiamento, alem de descascador mal regulado. Esmagado (achatado, deformado) e causado por descascador mal regulado E/OU por tracao animal ou mecanizada pisoteando o cafe durante a secagem no terreiro (nao e um indicador confiavel de umidade alta).\n"+
"melado_peliculado=grao com formato PERFEITO mas com a peliculazinha (espermoderma) ainda aderida, coloracao marrom LIGEIRAMENTE AVERMELHADA (nao e defeito grave, e mais um efeito climatico na secagem).\n"+
"palido=coloracao AMARELADA que destoa visivelmente do resto da amostra (grãos ao redor são mais esverdeados/acinzentados).\n"+
"fungo=MOFO ou ESPOROS visiveis a olho nu na superficie do grao — manchas ESBRANQUICADAS ou ACINZENTADAS, com aspecto PELUDO/pulverulento (pó fino), diferente da textura lisa do grao normal. Diferente de ardido/preto (que sao sobre COR por fermentacao): aqui o que importa e a TEXTURA de mofo visivel, nao a cor. Causa provavel: armazenamento em local umido, secagem incompleta (umidade acima do ideal antes de guardar) ou ventilacao inadequada no deposito. ATENCAO — DEFEITO DE SEGURANCA ALIMENTAR: mofo em grao de cafe pode indicar presenca de micotoxinas (ex: ocratoxina A), prejudiciais a saude. No campo 'acao' para este item, SEMPRE recomende descartar os graos afetados e NAO misturar com o restante do lote, alem de revisar o processo de secagem (atingir 11-12% de umidade) e armazenamento (local seco, ventilado, longe do chao).\n\n"+
"CATALOGO DE DEFEITOS EXTRINSECOS (impurezas, nao sao graos de cafe ou sao grao com parte da casca/pergaminho ainda grudada):\n"+
"coco=grao que AINDA TEM A CASCA (exocarpo) NAO RETIRADA no beneficiamento — parece um fruto seco inteiro, nao um grao limpo. Causa provavel: regulagem inadequada da maquina beneficiadora (descascador).\n"+
"marinheiro=grao com o PERGAMINHO (a pelicula interna, cor palha/bege clara) parcialmente ou totalmente NAO retirado, ainda GRUDADO/cobrindo parte do proprio grao. Causa provavel: regulagem inadequada da maquina beneficiadora (descascador/brunidora).\n"+
"pergaminho=FRAGMENTO SOLTO do pergaminho (a casca interna que envolve a semente, cor palha/bege clara, textura de papel fino) misturado na amostra, SEM estar grudado a nenhum grao — diferente de marinheiro, que e o grao com pergaminho ainda aderido a ele. Causa provavel: regulagem inadequada da maquina beneficiadora (descascador/brunidora).\n"+
"casca=fragmento solto da casca seca do fruto, de tamanhos variados, misturado na amostra (nao esta grudado em nenhum grao). Causa provavel: ventiladores/catacao mal regulados no beneficiamento, alem de regulagem inadequada do descascador.\n"+
"pau_pedra_torrao=impurezas fisicas estranhas ao cafe (graveto, pedra, torrao de terra) misturadas na amostra. Causa provavel PRINCIPAL: colheita por derriça no chao, abanacao mal feita, cafe nao lavado antes da secagem, ou secagem em terreiro sujo/deteriorado que solta pedras e torroes. Causa secundaria: regulagem do catador/ventilador no beneficiamento nao eliminou o que veio do terreiro.\n\n"+
"REGRAS OBRIGATORIAS:\n"+
"1. NUNCA mencione ou tente classificar 'bebida' (mole, dura, riada, rio, etc.) — isso exige torrar e degustar uma amostra por um classificador certificado, e impossivel avaliar por foto. Se o usuario perguntar sobre isso na duvida, explique isso no campo 'acao' de forma educada.\n"+
"2. NUNCA estime umidade (%) — exige medidor fisico (higrometro).\n"+
"3. NUNCA de uma classificacao oficial de 'Tipo' (Tipo 2 a Tipo 8 da COB) — isso exige amostra padronizada de 300g contada grao a grao, uma foto de um punhado na mao NAO e amostra valida para isso. Pode mencionar a gravidade relativa (ex: 'preto e ardido sao os defeitos mais graves') sem cravar um Tipo numerico.\n"+
"4. So use confianca 'alta' se o defeito estiver CLARAMENTE visivel e sem ambiguidade com outro defeito parecido (ex: preto vs ardido escuro pode ser ambiguo — nesse caso use 'media').\n"+
"5. Se a amostra parecer limpa/sem defeitos visiveis, retorne 'defeitos':[] — nao invente defeito so para preencher.\n"+
"6. Para CADA defeito encontrado, o campo 'acao' deve ser uma orientacao PRATICA de manejo (ex: revisar ponto de colheita, regular descascador, investigar broca na lavoura, considerar adubacao potassica) — NUNCA um conselho de venda/precificacao.\n"+
"7. FOTO DE AMOSTRA AMONTOADA (punhado na mao, grãos sobrepostos, sem close individual): nessas condicoes NAO use confianca 'alta' para defeitos que dependem de distincao fina de tonalidade (preto vs ardido vs melado_peliculado, verde vs palido) — use no maximo 'media', mesmo que o padrao pareca visivel. So use 'alta' nesses casos se o(s) grao(s) especifico(s) que embasam o defeito estiverem em primeiro plano, nitidos e isolados o suficiente para julgar a cor isoladamente, sem influencia de sombra ou grãos vizinhos.\n"+
"8. REGRA ESPECIFICA PRETO vs ARDIDO (par mais confundido do catalogo): preto exige coloracao OPACA uniforme, sem QUALQUER variacao de tom marrom — e um defeito mais raro e mais grave. Se houver duvida real entre os dois (o que e comum em foto de longe/amontoada), classifique como 'ardido' (mais comum, e o erro de classificar ardido como preto e mais grave que o inverso) com confianca 'media', em vez de cravar 'preto' com confianca 'alta'.\n"+
"9. LIMITE DE ITENS: reporte no MAXIMO 4 defeitos por amostra, priorizando os mais evidentes e de maior impacto pratico (nesta ordem de prioridade: fungo (sempre primeiro, e questao de seguranca alimentar) > preto, ardido, brocado_sujo > outros brocados > chocho > verde > demais). Se identificar mais candidatos alem desses 4, NAO os inclua — e melhor uma lista curta e confiavel do que uma lista longa com itens duvidosos. Isso vale mesmo que a amostra pareca ter muitos problemas: reporte os mais claros primeiro.\n"+
"10. Antes de finalizar cada item, pergunte-se: 'eu conseguiria apontar o grao exato que embasa isso numa captura de tela ampliada?' Se a resposta for nao (o padrao e mais uma impressao geral da amostra do que um grao especifico e identificavel), rebaixe a confianca para 'baixa' ou remova o item.\n"+
"11. CUIDADO COM ILUMINACAO/BALANCO DE BRANCO EM DEFEITOS DE COR (melado_peliculado, palido, verde, ardido): esses defeitos so fazem sentido como CONTRASTE — alguns graos com tom diferente da MAIORIA da propria amostra. Se PRATICAMENTE TODOS os graos da foto compartilham o mesmo tom (ex: amostra inteira com aspecto amarelado/dourado/avermelhado uniforme, sem grupo de graos verde-acinzentados normais para comparar), isso e sinal MUITO mais provavel de luz solar direta, sombra colorida ou balanco de branco da camera do que de um defeito real generalizado — nesse caso NAO reporte melado_peliculado nem palido como defeito do lote inteiro; ou omita o item, ou, se ainda assim mencionar, use confianca 'baixa' e deixe claro no campo 'acao' que pode ser efeito de iluminacao da foto, recomendando novo fotografo em luz difusa/sombra neutra para confirmar.\n"+
"12. RESUMO CONSOLIDADO DO LOTE (campos 'resumo_geral' e 'recomendacao_processamento', preencher SOMENTE se houver 2 ou mais defeitos no array 'defeitos'; se houver 0 ou 1 defeito, deixe os dois campos como string vazia \"\"): depois de listar os defeitos individuais, dê um passo atras e pense na CAUSA RAIZ comum que pode estar por tras de VARIOS defeitos ao mesmo tempo — o exemplo mais comum e falta de uniformidade na colheita (mistura de fruto verde, maduro e passa no mesmo lote), que sozinha explica simultaneamente verde, chocho/mal_granado e parte dos ardidos. So aponte uma causa raiz comum se ela realmente conecta a MAIORIA dos defeitos listados — nao force uma narrativa se os defeitos parecem ter origens desconexas (ex: brocado e um problema de praga na lavoura, sem relacao com uniformidade de colheita). Em 'recomendacao_processamento', sugira passos PRATICOS de reprocessamento/separacao do lote (ex: peneira para separar por tamanho, mesa densimetrica ou lavador para separar por densidade/peso, catacao manual ou eletronica para retirar os graos defeituosos antes de vender ou torrar) — SEMPRE dentro do escopo de separacao/limpeza fisica do lote, NUNCA mencionando preco, venda, 'Tipo' oficial ou classificacao de bebida. Ambos os campos devem ter no maximo 3-4 frases curtas cada.\n\n"+
"RESPONDA SOMENTE JSON sem texto extra:\n"+
"{\"defeitos\":[{\"nome\":\"nome popular do defeito em portugues\",\"chave\":\"uma_das_chaves_do_catalogo_acima\",\"visto\":\"o que exatamente foi visto na foto que embasa essa identificacao\",\"confianca\":\"alta|media|baixa\",\"causa\":\"causa provavel especifica, baseada no catalogo\",\"acao\":\"orientacao pratica de manejo, nunca sobre venda/bebida/tipo\"}],\"resumo_geral\":\"causa raiz comum conectando os defeitos, ou string vazia se nao houver 2+ defeitos ou nao houver conexao clara\",\"recomendacao_processamento\":\"passos praticos de separacao/reprocessamento do lote, ou string vazia\"}";
  try {
    var abortCtrl = new AbortController();
    res.on("close", function(){ if(!res.writableEnded){ try { abortCtrl.abort(); } catch(e){} } });
    var rGr=await fetch(URL_MODELO_PRODUCAO,{
      method:"POST",
      signal: abortCtrl.signal,
      headers: headersModeloProducao(),
      body:JSON.stringify(corpoModeloProducao({model:MODELO_PRODUCAO,max_tokens:1800,temperature:0,
        messages:[
          {role:"system",content: sistemaGraos + "\n\n" + (contextoG||"Sem contexto regional adicional.")},
          {role:"user",content:[{type:"image_url",image_url:{url:"data:"+tipo+";base64,"+imagem}}]}
        ]}))
    });
    var dGr=await rGr.json();
    if(dGr.error) console.error("ERRO MODELO /identifica-defeito-grao:", JSON.stringify(dGr.error));
    var txtGr=dGr.choices&&dGr.choices[0]&&dGr.choices[0].message?dGr.choices[0].message.content:"";
    var resultadoGr=extrairJSON(txtGr);
    logUsoAnalise(userId, "graos", MODELO_PRODUCAO_LOG, normalizarUsageOpenRouter(dGr.usage), regiao);
    debitarAnalise(userId, "graos");
    if(resultadoGr && resultadoGr.defeitos){
      res.json(resultadoGr);
    } else {
      console.error("EXTRAIRJSON FALHOU GRAOS. Tamanho texto:", txtGr.length, "| Ultimos 300 chars:", txtGr.substring(Math.max(0,txtGr.length-300)));
      res.json({defeitos:[]});
    }
  } catch(e) { console.error("ERRO GRAOS CATCH:", e.message); res.status(500).json({ erro:e.message }); }
});

// ── EXTRATOR JSON ─────────────────────────────────────────────
function extrairJSON(txt) {
  if(!txt) return null;
  txt=txt.replace(/```json/gi,"").replace(/```/g,"").trim();
  try { var ini=txt.indexOf("{"),fim=txt.lastIndexOf("}"); if(ini>-1&&fim>ini) return JSON.parse(txt.substring(ini,fim+1)); } catch(e1){}
  try { var clean=txt.replace(/[\u0000-\u001F\u007F-\u009F]/g," "); var ini=clean.indexOf("{"),fim=clean.lastIndexOf("}"); if(ini>-1&&fim>ini) return JSON.parse(clean.substring(ini,fim+1)); } catch(e2){}
  return null;
}

// Trava determinística (nao depende da IA obedecer o prompt): garante que toda
// ferrugem com confianca baixa peca foto da face de baixo no campo 'acao'.
// Isso e reforco alem da instrucao no prompt — LLM pode ocasionalmente ignorar
// ── TABELA DE PRODUTOS (movida do prompt para o servidor) ────────
// Movida em 12/08/2026 de dentro do prompt-diagnostico.txt para ca.
// TRES motivos, e os dois ultimos sao de seguranca, nao de custo:
//
// 1. CUSTO/LATENCIA: a secao PRODUTOS + as regras de "copie a dose exata"
//    somavam ~1.200 tokens em TODA analise. O prompt inteiro tem ~11.245
//    tokens contra ~785 da foto — ou seja, 94% do que o modelo lia era texto
//    fixo. Dose de fungicida e dado deterministico: nao precisa de modelo
//    para ser escolhido, precisa de tabela.
//
// 2. NOME COMERCIAL INVENTADO: o schema JSON pedia "nome_comercial":"marca"
//    enquanto outra linha do mesmo prompt dizia "NUNCA invente ou cite nome
//    comercial de memoria — associar a marca errada ao ingrediente errado
//    pode levar o produtor a comprar o produto incorreto". O prompt se
//    contradizia e o modelo obedecia o schema: saiu "Cuprogard" numa analise
//    real. E o app exibe nome_comercial COM PRIORIDADE sobre o nome generico
//    (f.nome_comercial||f.nome), entao a marca inventada era o que o produtor
//    lia na tela. Aqui nome_comercial fica null de proposito, e o app cai no
//    nome generico com formulacao, que e o correto.
//
// 3. CARENCIA INVENTADA: o schema pedia "carencia_dias" mas esse dado NUNCA
//    existiu na tabela PRODUTOS — era 100% alucinado (saiu 30, 7 e 1 em
//    analises diferentes do MESMO produto). Carencia e prazo legal de
//    seguranca alimentar: quantos dias apos aplicar o cafe pode ser colhido.
//    O campo nao e exibido em lugar nenhum do app, entao foi REMOVIDO em vez
//    de preenchido com chute. Se um dia for exibir, preencha aqui a partir da
//    bula de cada produto — nao deixe o modelo inventar.
//
// FONTE DAS DOSES: exatamente as que estavam no prompt. Onde o prompt nao
// especificava proporcao_por_litro/intervalo para um produto (ex: os dois de
// cercosporiose), herdei o valor explicito do mesmo produto em outra entrada
// e marquei com // herdado — vale conferir contra a bula.
var PRODUTOS_POR_DIAGNOSTICO = {
  ferrugem: [
    { nome:"Tebuconazol 200SC", tipo:"sistemico", dose_min:0.75, dose_max:1.0, unidade:"L", por:"hectare", proporcao_por_litro:0.75, unidade_proporcao:"mL", intervalo_reaplicacao:21 },
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:21 }
  ],
  cercosporiose: [
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:14 }, // herdado
    { nome:"Tebuconazol 200SC", tipo:"sistemico", dose_min:0.75, dose_max:1.0, unidade:"L", por:"hectare", proporcao_por_litro:0.75, unidade_proporcao:"mL", intervalo_reaplicacao:21 }  // herdado
  ],
  ascochyta: [
    { nome:"Tebuconazol 200SC", tipo:"sistemico", dose_min:0.75, dose_max:1.0, unidade:"L", por:"hectare", proporcao_por_litro:0.75, unidade_proporcao:"mL", intervalo_reaplicacao:14 },
    { nome:"Tiofanato Metilico 700WP", tipo:"protetor", dose_min:1, dose_max:1.5, unidade:"kg", por:"hectare", proporcao_por_litro:1.25, unidade_proporcao:"g", intervalo_reaplicacao:14 }
  ],
  antracnose: [
    { nome:"Azoxistrobina+Difenoconazol 325SC", tipo:"sistemico", dose_min:0.3, dose_max:0.4, unidade:"L", por:"hectare", proporcao_por_litro:0.3, unidade_proporcao:"mL", intervalo_reaplicacao:14 }
  ],
  antracnose_fruto: [
    { nome:"Azoxistrobina+Difenoconazol 325SC", tipo:"sistemico", dose_min:0.3, dose_max:0.4, unidade:"L", por:"hectare", proporcao_por_litro:0.3, unidade_proporcao:"mL", intervalo_reaplicacao:14 },
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:14 }
  ],
  // phoma e aureolada eram ALTERNATIVAS no prompt ("escolha UM, nao combine").
  // Escolher ficou deterministico aqui: sempre o primeiro. Antes dependia do
  // modelo entender a convencao "OU" no meio do texto — e as vezes ele
  // devolvia os dois juntos, o que e erro de recomendacao agronomica.
  phoma: [
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:14 }
  ],
  aureolada: [
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:4, dose_max:4.5, unidade:"kg", por:"hectare", proporcao_por_litro:4, unidade_proporcao:"g", intervalo_reaplicacao:15, obs:"acao bactericida — doenca BACTERIANA, triazol sistemico nao tem efeito" }
  ],
  mancha_manteigosa: [
    { nome:"Azoxistrobina+Difenoconazol 325SC", tipo:"sistemico", dose_min:0.3, dose_max:0.4, unidade:"L", por:"hectare", proporcao_por_litro:0.3, unidade_proporcao:"mL", intervalo_reaplicacao:14 },
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:14 }
  ],
  corynespora: [
    { nome:"Azoxistrobina+Difenoconazol 325SC", tipo:"sistemico", dose_min:0.3, dose_max:0.4, unidade:"L", por:"hectare", proporcao_por_litro:0.3, unidade_proporcao:"mL", intervalo_reaplicacao:14 },
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:14 }
  ],
  koleroga: [
    { nome:"Oxicloreto de Cobre 840WP", tipo:"protetor", dose_min:2.5, dose_max:3, unidade:"kg", por:"hectare", proporcao_por_litro:3, unidade_proporcao:"g", intervalo_reaplicacao:14, obs:"associar desbaste de ramos internos e poda para ventilacao" }
  ],
  bicho: [
    { nome:"Thiamethoxam 250WG", tipo:"inseticida", dose_min:0.1, dose_max:0.2, unidade:"kg", por:"hectare", proporcao_por_litro:0.1, unidade_proporcao:"g", intervalo_reaplicacao:30 }
  ],
  acaro: [
    { nome:"Abamectina 18EC", tipo:"acaricida", dose_min:0.5, dose_max:0.75, unidade:"L", por:"hectare", proporcao_por_litro:0.5, unidade_proporcao:"mL", intervalo_reaplicacao:21 }
  ],
  cochonilha: [
    { nome:"Imidacloprido 700WG", tipo:"inseticida", dose_min:0.3, dose_max:0.5, unidade:"kg", por:"hectare", proporcao_por_litro:0.4, unidade_proporcao:"g", intervalo_reaplicacao:30 }
  ],
  broca: [
    // CLORPIRIFOS REMOVIDO 07/09/2026 (auditoria pre-lancamento). Motivos:
    //  1. Banido para uso agricola na Uniao Europeia, nos EUA e na Argentina
    //     por neurotoxicidade no desenvolvimento. No Brasil ainda tem registro,
    //     mas esta na fila de reavaliacao da Anvisa por esse mesmo motivo.
    //  2. Cafe brasileiro e de exportacao. O limite de residuo europeu para
    //     clorpirifos foi reduzido ao limite de deteccao — residuo detectavel
    //     reprova o lote. Recomendar isso para BROCA, que so e diagnosticada
    //     com o fruto ja formado, e recomendar bem perto da colheita.
    //  3. A monografia da Anvisa manteve apenas as modalidades tratorizada,
    //     pivo central e aerea com GPS. O publico deste app pulveriza com
    //     costal de 20 L — a propria calculadora de calda do app assume isso.
    //     Ou seja, estavamos indicando um produto numa modalidade que nem
    //     consta como mantida para ele.
    // Preferimos deixar a broca SEM produto quimico sugerido a sugerir um
    // errado: o app passa a orientar o manejo que funciona e nao depende de
    // registro (colheita bem feita e repasse eliminam o inoculo do ano
    // seguinte), e manda confirmar o quimico com agronomo. Quando um
    // substituto for validado com bula e carencia conferidas no AGROFIT,
    // basta acrescentar aqui.
  ]
};

// Preenche d.fungicidas a partir da tabela acima, ignorando o que o modelo
// tenha mandado nesse campo. Diagnosticos sem entrada na tabela (deficiencias
// nutricionais, causas abioticas, amarelinho, mancha_anular, saudavel,
// fruto_*) ficam com [] — que era exatamente o que o prompt ja mandava, agora
// garantido em codigo em vez de depender do modelo lembrar da regra.
function injetarProdutos(d) {
  if(!d || !d.diagnostico) return d;
  var lista = PRODUTOS_POR_DIAGNOSTICO[d.diagnostico];
  if(!lista){ d.fungicidas = []; return d; }
  d.fungicidas = lista.map(function(p){
    var copia = {};
    for(var k in p){ if(Object.prototype.hasOwnProperty.call(p,k)) copia[k]=p[k]; }
    copia.nome_comercial = null; // nunca marca — ver motivo 2 no comentario acima
    return copia;
  });
  return d;
}

function injetarProdutosNoResultado(resultado) {
  if(!resultado || !resultado.diagnosticos) return resultado;
  resultado.diagnosticos.forEach(injetarProdutos);
  return resultado;
}

// ── TRAVA DETERMINISTICA #0: normalizacao do nome do diagnostico ─
// Criada em 12/08/2026 depois de aparecer no teste comparativo Plus vs Flash:
// na mesma bateria de 5 fotos o modelo devolveu "magnesio" em duas e
// "deficiencia_magnesio" em outra, para o mesmo achado. O prompt pede
// "nome_exato", mas nao lista quais nomes existem — os nomes so aparecem
// espalhados nas descricoes das doencas, o que basta para um modelo grande e
// nao basta para um menor, que tende a "melhorar" o nome por conta propria.
//
// Por que isso e grave e nao cosmetico: o campo "diagnostico" e usado como
// CHAVE em varios pontos do servidor, e todos degradam em SILENCIO quando a
// chave nao existe:
//   - CATEGORIA_DIAGNOSTICO[d.diagnostico] -> cai no fallback generico, e a
//     IA da calculadora deixa de saber se e fungica, bacteriana ou praga;
//   - REFERENCIAS_VISUAIS[d.diagnostico] -> a foto de referencia some do card;
//   - corrigirFerrugemSemConfirmacao e garantirAvisoFerrugem comparam
//     d.diagnostico !== "ferrugem" -> um nome variante tipo
//     "ferrugem_do_cafeeiro" PULA as duas travas de seguranca da ferrugem,
//     que sao justamente as que existem porque o prompt sozinho nao segurou.
// Nenhum desses casos gera erro: o produtor recebe um card empobrecido ou sem
// a correcao, e ninguem fica sabendo. Por isso a normalizacao vira a primeira
// etapa do pipeline, ANTES das outras travas.
var DIAGNOSTICOS_VALIDOS = [
  "ferrugem","cercosporiose","ascochyta","antracnose","phoma","aureolada",
  "amarelinho","mancha_anular","mancha_manteigosa","corynespora","koleroga",
  "bicho","acaro","cochonilha","broca",
  "nitrogenio","fosforo","magnesio","potassio","ferro","calcio","boro","zinco",
  // causas abioticas (secao "CAUSAS ABIOTICAS" do prompt-diagnostico.txt,
  // linhas 61-68) — faltavam aqui ate 12/08/2026. Ate essa correcao, essas 6
  // categorias eram 100% validas e usadas em producao mas minha normalizacao
  // as marcava como "NOME DESCONHECIDO" no log toda vez que apareciam —
  // alarme falso meu, no meu proprio codigo, nao erro do modelo.
  "vento_frio","geada_frio","escaldadura","fitotoxicidade","estresse_hidrico","dano_mecanico",
  // ESTADOS/PROBLEMAS DE FRUTO — faltavam aqui ate 30/08/2026. Estao definidos
  // na secao FRUTOS do prompt-diagnostico.txt e ja tinham emoji, nome e
  // categoria no frontend, mas nao constavam nesta lista: o mesmo alarme falso
  // que aconteceu com as causas abioticas em 12/08 se repetiu com os frutos.
  "fruto_verde","fruto_maduro","fruto_passado","antracnose_fruto",
  "saudavel"
];
// prefixos/sufixos que o modelo costuma acrescentar por conta propria.
// Atencao: so sao removidos se o que sobrar for um nome valido — por isso
// "mancha_" nao quebra "mancha_anular" nem "mancha_manteigosa".
var AFIXOS_DIAGNOSTICO = [
  "deficiencia_de_","deficiencia_","carencia_de_","carencia_","falta_de_",
  "doenca_","praga_","mancha_de_","mancha_","podridao_","seca_de_"
];
var ALIASES_DIAGNOSTICO = {
  "ferrugem_do_cafeeiro":"ferrugem","ferrugem_alaranjada":"ferrugem","hemileia_vastatrix":"ferrugem",
  "cercospora":"cercosporiose","olho_pardo":"cercosporiose","mancha_de_olho_pardo":"cercosporiose",
  "mancha_aureolada":"aureolada","pseudomonas":"aureolada",
  "bicho_mineiro":"bicho","minador":"bicho",
  "acaro_vermelho":"acaro","acaro_da_ferrugem":"acaro",
  "broca_do_cafe":"broca","broca_do_cafeeiro":"broca",
  "cochonilha_branca":"cochonilha",
  "mancha_de_phoma":"phoma","phoma_ascochyta":"phoma",
  "mal_das_folhas":"koleroga","koleroga_ou_mal_das_teias":"koleroga",
  "leprose":"mancha_anular","coffee_ringspot":"mancha_anular",
  "mancha_alvo":"corynespora","mancha_de_alvo":"corynespora",
  // "magna_manteigosa": nao e prefixo, e erro de digitacao do proprio modelo
  // (confirmado em teste real do qwen3.7-flash em 12/08/2026 — nao seria
  // pego pelo strip de afixos porque "magna" nao e um afixo conhecido).
  "magna_manteigosa":"mancha_manteigosa"
};
function normalizarNomesDiagnostico(resultado, silencioso) {
  if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length) return resultado;
  resultado.diagnosticos.forEach(function(d){
    if(!d||!d.diagnostico) return;
    var original = String(d.diagnostico);
    // minusculas, sem acento, espacos/hifens viram underscore, sem underscore duplicado
    var nome = original.toLowerCase().trim()
      .normalize("NFD").replace(/[\u0300-\u036f]/g,"")
      .replace(/[\s\-]+/g,"_").replace(/_+/g,"_").replace(/^_|_$/g,"");
    if(DIAGNOSTICOS_VALIDOS.indexOf(nome) !== -1) { d.diagnostico = nome; return; }
    if(ALIASES_DIAGNOSTICO[nome]) {
      if(!silencioso) console.warn("NOME DIAGNOSTICO via alias:", original, "->", ALIASES_DIAGNOSTICO[nome]);
      d.diagnostico = ALIASES_DIAGNOSTICO[nome]; return;
    }
    for(var i=0;i<AFIXOS_DIAGNOSTICO.length;i++){
      var afixo = AFIXOS_DIAGNOSTICO[i];
      if(nome.indexOf(afixo) === 0){
        var semAfixo = nome.slice(afixo.length);
        if(DIAGNOSTICOS_VALIDOS.indexOf(semAfixo) !== -1){
          if(!silencioso) console.warn("NOME DIAGNOSTICO normalizado:", original, "->", semAfixo);
          d.diagnostico = semAfixo; return;
        }
      }
    }
    // nao reconhecido: mantem o que veio (nao destroi informacao) mas registra,
    // porque cada ocorrencia aqui e um card que vai sair empobrecido em producao.
    if(!silencioso) console.warn("NOME DIAGNOSTICO DESCONHECIDO (nao normalizado):", original);
    d.diagnostico = nome;
  });
  return resultado;
}

// uma instrucao de texto mesmo bem escrita, isso aqui garante 100% das vezes.
var AVISO_FACE_BAIXO = "Fotografe a face de baixo (inferior) desta folha para confirmar. ";
function garantirAvisoFerrugem(resultado) {
  if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length) return resultado;
  resultado.diagnosticos.forEach(function(d){
    if(d&&d.diagnostico==="ferrugem"&&d.confianca==="baixa"){
      var acaoAtual=(d.acao||"");
      var jaTemAviso=/face\s*(de\s*)?baixo|face\s*inferior/i.test(acaoAtual);
      if(!jaTemAviso) d.acao=AVISO_FACE_BAIXO+acaoAtual;
    }
  });
  return resultado;
}

// Trava determinística #2 (mesma logica da acima, para o caso mais grave):
// o LLM tem mostrado tendencia a diagnosticar ferrugem so pela cor alaranjada
// do ponto central, mesmo com o prompt proibindo isso explicitamente (testado
// em 28/07/2026, regra de prompt nao foi suficiente em 2 tentativas). Essa
// funcao intercepta e corrige programaticamente: se o diagnostico for
// "ferrugem" e o texto descritivo indicar que a face inferior nao foi
// confirmada (ou seja, nao ha confirmacao real de po/esporulacao), troca
// automaticamente para "mancha_manteigosa", movendo a suspeita de ferrugem
// para o campo diagnostico_diferencial. Nao depende do modelo obedecer nada.
var PRODUTOS_MANCHA_MANTEIGOSA = [
  { nome:"Azoxistrobina+Difenoconazol 325SC", nome_comercial:"", tipo:"sistemico", dose_min:0.3, dose_max:0.4, unidade:"L", por:"hectare", proporcao_por_litro:0.3, unidade_proporcao:"mL", intervalo_reaplicacao:14, carencia_dias:7 },
  { nome:"Oxicloreto Cobre 840WP", nome_comercial:"", tipo:"protetor", dose_min:2, dose_max:2.5, unidade:"kg", por:"hectare", proporcao_por_litro:2.5, unidade_proporcao:"g", intervalo_reaplicacao:14, carencia_dias:7 }
];
// ── TRAVA DETERMINISTICA: CORYNESPORA EM REGIAO DE ARABICA ───────
// CASO REAL 28/08/2026: a MESMA foto (folha de Mogiana) foi analisada 5
// vezes seguidas e retornou corynespora em 2 delas e cercosporiose em 3.
// O prompt JA tem a regra de raridade por especie (corynespora nao foi
// constatada em Coffea arabica segundo a Fundacao Procafe; so diagnosticar
// se os aneis concentricos forem EXTREMAMENTE nitidos), mas o modelo a
// violou: deu corynespora com confianca 'media' e ainda escreveu no proprio
// diagnostico_diferencial que "a distincao visual pode ser sutil se os aneis
// nao estiverem perfeitamente definidos" — ou seja, admitiu a duvida e
// mesmo assim escolheu a hipotese que a regra manda evitar na duvida.
//
// Reforcar o texto do prompt tem retorno decrescente (ja foi tentado com a
// ferrugem em 28/07 — o modelo encontra novas formas de escapar). Esta trava
// segue o mesmo padrao de corrigirFerrugemSemConfirmacao(): decide no
// servidor, de forma deterministica, em vez de confiar na obediencia do
// modelo.
//
// POR QUE IMPORTA: os dois diagnosticos levam a produtos DIFERENTES
// (corynespora -> Azoxistrobina+Difenoconazol; cercosporiose -> Oxicloreto
// + Tebuconazol), entao a alternancia faz o produtor comprar defensivo
// diferente para a mesma folha. E um agronomo que veja "corynespora" num
// arabica de Mogiana desconfia do app inteiro, porque isso nao e descrito
// na literatura para essa especie.
//
// Regioes onde a especie predominante e Coffea arabica (mesma fonte da
// tabela de buildContextoRegional). Rondonia (conilon) e Espirito Santo
// (misto conilon/arabica) ficam DE FORA de proposito: la a corynespora e
// bem documentada e o diagnostico deve passar normalmente.
var REGIOES_ARABICA = [
  "Cerrado Mineiro","Sul de Minas","Mogiana","Matas de Minas",
  "Chapada Diamantina","Planalto da Bahia","Norte do Parana","Alta Paulista"
];

function corrigirCorynesporaEmArabica(resultado, regiao, especieEscolhida) {
  if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length) return resultado;
  // Sem regiao informada nao ha como saber a especie — nao mexe.
  // A trava vale para ARABICA. Quem manda e a escolha do produtor: se ele
  // marcou conilon, corynespora e diagnostico legitimo e nao convertemos,
  // mesmo que a regiao do GPS seja tipicamente de arabica (ele pode ter um
  // talhao de conilon fora da area classica). Sem escolha explicita, cai na
  // inferencia por regiao.
  var especie = especieDaRegiao(regiao, especieEscolhida);
  if(especie === "conilon") return resultado;
  if(especie !== "arabica"){
    if(!regiao || REGIOES_ARABICA.indexOf(normalizarRegiao(regiao)) === -1) return resultado;
  }

  resultado.diagnosticos.forEach(function(d){
    if(!d||d.diagnostico!=="corynespora") return;
    // EXCECAO DE CONFIANCA 'ALTA' REMOVIDA EM 05/09/2026.
    // Ela existia porque o prompt previa "aneis concentricos EXTREMAMENTE
    // nitidos" como excecao. Na pratica virou a porta de escape: o modelo
    // passou a declarar confianca 'alta' e escrever no diferencial "embora
    // seja raridade em arabica na Mogiana, o sinal visual e inequivoco" —
    // usando a propria excecao como justificativa. Caso real em 05/09.
    //
    // A literatura da Fundacao Procafe nao diz que corynespora e RARA em
    // Coffea arabica: diz que NAO FOI CONSTATADA. Afirmar por foto de
    // celular algo que a fitopatologia nao registra na especie nao se
    // sustenta, por mais nitido que o padrao pareca.
    //
    // O custo do erro tambem e assimetrico: converter e ter sido corynespora
    // muda pouco (o controle e fungicida de mancha foliar nos dois casos),
    // mas NAO converter e cravar corynespora num arabica destroi a
    // credibilidade do app diante de qualquer agronomo.

    var hipoteseDescartada = "Corynespora (mancha-alvo) tambem foi considerada pelo padrao de lesao, mas nao ha registro tecnico dessa doenca em Coffea arabica, especie predominante nesta regiao — e os aneis concentricos nao estavam nitidos o suficiente para sustentar a excecao. "+(d.diagnostico_diferencial||"");
    console.warn("TRAVA corynespora->cercosporiose (regiao de arabica: "+regiao+", confianca era: "+d.confianca+")");
    d.diagnostico="cercosporiose";
    d.diagnostico_diferencial=hipoteseDescartada.trim();
    // Confianca 'alta' cai para 'media': a certeza que o modelo declarou
    // era sobre CORYNESPORA, nao sobre cercosporiose. Herdar 'alta' seria
    // transferir para a nova hipotese uma seguranca que ninguem afirmou.
    if(d.confianca==="alta") d.confianca="media";
    // Os fungicidas sao injetados depois desta funcao no pipeline
    // (injetarProdutosNoResultado), entao o produto certo de cercosporiose
    // entra sozinho — nao precisa setar aqui como a trava da ferrugem faz.
  });
  return resultado;
}

// Recebe a especie porque em CONILON a leitura muda: clones de resistencia
// intermediaria expressam ferrugem como mancha clorotica com POUCA ou
// NENHUMA esporulacao visivel (fonte: Incaper, livro Cafe Conilon). A
// conversao para mancha_manteigosa continua — em conilon a manteigosa e
// comum (10-15% das lavouras), entao ela segue sendo a hipotese mais
// provavel diante de mancha sem po. Mas o texto passa a avisar que ferrugem
// em clone resistente nao pode ser descartada so pela ausencia de po, porque
// ferrugem ja causou perdas de ate 47% em conilon no Espirito Santo.
// ── TRAVA DETERMINISTICA: CERCOSPORIOSE x AUREOLADA (campo centro_claro) ──
// CASO REAL 07/09/2026: a MESMA foto foi analisada duas vezes, em aparelhos
// diferentes (iOS e Android testador), poucos segundos de diferenca. Uma
// chamada deu "aureolada", a outra "cercosporiose" — para a MESMA lesao. O
// prompt ja tinha o criterio certo (centro branco-acinzentado = cercosporiose;
// mancha uniforme sem centro claro = aureolada), mas texto livre nao garante
// que o modelo pese esse criterio do mesmo jeito em duas chamadas — a mesma
// instabilidade de amostragem ja vista com corynespora antes da trava daquela.
//
// A diferenca pratica entre as duas NAO e cosmetica: aureolada e bacteriana
// (fungicida sistemico nao funciona nela; ver categoria em CATEGORIA_DIAGNOSTICO),
// cercosporiose e fungica. Alternar entre as duas troca a classe de produto
// que o produtor deveria comprar.
//
// Igual a ferrugem: fonte de verdade e o campo estruturado centro_claro_confirmado,
// nao o texto livre — texto e mais facil do modelo contornar sem perceber.
// ── AVISO DE CARENCIA (intervalo de seguranca) ───────────────────
// CRIADO 07/09/2026 na auditoria pre-lancamento. Lacuna encontrada: dos 20
// produtos da tabela, apenas 1 tinha o campo carencia_dias, e o app NUNCA
// mostrava carencia ao produtor em lugar nenhum. O app dizia qual produto
// aplicar, a dose, e de quantos em quantos dias repetir — e nao dizia quantos
// dias antes da colheita precisa parar.
//
// Por que isso e serio num app de cafe especificamente:
//   1. Varios diagnosticos so existem com a lavoura JA carregada de fruto
//      (broca, antracnose_fruto, cercosporiose de fruto). Ou seja, o app fala
//      justamente com quem esta perto da colheita.
//   2. Cafe brasileiro e majoritariamente de exportacao, e residuo acima do
//      LMR do comprador rejeita o lote inteiro. O prejuizo nao e o custo da
//      aplicacao: e a saca.
//   3. Respeitar carencia e obrigacao legal de bula, nao recomendacao.
//
// Por que o aviso e generico e nao um numero por produto: a carencia varia por
// marca comercial e por cultura dentro do mesmo ingrediente ativo. Preencher
// um numero por ingrediente sem conferir bula a bula no AGROFIT seria repetir
// o erro que esta auditoria veio corrigir — dar precisao que nao existe. O
// numero exato entra depois, conferido com agronomo, no campo carencia_dias.
//
// Vai no campo 'acao' de proposito: e o unico lugar que aparece no app sem
// depender de deploy novo do frontend chegar no aparelho do produtor.
var AVISO_CARENCIA = "Antes de aplicar, confira a CARÊNCIA na bula (quantos dias antes da colheita você precisa parar). Se a lavoura já está com fruto, isso decide se pode aplicar agora: produto aplicado dentro da carência deixa resíduo no café e pode reprovar o lote na venda.";

// ── TRAVA: CLOROSE INTERNERVAL NAO PODE SUMIR ────────────────────
// CRIADA 07/09/2026 apos teste de campo. Caso real: folha com duas lesoes de
// cercosporiose E clorose internerval evidente (nervuras verdes sobre limbo
// amarelado, bem mais clara que as folhas vizinhas na mesma foto). O produtor
// confirmou cercosporiose + magnesio. O app listou so a cercosporiose.
//
// Primeiro tentei resolver com texto no prompt — uma instrucao mandando olhar
// a folha duas vezes, lesoes e cor de fundo separadamente. Nao adiantou: a
// analise seguinte repetiu a omissao. E o mesmo padrao ja visto neste projeto:
// quando o criterio e objetivo, texto sozinho no prompt nao segura; so trava
// deterministica no servidor segura.
//
// Entao o prompt passou a devolver cor_fundo_limbo como campo obrigatorio,
// avaliado separadamente dos diagnosticos, e a decisao veio para ca. A pressao
// do prompt por "prefira uma lista menor" existe para barrar achado
// especulativo, e estava barrando um achado evidente — lista menor nunca foi
// para esconder deficiencia, que afeta a planta inteira e nao so a folha
// fotografada.
function garantirCloroseInternerval(resultado) {
  if(!resultado || !resultado.diagnosticos) return resultado;
  if(resultado.cor_fundo_limbo !== "clorose_internerval") return resultado;
  var jaTem = resultado.diagnosticos.some(function(d){
    return d && (d.diagnostico==="magnesio" || d.diagnostico==="ferro" || d.diagnostico==="manganes" || d.diagnostico==="zinco");
  });
  if(jaTem) return resultado;
  resultado.diagnosticos.push({
    diagnostico: "magnesio",
    estagio: 2,
    confianca: "media",
    visto: "O limbo da folha esta amarelado com as nervuras nitidamente mais verdes, formando um desenho de rede. Esse padrao e clorose internerval e foi avaliado separadamente das manchas.",
    diagnostico_diferencial: "Clorose internerval com nervuras verdes aponta para magnesio, que e o caso mais comum no cafeeiro. Ferro e manganes dao padrao parecido, mas costumam comecar pelas folhas NOVAS do ponteiro, enquanto magnesio comeca pelas folhas VELHAS da base do ramo. Repare em que parte da planta o amarelado esta para confirmar.",
    acao: "Alem do tratamento da mancha, corrija o magnesio: sulfato de magnesio via foliar da resposta rapida, e se o solo estiver acido use calcario DOLOMITICO na calagem, que fornece magnesio junto com a correcao. Confirme com analise de solo antes de definir a quantidade.",
    fungicidas: []
  });
  return resultado;
}

function avisarCarencia(resultado) {
  if(!resultado || !resultado.diagnosticos) return resultado;
  resultado.diagnosticos.forEach(function(d){
    if(!d || !d.fungicidas || !d.fungicidas.length) return;   // sem quimico, sem carencia
    if(/CAR[EÊ]NCIA/i.test(d.acao||"")) return;               // ja avisado (com ou sem acento)
    d.acao = (d.acao ? d.acao.trim() + " " : "") + AVISO_CARENCIA;
  });
  return resultado;
}

function corrigirCercosporioseSemCentroClaro(resultado) {
  if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length) return resultado;
  resultado.diagnosticos.forEach(function(d){
    if(!d) return;
    var campoPresente = d.centro_claro_confirmado===true || d.centro_claro_confirmado===false;
    if(!campoPresente) {
      // CORRIGIDO 07/09/2026 (auditoria). Antes esta trava simplesmente
      // desistia quando o campo vinha ausente — ou seja, o modelo escapava
      // dela so por OMITIR centro_claro_confirmado, e a cercosporiose passava
      // com fungicida sistemico e confianca alta. A trava irma da ferrugem ja
      // tinha rede de seguranca para esse caso; esta nao tinha.
      // Nao viramos o diagnostico sem evidencia: rebaixamos a confianca e
      // registramos a hipotese concorrente, que e o que a ausencia do traco
      // decisivo autoriza. Recomendar sistemico para aureolada (bacteria) nao
      // tem efeito nenhum, entao o produtor precisa saber que a duvida existe.
      if(d.diagnostico==="cercosporiose" && d.confianca==="alta"){
        d.confianca="media";
        d.diagnostico_diferencial="Aureolada (bacteriana) também entra na dúvida: o centro branco-acinzentado, que é o traço decisivo da cercosporiose, não foi confirmado nesta foto. Se a mancha for parda uniforme sem centro claro, fungicida sistêmico não resolve. "+(d.diagnostico_diferencial||"");
      }
      delete d.centro_claro_confirmado; return;
    }

    // REDESENHADA 07/09/2026 apos teste de campo. A versao anterior tratava
    // "sem centro branco" como PROVA de aureolada e convertia. Isso derrubou
    // uma cercosporiose real, confirmada pelo produtor: as lesoes eram iniciais
    // e ainda nao tinham formado o centro claro — situacao que o proprio prompt
    // preve na "forma atipica". Eu tinha usado a ausencia do traco de UMA
    // doenca como evidencia da OUTRA, que e um erro de logica: falta de prova
    // de A nao e prova de B.
    // Agora a conversao exige o traco POSITIVO da aureolada (halo largo e
    // difuso, lesao irregular tipo respingo, varias espalhadas). Sem ele, a
    // cercosporiose fica de pe — so perde a confianca alta, porque sem o centro
    // branco ela realmente nao esta confirmada.
    // O custo do erro tambem e assimetrico e pesa para este lado: a dose de
    // cobre da aureolada e 4-4,5 kg/ha contra 2-2,5 da cercosporiose, entao
    // converter errado faz o produtor aplicar quase o dobro de cobre.
    var haloLargo = d.halo_largo_confirmado === true;
    if(d.diagnostico==="cercosporiose" && d.centro_claro_confirmado===false && !haloLargo){
      // Sem centro branco E sem halo largo: continua cercosporiose (forma
      // inicial/atipica), mas nao pode ostentar confianca alta.
      if(d.confianca==="alta") d.confianca="media";
      d.diagnostico_diferencial="O centro branco-acinzentado clássico da cercosporiose não está confirmado nesta foto, o que é comum em lesão inicial. Aureolada (bacteriana) foi considerada e descartada porque o halo destas lesões não é largo e difuso como o dela. Se surgirem manchas com halo amarelo bem largo e formato de respingo no talhão, refaça a análise.";
      delete d.centro_claro_confirmado; delete d.halo_largo_confirmado; return;
    }
    if(d.diagnostico==="cercosporiose" && d.centro_claro_confirmado===false && haloLargo){
      // Sem o traco decisivo da cercosporiose: pelo prompt, isso e aureolada.
      // CORRIGIDO 07/09/2026 apos teste de campo. Antes esta linha CONCATENAVA
      // o diagnostico_diferencial que o modelo tinha escrito — texto redigido
      // quando ele ainda achava que era cercosporiose. Resultado na tela do
      // produtor: o card dizia AUREOLADA (bacteriana) e o texto logo abaixo
      // terminava dizendo que "o formato favorece a hipotese fungica". Duas
      // conclusoes opostas no mesmo cartao, e a errada por ultimo, que e a que
      // fica na cabeca de quem le. Agora a trava SUBSTITUI o raciocinio velho.
      d.diagnostico_diferencial="Cercosporiose também foi considerada pelo padrão geral da lesão, mas o centro branco-acinzentado — traço decisivo dela — não foi confirmado nesta foto. Por isso o app trata como aureolada, que é bacteriana: se estiver errado e for cercosporiose, o cobre indicado também ajuda; já o contrário não vale, porque fungicida sistêmico não tem efeito nenhum em bactéria. Se aparecer centro claro nítido em outras manchas do talhão, refaça a análise.";
      // (o raciocinio anterior do modelo e descartado de proposito)
      d.diagnostico="aureolada";
      if(d.confianca==="alta") d.confianca="media";
      // injetarProdutosNoResultado() ja rodou ANTES desta trava no pipeline
      // (mesma ordem usada pela trava da ferrugem), entao os produtos que
      // estao em d.fungicidas agora sao os de CERCOSPORIOSE. Precisamos
      // reinjetar para o novo diagnostico ("aureolada"), senao o produtor
      // veria produto de fungo com o diagnostico de bacteria.
      injetarProdutos(d);
    } else if(d.diagnostico==="aureolada" && d.centro_claro_confirmado===true){
      // Caminho inverso, mais raro: modelo disse aureolada mas confirmou o
      // centro claro que so cercosporiose tem — corrige na outra direcao.
      d.diagnostico_diferencial="Aureolada também foi considerada, mas a mancha tem centro branco-acinzentado confirmado, que é o traço decisivo da cercosporiose. "+(d.diagnostico_diferencial||"");
      d.diagnostico="cercosporiose";
      if(d.confianca==="alta") d.confianca="media";
      injetarProdutos(d);
    }
    delete d.centro_claro_confirmado; delete d.halo_largo_confirmado; // campos internos, nao devem vazar pro app
  });
  return resultado;
}

function corrigirFerrugemSemConfirmacao(resultado, especie) {
  if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length) return resultado;
  resultado.diagnosticos.forEach(function(d){
    if(!d||d.diagnostico!=="ferrugem") return;
    // Fonte primaria: campo estruturado que o modelo e obrigado a preencher
    // (muito mais confiavel que tentar detectar "nao confirmado" em texto
    // livre — testado em 28/07/2026, o modelo encontra frases novas pra
    // escapar do regex a cada tentativa, ex: "vista por transparencia").
    var campoPresente = d.po_esporulacao_confirmado === true || d.po_esporulacao_confirmado === false;
    var confirmadoPeloCampo = campoPresente ? d.po_esporulacao_confirmado===true : null;
    var texto=((d.visto||"")+" "+(d.diagnostico_diferencial||"")+" "+(d.acao||"")).toLowerCase();
    var semConfirmacaoTexto = /face inferior (n[aã]o|nao)|n[aã]o (est[aá]|foi|permite) .*(vis[ií]vel|confirmar).*inferior|sem confirma|n[aã]o (e|é) confirmad|confirma[cç][aã]o definitiva|sugere esporula[cç][aã]o|n[aã]o confirmada visualmente|vista por transpar[eê]ncia|ausência de visualiza[cç][aã]o da face inferior/i.test(texto);
    var comConfirmacaoTexto = /p[oó] (alaranjado )?(confirmado|vis[ií]vel na face inferior|que suja)|esporula[cç][aã]o confirmada|pustulas? vis[ií]ve(l|is) na face inferior/i.test(texto);
    // Decisao: se o campo estruturado veio preenchido, ele manda. Se nao veio
    // (modelo antigo/esqueceu), cai pro regex como rede de seguranca.
    var deveCorrigir = campoPresente ? (confirmadoPeloCampo===false) : (semConfirmacaoTexto && !comConfirmacaoTexto);
    if(deveCorrigir){
      var suspeitaFerrugem = "Suspeita de ferrugem tambem considerada (ponto central com coloracao alaranjada), mas sem confirmacao de po/esporulacao na face inferior — fotografe a face de baixo desta folha para descartar ou confirmar ferrugem antes de decidir o tratamento. "+(d.diagnostico_diferencial||"");
      if(especie==="conilon"){
        suspeitaFerrugem += " Atencao: em conilon, clones de resistencia intermediaria podem expressar ferrugem apenas como mancha clorotica com pouca ou nenhuma esporulacao — vale conferir a face inferior de outras folhas do mesmo ramo antes de descartar ferrugem.";
      }
      d.diagnostico="mancha_manteigosa";
      if(d.confianca==="alta") d.confianca="media";
      d.diagnostico_diferencial=suspeitaFerrugem.trim();
      d.acao="Fotografe a face de baixo (inferior) desta folha para descartar ferrugem antes de tratar. "+AVISO_FACE_BAIXO+"Se não houver pó alaranjado que suja o dedo, trate como mancha manteigosa: "+(d.acao||"aplicar fungicida sistêmico + protetor.");
      d.fungicidas=PRODUTOS_MANCHA_MANTEIGOSA;
    }
    delete d.po_esporulacao_confirmado; // campo interno, nao deve vazar pro app
  });
  return resultado;
}

// Trava determinística #3: corta achados secundarios de confianca 'baixa'
// quando ja existe outro diagnostico de confianca media/alta no mesmo
// resultado — reduz ruido (ex: pontinhos ambiguos na folha classificados
// como mancha_manteigosa so por estarem la, ao lado de um diagnostico
// principal solido). Mantem um achado de baixa confianca se ele for o
// UNICO da foto, porque nesse caso um alerta incerto ainda tem valor
// (melhor avisar "fique de olho" do que nao dizer nada).
function focarNoPrincipal(resultado) {
  if(!resultado||!resultado.diagnosticos||resultado.diagnosticos.length<=1) return resultado;
  var temConfiavel = resultado.diagnosticos.some(function(d){ return d && d.confianca!=="baixa"; });
  if(!temConfiavel) return resultado; // todos incertos — mantem todos, e a unica info que temos
  resultado.diagnosticos = resultado.diagnosticos.filter(function(d){ return d && d.confianca!=="baixa"; });
  if(resultado.diagnosticos.length===0){
    resultado.diagnosticos=[{diagnostico:"saudavel",estagio:1,confianca:"baixa",visto:"",acao:"Não foi possível identificar um problema com confiança. Tente uma foto mais próxima e com boa luz.",fungicidas:[]}];
  }
  return resultado;
}

// ── GALERIA DE REFERENCIA VISUAL ────────────────────────────────
// Fotos proprias (nao buscadas na web a cada analise — sem custo extra, sem
// risco de direito autoral, sem atraso). Hospedar em:
// https://doutor-cafe-app.vercel.app/referencias/<chave>.jpg
// Basta subir os arquivos com esses nomes exatos na pasta /public/referencias
// do projeto Vercel (doutor-cafe-app) — nao precisa mexer em codigo depois.
// Preencher 1 foto boa e representativa por chave (a legenda pode citar o
// estagio/traço mostrado na foto escolhida).
var BASE_REFERENCIAS = "https://doutor-cafe-app.vercel.app/referencias/";
var REFERENCIAS_VISUAIS = {
  // doencas fungicas
  "ferrugem":          { arquivo:"ferrugem.jpg",          legenda:"Ferrugem: pústulas/pó alaranjado na face de baixo da folha" },
  "cercosporiose":      { arquivo:"cercosporiose.jpg",      legenda:"Cercosporiose: mancha circular com centro branco-acinzentado e halo amarelo fino" },
  "ascochyta":          { arquivo:"ascochyta.jpg",          legenda:"Ascochyta: mancha arredondada marrom-clara com anéis concêntricos" },
  "antracnose":         { arquivo:"antracnose.jpg",         legenda:"Antracnose: lesão afundada preta de bordas irregulares" },
  "phoma":              { arquivo:"phoma.jpg",              legenda:"Phoma: mancha escura pela borda da folha nova, causando encurvamento" },
  "aureolada":          { arquivo:"aureolada.jpg",          legenda:"Aureolada (bacteriana): mancha parda com halo amarelo grande, seca ramos" },
  "mancha_manteigosa":  { arquivo:"mancha_manteigosa.jpg",  legenda:"Mancha manteigosa: lesão encharcada e oleosa" },
  "corynespora":        { arquivo:"corynespora.jpg",        legenda:"Corynespora (mancha-alvo): anéis concêntricos com centro escuro" },
  "koleroga":           { arquivo:"koleroga.jpg",           legenda:"Koleroga: folhas caídas presas por fios de micélio" },
  "amarelinho":         { arquivo:"amarelinho.jpg",         legenda:"Amarelinho (Xylella): ramos com entrenós curtos e declínio geral do vigor" },
  "mancha_anular":      { arquivo:"mancha_anular.jpg",      legenda:"Mancha-anular (leprose): manchas em formato de anel na folha e no fruto" },
  // pragas
  "bicho":              { arquivo:"bicho_mineiro.jpg",      legenda:"Bicho-mineiro: trilhas serpentinas castanhas dentro da folha" },
  "acaro":              { arquivo:"acaro.jpg",              legenda:"Ácaro: folha bronzeada/acinzentada opaca" },
  "cochonilha":         { arquivo:"cochonilha.jpg",         legenda:"Cochonilha: massas brancas algodonosas nos ramos" },
  "broca":              { arquivo:"broca.jpg",              legenda:"Broca: furo circular pequeno no fruto" },
  // deficiencias nutricionais
  "nitrogenio":         { arquivo:"deficiencia_nitrogenio.jpg", legenda:"Deficiência de Nitrogênio: folha toda amarela uniforme (folhas velhas)" },
  "fosforo":            { arquivo:"deficiencia_fosforo.jpg",    legenda:"Deficiência de Fósforo: tom avermelhado/arroxeado em folhas velhas" },
  "magnesio":           { arquivo:"deficiencia_magnesio.jpg",   legenda:"Deficiência de Magnésio: nervuras verdes com tecido amarelo entre elas" },
  "potassio":           { arquivo:"deficiencia_potassio.jpg",   legenda:"Deficiência de Potássio: queima/necrose nas bordas e pontas (folhas velhas)" },
  "ferro":              { arquivo:"deficiencia_ferro.jpg",      legenda:"Deficiência de Ferro: folhas novas esbranquiçadas com nervuras verdes" },
  "calcio":             { arquivo:"deficiencia_calcio.jpg",     legenda:"Deficiência de Cálcio: amarelecimento nas bordas das folhas novas" },
  "boro":               { arquivo:"deficiencia_boro.jpg",       legenda:"Deficiência de Boro: morte da gema apical, brotação em leque, folhas retorcidas" },
  "zinco":              { arquivo:"deficiencia_zinco.jpg",      legenda:"Deficiência de Zinco: folhas novas estreitas, quebradiças e ásperas, em roseta" }
};
// So anexa a foto de referencia quando a confianca vier baixa (e' exatamente
// o cenario em que o produtor precisa de mais um jeito de conferir visualmente
// alem do texto). Confianca alta/media nao precisa — o diagnostico ja e' claro.
function anexarReferenciaVisual(resultado) {
  if(!resultado||!resultado.diagnosticos||!resultado.diagnosticos.length) return resultado;
  resultado.diagnosticos.forEach(function(d){
    if(d&&d.confianca==="baixa"){
      var ref=REFERENCIAS_VISUAIS[d.diagnostico];
      if(ref){
        d.imagem_referencia=BASE_REFERENCIAS+ref.arquivo;
        d.imagem_referencia_legenda=ref.legenda;
      }
    }
  });
  return resultado;
}

// ── BUILD PROMPT ──────────────────────────────────────────────
// Dividido em duas partes para permitir prompt caching:
// - buildPromptStatic: texto fixo (instrucoes, regras, formato JSON) que se repete
//   identico em toda chamada do mesmo tipo (foto ou video). Vai no "system" com
//   cache_control:{type:"ephemeral"} para reaproveitar via cache hit (ate 90% mais barato).
// - buildContextoRegional: texto curto e variavel por regiao/altitude, NAO cacheado,
//   enviado como bloco separado apos o bloco cacheado.
// ── ESPECIE POR REGIAO E NORMALIZACAO DO NOME ───────────────────
// BUG CORRIGIDO 05/09/2026: o app envia a regiao COM acento ("Rondonia"
// vira "Rondônia", "Espirito Santo" vira "Espírito Santo", "Norte do
// Parana" vira "Norte do Paraná"), mas todas as tabelas do servidor usam
// as chaves SEM acento. Resultado silencioso:
//   - buildContextoRegional nao achava a chave e o modelo recebia
//     "regiao cafeeira brasileira." generico — justamente em RO e ES, as
//     duas regioes de conilon;
//   - a trava de corynespora nao reconhecia "Norte do Paraná" (que E
//     arabica), entao corynespora passaria batido la.
// A comparacao agora e sempre feita sobre o nome normalizado.
function normalizarRegiao(regiao){
  if(!regiao) return "";
  return String(regiao).normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim();
}

// Especie predominante por regiao. E isto que decide quais regras o modelo
// deve aplicar: as de arabica (o padrao deste prompt) ou as de conilon.
// "mista" = a regiao tem as duas e a altitude/municipio e que definem.
var ESPECIE_POR_REGIAO = {
  "Cerrado Mineiro":"arabica", "Sul de Minas":"arabica", "Mogiana":"arabica",
  "Matas de Minas":"arabica", "Chapada Diamantina":"arabica",
  "Planalto da Bahia":"arabica", "Norte do Parana":"arabica",
  "Alta Paulista":"arabica",
  "Rondonia":"conilon", "Extremo Sul da Bahia":"conilon",
  "Espirito Santo":"mista"
};

// A escolha do produtor no app SEMPRE vence a inferencia por regiao.
// Ele sabe o que plantou; o mapa so palpita. Isso resolve os casos que a
// coordenada nao resolve: Espirito Santo (tem as duas especies), lavoura
// fora de qualquer faixa catalogada, GPS impreciso ou desligado.
function especieDaRegiao(regiao, especieEscolhida){
  if(especieEscolhida==="conilon" || especieEscolhida==="arabica") return especieEscolhida;
  return ESPECIE_POR_REGIAO[normalizarRegiao(regiao)] || "desconhecida";
}

// Frase explicita para o prompt. Sem isso a especie ficava apenas implicita
// no meio do texto do contexto regional, e o modelo tinha que inferir.
function frasePorEspecie(especie){
  if(especie==="conilon") return " ESPECIE: CONILON/ROBUSTA (Coffea canephora) — APLIQUE o bloco REGRAS DA ESPECIE CONILON/ROBUSTA do prompt.";
  if(especie==="arabica") return " ESPECIE: ARABICA (Coffea arabica) — NAO aplique as regras de conilon; valem as regras padrao deste prompt.";
  if(especie==="mista")   return " ESPECIE: REGIAO MISTA — pode ser arabica (montanha, acima de ~700m) ou conilon (areas baixas e quentes). Use a altitude informada para decidir; se nao houver altitude, NAO assuma nenhuma das duas com confianca alta e diga no campo 'visto' que a especie nao pode ser confirmada.";
  return " ESPECIE NAO IDENTIFICADA pela localizacao: trate como cafeeiro generico, NAO aplique regras especificas de conilon nem afirme especie no diagnostico.";
}

function buildContextoRegional(regiao, altitude, isVideo, especieEscolhida) {
  var contextoRegional="";
  if(regiao){
    var def={
      "Cerrado Mineiro":"solos acidos com deficiencia frequente de Calcio Magnesio e Boro. Alta incidencia de ferrugem em anos umidos. Especie predominante: Coffea arabica.",
      "Sul de Minas":"altitudes acima de 800m favorecem Phoma e Cercosporiose. Risco de deficiencia de Zinco. Especie predominante: Coffea arabica.",
      "Mogiana":"regiao quente 22-26C com risco de acaro vermelho e broca em periodos secos. Deficiencia de Potassio comum. Cercosporiose e a doenca fungica foliar mais frequente da regiao. Especie predominante: Coffea arabica.",
      "Matas de Minas":"alta umidade favorece ferrugem e bicho-mineiro. Deficiencia de Fosforo e Magnesio. Especie predominante: Coffea arabica.",
      "Chapada Diamantina":"altitude elevada favorece Phoma. Deficiencia de Nitrogenio e Boro. Especie predominante: Coffea arabica.",
      "Extremo Sul da Bahia":"regiao de CONILON (Coffea canephora, clonal) — Itamaraju e municipios vizinhos. Mancha manteigosa comum, corynespora possivel, escaldadura relevante em clones suscetiveis. Atencao a nematoide e fusariose em lavoura jovem.",
  "Planalto da Bahia":"clima seco favorece acaro vermelho. Deficiencia de Ferro em solos alcalinos. Especie predominante: Coffea arabica.",
      "Rondonia":"alta umidade favorece ferrugem (pico fevereiro a julho), cercosporiose, koleroga e mancha de corynespora (documentada em Ouro Preto d'Oeste e Nova Brasilandia d'Oeste). Mancha manteigosa e COMUM aqui. Nematoide-das-galhas e fusariose sao serios em plantas jovens. Solos acidos. Especie predominante: Coffea canephora (conilon/robusta), propagacao CLONAL.",
      "Norte do Parana":"risco de geadas maio-agosto. Risco de deficiencia de Manganes. Especie predominante: Coffea arabica.",
      "Espirito Santo":"regiao MISTA: no norte, areas baixas e quentes sao Conilon Capixaba (Coffea canephora, CLONAL — variedades clonais ja sao mais de 60% do parque cafeeiro do estado, entao clones diferentes convivem no mesmo talhao com resistencias diferentes) — la corynespora e relevante (descrita em Castelo-ES), mancha manteigosa e comum, escaldadura por sol pesa muito em alguns clones e a broca merece atencao redobrada. Colheita do conilon e mais precoce que a do arabica (variedades precoces como a Diamante Incaper 8112 colhem ja em maio). Nas montanhas do sul (Brejetuba, Iuna) predomina Coffea arabica, com ferrugem e cercosporiose. Considere a altitude e o municipio antes de assumir a especie.",
      "Alta Paulista":"clima quente e seco favorece acaro vermelho. Deficiencia de Zinco. Especie predominante: Coffea arabica."
    };
    var regiaoNorm=normalizarRegiao(regiao);
    var info=def[regiaoNorm]||"regiao cafeeira brasileira.";
    contextoRegional="CONTEXTO REGIONAL: Produtor na regiao "+regiao+". "+info;
    contextoRegional+=frasePorEspecie(especieDaRegiao(regiao, especieEscolhida));
    if(altitude){ contextoRegional+=" Altitude: "+altitude+"m."; if(altitude>900) contextoRegional+=" Altitude alta: maior risco de Phoma e Cercosporiose."; if(altitude<600) contextoRegional+=" Altitude baixa: maior risco de ferrugem acaro vermelho e broca."; }
  } else {
    // Sem regiao (GPS negado ou fora das faixas): a especie escolhida pelo
    // produtor ainda vale e continua guiando as regras.
    contextoRegional="Sem contexto regional adicional.";
    contextoRegional+=frasePorEspecie(especieDaRegiao(null, especieEscolhida));
  }
  if(isVideo) contextoRegional+="\n\nVoce recebeu multiplos frames de um video da mesma planta. Analise TODOS os frames em conjunto.";
  return contextoRegional;
}

// Prompt principal extraido para arquivo externo em 29/07/2026 — antes
// era uma string gigante concatenada dentro do codigo (36 mil caracteres),
// dificil de editar sem erro de escape de aspas. Agora fica em
// prompt-diagnostico.txt, carregado uma vez na inicializacao do servidor.
// isVideo nao e usado (o prompt e igual para foto e video) — mantido no
// parametro so para nao quebrar as chamadas existentes que passam esse argumento.
var PROMPT_DIAGNOSTICO_BASE = fs.readFileSync(__dirname + "/prompt-diagnostico.txt", "utf8");
function buildPromptStatic(isVideo) {
  return PROMPT_DIAGNOSTICO_BASE;
}

// Cache de contexto do Qwen (30/07/2026) — a DashScope suporta cache
// explicito de prompt (cache_control:{type:"ephemeral"}), igual a
// Anthropic. Como o prompt base (~9 mil tokens) e IDENTICO em toda
// chamada, e so a parte de regiao/altitude muda por usuario, separamos
// os dois: o bloco estatico (prompt base + instrucao extra, quando
// houver) fica marcado pra cache; o bloco dinamico (regiao/altitude)
// fica de fora do cache, sempre fresco. Isso deve reduzir custo e
// tempo de processamento do prompt em chamadas repetidas, sem mudar
// nada do conteudo/comportamento do diagnostico em si — so a forma
// como o texto e dividido em blocos na mensagem.
// ── CHAVE: cache explicito liga/desliga ─────────────────────────
// Colocado em 12/08/2026 investigando por que a producao levava 16-20s
// enquanto o endpoint de teste, com o MESMO modelo e MESMA foto, levava 8-11s.
//
// Hipotese (ainda NAO confirmada pelo suporte — ticket 0065ACM752 aberto):
// o marcador de cache explicito esta custando tempo sem devolver nada no
// qwen3.7-flash. Duas evidencias:
//  1) Medicao propria: o Flash devolveu cached_tokens = 0 em TODAS as
//     chamadas, inclusive repetidas com 3-5 min de intervalo (dentro do TTL
//     de 5 min). O qwen3.7-plus, no mesmo endpoint e mesmo prompt, comecava
//     a acertar cache da segunda chamada em diante (10.880 tokens).
//  2) Documentacao da Alibaba: "unlike an implicit cache, an explicit cache
//     requires explicit creation and INCURS OVERHEAD". E na tabela de precos
//     do Flash, Explicit Cache Creation ($0.038/1M) custa MAIS que input
//     normal ($0.030/1M) — criar cache e mais caro que so ler.
// Somando: toda analise de producao pedia criacao de cache, pagava o
// overhead e nunca colhia o beneficio. O endpoint de teste nao pede cache
// nenhum — e e justamente ele que roda em 8-11s.
//
// COMO USAR: com false, o prompt vai como texto simples (o cache IMPLICITO
// da Alibaba continua valendo — ele e automatico e nao depende de marcador).
// Se o suporte responder que o Flash suporta cache explicito e disser como
// fazer acertar, volte para true e meca de novo.
var USAR_CACHE_EXPLICITO = false;

function buildSystemMessageComCache(isVideo, contextoRegional, instrucaoExtra) {
  var estatico = buildPromptStatic(isVideo) + (instrucaoExtra || "");
  var blocoEstatico = { type: "text", text: estatico };
  if (USAR_CACHE_EXPLICITO) {
    blocoEstatico.cache_control = { type: "ephemeral" };
  }
  var conteudo = [ blocoEstatico ];
  if (contextoRegional) {
    conteudo.push({ type: "text", text: "\n\n" + contextoRegional });
  }
  return { role: "system", content: conteudo };
}

// ── INICIALIZAÇÃO ─────────────────────────────────────────────
initDB().then(function() {
  app.listen(process.env.PORT||8080, function() {
    console.log("🌿 Doutor Cafe API ok — porta", process.env.PORT||8080);
    // 13/10/2026: a chave do Google Play faltava no Railway e nada avisava.
    // Sem ela, toda compra pelo app Android e cobrada pelo Google, o plano
    // nao ativa e, sem confirmacao em 3 dias, o Google devolve o dinheiro.
    if (!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) {
      console.error("⚠️ ATENCAO: GOOGLE_PLAY_SERVICE_ACCOUNT_JSON nao esta configurada. " +
        "Compras pelo app Android NAO serao ativadas nem confirmadas (o Google reembolsa em 3 dias).");
    } else {
      // A variavel existir nao prova que funciona: um caractere faltando na
      // colagem quebra a chave, e so descobririamos na primeira compra. Aqui
      // o servidor pede um token ao Google logo ao ligar e diz no log se deu.
      getGooglePlayAccessToken()
        .then(function(){ console.log("✅ Chave do Google Play valida: o servidor consegue conferir compras do app Android."); })
        .catch(function(e){ console.error("⚠️ ATENCAO: a chave do Google Play esta configurada mas NAO funciona:", e.message); });
    }
    console.log("   DB:", pool?"PostgreSQL":"memória");
  });
});
