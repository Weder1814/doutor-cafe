// Confere as garantias de confiabilidade do diagnostico (criadas 08/12/2026
// depois que a MESMA folha deu aureolada numa analise e cercosporiose na
// seguinte):
//   1. mesma foto -> mesmo laudo (cache pela impressao digital da imagem);
//   2. duas leituras independentes; se discordarem, o laudo mostra a duvida,
//      escolhe sempre a mesma hipotese e so recomenda o que serve para as duas;
//   3. texto revisado: acentos, "dose exata", "cobre curativo", unidades,
//      potassio x magnesio, fase coerente com o estagio.
// Rodar antes de cada push que mexa no diagnostico:
//   node teste-confiabilidade.js
var fs = require("fs");
var path = require("path");
var vm = require("vm");

function achar(nomes) {
  for (var d of [__dirname, path.join(__dirname, "..")])
    for (var n of nomes) { var a = path.join(d, n); if (fs.existsSync(a)) return a; }
  return null;
}
var aSrv = achar(["server.js", "server_10.js"]);
if (!aSrv) { console.error("Nao encontrei o servidor."); process.exit(1); }
var srv = fs.readFileSync(aSrv, "utf8");

var falhas = 0, ok = 0;
function confere(cond, msg) {
  if (cond) { ok++; console.log("  ok   " + msg); }
  else { falhas++; console.log("  FALHA " + msg); }
}

// ── Carrega as funcoes de verdade do servidor, sem subir o servidor ──
function fatiaObjeto(inicio) {
  var i = srv.indexOf(inicio);
  if (i === -1) return null;
  var a = srv.indexOf("{", i), prof = 0;
  for (var k = a; k < srv.length; k++) {
    if (srv[k] === "{") prof++;
    else if (srv[k] === "}") { prof--; if (prof === 0) return srv.slice(i, k + 1) + ";"; }
  }
  return null;
}
var iBloco = srv.indexOf("// ── CONFIABILIDADE DO DIAGNOSTICO");
var fBloco = srv.indexOf('app.post("/diagnostico", async function');
var produtos = fatiaObjeto("var PRODUTOS_POR_DIAGNOSTICO = {");

console.log("\n1. As pecas existem no servidor");
confere(iBloco > -1 && fBloco > iBloco, "bloco CONFIABILIDADE DO DIAGNOSTICO antes do /diagnostico");
confere(!!produtos, "tabela PRODUTOS_POR_DIAGNOSTICO encontrada");
if (iBloco === -1 || !produtos) { console.log("\n9. App (index.html) mostra a dúvida e os nomes com acento");
var aFe = achar(["index.html"]);
if (!aFe) console.log("  PULADO: index.html não está nesta pasta (no GitHub ele é baixado do site).");
else {
  var fe = fs.readFileSync(aFe, "utf8");
  confere(/function nomeCurto\(/.test(fe) && /magnesio:"magnésio"/.test(fe), "app tem nomeCurto (magnesio -> magnésio)");
  confere(!/d\.diagnostico\.replace\(\/_\/g," "\)/.test(fe), "app não mostra mais a chave crua do diagnóstico");
  confere(/d\.aviso_duvida/.test(fe) && /class="diag-duvida"/.test(fe), "app mostra o aviso de dúvida em destaque");
  confere(/d\.duvida_com\?/.test(fe), "resumo do topo mostra '(ou outra doença?)' quando há dúvida");
  confere(/function avisarServidor\(/.test(fe), "app avisa o servidor quando algo dá errado no celular");
  confere(/relogioAnaliseToda/.test(fe) && /function desistirDaAnalise\(/.test(fe), "app desiste em 45s e guarda a foto na fila (nunca spinner eterno)");
  confere(!/\}\)\.catch\(function\(\)\{\}\);\s*\}\s*ler\(\);/.test(fe), "leitura do stream não engole mais o erro em silêncio");
}

console.log("\nRESULTADO: " + ok + " ok, " + (falhas || 1) + " falha(s)"); process.exit(1); }

var ctx = { console: { log: function(){}, error: function(){}, warn: function(){} }, require: require, Map: Map, Promise: Promise, setTimeout: setTimeout, JSON: JSON, pool: null };
vm.createContext(ctx);
vm.runInContext(produtos + "\n" + srv.slice(iBloco, fBloco), ctx);

function laudo(lista) { return { diagnosticos: JSON.parse(JSON.stringify(lista)) }; }
function prod(nome) { return JSON.parse(JSON.stringify(ctx.PRODUTOS_POR_DIAGNOSTICO[nome] || [])); }
var aureo = { diagnostico: "aureolada", estagio: 3, confianca: "alta", visto: "manchas irregulares", diagnostico_diferencial: "Cercosporiose descartada com confianca alta.", acao: "Aplicar cobre.", fungicidas: prod("aureolada") };
var cerco = { diagnostico: "cercosporiose", estagio: 2, confianca: "alta", visto: "manchas", diagnostico_diferencial: "", acao: "Aplicar.", fungicidas: prod("cercosporiose") };
var mg = { diagnostico: "magnesio", estagio: 2, confianca: "media", visto: "", acao: "", fungicidas: [] };

console.log("\n2. Caso real 08/12: mesma folha, uma leitura aureolada e a outra cercosporiose");
var r1 = ctx.reconciliarLeituras(laudo([aureo, mg]), laudo([cerco, mg]));
var r2 = ctx.reconciliarLeituras(laudo([cerco, mg]), laudo([aureo, mg]));
var d1 = r1.diagnosticos[0], d2 = r2.diagnosticos[0];
confere(d1.diagnostico === "aureolada" && d2.diagnostico === "aureolada", "as duas ordens mostram a MESMA doenca (aureolada) — nada de sorteio");
confere(d1.duvida_com === "cercosporiose" && d2.duvida_com === "cercosporiose", "o laudo registra a outra hipotese (duvida_com)");
confere(d1.confianca === "media", "confianca alta rebaixada para media quando as leituras discordam");
confere(/n[aã]o bateram/i.test(d1.aviso_duvida || "") && /de perto/i.test(d1.aviso_duvida || ""), "aviso explica a duvida e pede foto de perto");
confere(d1.diagnostico_diferencial === d1.aviso_duvida, "texto velho 'descartada com confianca alta' substituido pelo aviso");
var nomes = (d1.fungicidas || []).map(function(f){ return f.nome; }).join(" | ");
confere(/Cobre/i.test(nomes), "recomenda o cobre (serve para as duas)");
confere(!/Tebuconazol|Ciproconazol|Difenoconazol|Azoxistrobina/i.test(nomes), "NAO recomenda sistemico/triazol na duvida (nao faz efeito em bacteria)");
confere(r1.leituras_concordaram === false, "marca que as leituras nao concordaram");

console.log("\n3. Leituras que concordam");
var a = ctx.reconciliarLeituras(laudo([Object.assign({}, cerco, { estagio: 2, confianca: "alta" })]), laudo([Object.assign({}, cerco, { estagio: 3, confianca: "media" })]));
confere(a.diagnosticos[0].diagnostico === "cercosporiose" && !a.diagnosticos[0].duvida_com, "mesma doenca: sem aviso de duvida");
confere(a.diagnosticos[0].estagio === 3, "estagio fica o MAIOR das duas leituras (2 e 3 -> 3)");
confere(a.diagnosticos[0].confianca === "media", "confianca fica a MENOR (alta + media -> media)");
var b = ctx.reconciliarLeituras(laudo([cerco]), laudo([cerco]));
confere(b.diagnosticos[0].confianca === "alta", "alta + alta continua alta");

console.log("\n4. Uma leitura achou doenca, a outra nao");
var c1 = ctx.reconciliarLeituras(laudo([mg]), laudo([cerco, mg]));
var c2 = ctx.reconciliarLeituras(laudo([cerco, mg]), laudo([mg]));
confere(c1.diagnosticos[0].diagnostico === "cercosporiose" && c2.diagnosticos[0].diagnostico === "cercosporiose", "na duvida, a doenca NUNCA some do laudo (nas duas ordens)");
confere(c1.diagnosticos[0].confianca === "media", "e aparece com confianca media");
var semL2 = ctx.reconciliarLeituras(laudo([cerco]), null);
confere(semL2.diagnosticos[0].diagnostico === "cercosporiose", "se a 2a leitura falhar, segue com a 1a");

console.log("\n5. Revisao do texto (frases reais dos laudos de 08/12)");
var t1 = ctx.revisarTexto("Aplicar Oxicloreto de Cobre 840WP na dose exata de 4-4.5kg/hectare para controle imediato da aureolada. Este produto atua como protetor e curativo sobre a bacteria.");
confere(!/dose exata/i.test(t1), "remove 'dose exata'  -> " + t1.slice(0, 90));
confere(/4-4,5 kg\/ha/.test(t1), "4-4.5kg/hectare vira 4-4,5 kg/ha");
confere(!/curativ/i.test(t1), "cobre deixa de ser chamado de curativo");
confere(/bactéria/.test(t1), "bacteria -> bactéria");
var t2 = ctx.revisarTexto("Lavoura com cercosporiose em estagio inicial e deficiencia de magnesio. O controle da doenca deve ser feito com fungicida protetor e sistemico, enquanto a correcao nutricional sera realizada via solo. Esta combinaçao e segura pois o cobre e um protetor que pode ser misturado ao sistematico triazol. Realizar analise de solo, calcario dolomitico, talhao, modulo. Tebuconazol 200SC (0.75-1L/hectare).");
["estágio", "deficiência", "magnésio", "doença", "sistêmico", "correção", "combinação", "análise", "calcário", "dolomítico", "talhão", "módulo", "0,75-1 L/ha"].forEach(function(p){ confere(t2.indexOf(p) > -1, "contem '" + p + "'"); });
confere(!/sistematico/i.test(t2), "'sistematico' corrigido");
confere(/Oxicloreto/.test(ctx.revisarTexto("oxycloretato de cobre")) === false && /oxicloreto/.test(ctx.revisarTexto("oxycloretato de cobre")), "oxycloretato -> oxicloreto");
confere(ctx.revisarTexto("NAO aplique") === "NÃO aplique", "respeita MAIUSCULAS (NAO -> NÃO)");
confere(ctx.revisarTexto("Tebuconazol 200SC") === "Tebuconazol 200SC", "nao mexe na formulacao do produto (200SC)");
// 10/12/2026: frases reais dos laudos de 10/12
confere(ctx.revisarTexto("Não recomende potássio, pois o excesso atrapalha a absorcao do magnésio.") === "Evite aumentar o potássio, pois o excesso atrapalha a absorção do magnésio.", "regra do prompt vira conselho ao produtor ('Evite aumentar o potássio') e absorcao -> absorção");
confere(/periódica/.test(ctx.revisarTexto("análise foliar/solo periodica")), "periodica -> periódica");
confere(ctx.revisarTexto("oxychloride de cobre") === "oxicloreto de cobre", "palavra em inglês (oxychloride) vira oxicloreto");
confere(/cúprico/.test(ctx.revisarTexto("protetor cuprico")) && /Metílico/.test(ctx.revisarTexto("Tiofanato Metilico")), "cuprico -> cúprico, Metilico -> Metílico");

console.log("\n6. Potassio x magnesio no mesmo laudo");
var km = ctx.revisarTextosDiagnostico(laudo([Object.assign({}, aureo, { acao: "Aplicar cobre. Reforçar o manejo de adubação potássica, pois plantas com deficiência de K são mais suscetíveis. Monitorar." }), mg]));
confere(!/Refor[cç]ar o manejo de aduba[cç][aã]o pot[aá]ssica/i.test(km.diagnosticos[0].acao), "frase 'reforçar adubação potássica' removida quando falta magnésio");
confere(/atrapalha a absorção do magnésio/.test(km.diagnosticos[0].acao), "explica o antagonismo potássio x magnésio");
confere(/Monitorar/.test(km.diagnosticos[0].acao), "o resto do texto continua");
var semMg = ctx.revisarTextosDiagnostico(laudo([Object.assign({}, aureo, { acao: "Reforçar a adubação potássica." })]));
confere(/pot[aá]ssica/.test(semMg.diagnosticos[0].acao), "sem falta de magnésio, a frase de potássio fica");
confere(/kasugamicina/i.test(km.diagnosticos[0].acao), "aureolada cita a kasugamicina como alternativa ao cobre");

console.log("\n7. Plano de ação");
var pl = ctx.revisarPlano({ resumo_geral: "Presenca de aureolada em estagio avancado e deficiencia de magnesio.", urgente: "Aplicar na dose exata de 2.5kg/hectare.", em_21_dias: "", nutricao: "Aumentar o potássio na adubação. Usar calcario dolomitico.", resumo: "" }, [{ diagnostico: "aureolada", estagio: 3 }, { diagnostico: "magnesio", estagio: 2 }]);
confere(/estágio moderado/.test(pl.resumo_geral) && !/avan[cç]ado/.test(pl.resumo_geral), "estágio 3 nunca é chamado de 'avançado'");
confere(/2,5 kg\/ha/.test(pl.urgente) && !/exata/.test(pl.urgente), "plano: dose com vírgula, kg/ha e sem 'exata'");
confere(!/Aumentar o potássio/i.test(pl.nutricao) && /calcário dolomítico/.test(pl.nutricao), "plano: tira 'aumentar potássio' quando falta magnésio e acentua");
var pl5 = ctx.revisarPlano({ resumo_geral: "Ferrugem em estágio avançado." }, [{ diagnostico: "ferrugem", estagio: 5 }]);
confere(/avançado/.test(pl5.resumo_geral), "estágio 5 continua 'avançado'");

console.log("\n8. Ligações no servidor (o que os endpoints realmente fazem)");
function corpoRota(rota) {
  var i = srv.indexOf('app.post("' + rota + '"'); if (i === -1) return "";
  var j = srv.indexOf("\napp.", i + 10); return srv.slice(i, j === -1 ? undefined : j);
}
var rDiag = corpoRota("/diagnostico"), rJson = corpoRota("/diagnostico-json"), rPlano = corpoRota("/plano-acao");
confere(/lerCacheLaudo\(chaveCache\)/.test(rDiag) && /gravarCacheLaudo\(chaveCache/.test(rDiag), "/diagnostico: mesma foto devolve o laudo guardado");
confere(/lerFotoUmaVez\(/.test(rDiag) && /reconciliarLeituras\(/.test(rDiag), "/diagnostico: faz a 2a leitura e compara");
confere((rDiag.match(/visivelAoVivo/g)||[]).length >= 3, "/diagnostico: prévia ao vivo passa pelo filtro visivelAoVivo (parcial e completa)");
var fVis = srv.slice(srv.indexOf("function visivelAoVivo"), srv.indexOf("function resultadoValido"));
confere(fVis.length > 0 && !/DOENCAS_CONFUSAVEIS/.test(fVis), "prévia de mancha foliar NÃO é mais segurada (10/12: o produtor achava que o app travou)");
var mEsp = srv.match(/var ESPERA_MAX_VERIFICACAO_MS = (\d+)/);
confere(mEsp && +mEsp[1] <= 5000, "espera pela 2a leitura é curta (<= 5s depois da 1a)");
confere(/catch\(eFim\)/.test(rDiag), "/diagnostico: erro no fim ainda manda o laudo e fecha a conexão (sem spinner eterno)");
confere(/app\.post\("\/log-cliente"/.test(srv), "servidor recebe o aviso de erro do celular (/log-cliente)");
confere(/index:idxVisivel/.test(rDiag), "/diagnostico: índice da prévia conta só os cards enviados (sem card duplicado)");
confere(/revisarTextosDiagnostico\(/.test(rDiag), "/diagnostico: revisa o texto antes de enviar");
confere(/Promise\.all\(/.test(rJson) && /reconciliarLeituras\(/.test(rJson) && /lerCacheLaudo\(/.test(rJson), "/diagnostico-json: cache + duas leituras + comparação");
confere(!/DOSE EXATA/.test(rPlano), "/plano-acao: não manda mais 'DOSE EXATA' ao modelo");
confere(/duvida_com/.test(rPlano) && /produtosParaDuvida\(/.test(rPlano), "/plano-acao: em dúvida, só produtos que servem para as duas");
confere(/revisarPlano\(/.test(rPlano) && /lerCacheLaudo\(chavePlano\)/.test(rPlano), "/plano-acao: revisa o texto e repete o plano para o mesmo laudo");
confere(/CREATE TABLE IF NOT EXISTS cache_laudo/.test(srv), "tabela cache_laudo criada no boot");
confere(/laudoGuardado = revisarTextosDiagnostico\(laudoGuardado\)/.test(rDiag) && /planoGuardado = revisarPlano\(/.test(rPlano), "laudo e plano do cache passam pela revisão de texto atual");
confere(!/refaca a analise|acinzentado classico da cercosporiose nao esta/.test(srv), "textos das travas com acento (refaça a análise, clássico, não está)");

console.log("\n9. App (index.html) mostra a dúvida e os nomes com acento");
var aFe = achar(["index.html"]);
if (!aFe) console.log("  PULADO: index.html não está nesta pasta (no GitHub ele é baixado do site).");
else {
  var fe = fs.readFileSync(aFe, "utf8");
  confere(/function nomeCurto\(/.test(fe) && /magnesio:"magnésio"/.test(fe), "app tem nomeCurto (magnesio -> magnésio)");
  confere(!/d\.diagnostico\.replace\(\/_\/g," "\)/.test(fe), "app não mostra mais a chave crua do diagnóstico");
  confere(/d\.aviso_duvida/.test(fe) && /class="diag-duvida"/.test(fe), "app mostra o aviso de dúvida em destaque");
  confere(/d\.duvida_com\?/.test(fe), "resumo do topo mostra '(ou outra doença?)' quando há dúvida");
  confere(/function avisarServidor\(/.test(fe), "app avisa o servidor quando algo dá errado no celular");
  confere(/relogioAnaliseToda/.test(fe) && /function desistirDaAnalise\(/.test(fe), "app desiste em 45s e guarda a foto na fila (nunca spinner eterno)");
  confere(!/\}\)\.catch\(function\(\)\{\}\);\s*\}\s*ler\(\);/.test(fe), "leitura do stream não engole mais o erro em silêncio");
}

console.log("\nRESULTADO: " + ok + " ok, " + falhas + " falha(s)");
process.exit(falhas ? 1 : 0);
