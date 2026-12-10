// Teste de regressao da ORDEM DE CARGA da tela de auditoria.
//
// O defeito que este teste tranca: a tabela era desenhada antes de
// `fechamentosPorInep` chegar da API. Com o mapa vazio, toda escola ja
// fechada era pintada como "Fechar montagem". Quem abria a tela via tudo
// pendente; ao fechar a primeira escola a lista recarregava e todas as
// anteriores apareciam fechadas de uma vez - a queixa "marca tudo e depois
// some tudo".
//
// Aqui duplicatas.js roda fora do navegador, com window/document/fetch de
// mentira e massa sintetica. Conferimos a PRIMEIRA pintura do tbody:
//   INEP 11111111 -> fechado no banco  -> tem selo, nao tem botao
//   INEP 22222222 -> nao fechado       -> tem botao, nao tem selo
//
// Rodar:  node tests/teste_render_auditoria.js
// Saida 0 = passou.

const fs = require('fs'), vm = require('vm'), path = require('path');

const RAIZ = path.join(__dirname, '..');
const ALVO = process.argv[2] || path.join(RAIZ, 'static', 'duplicatas.js');
const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture_auditoria.json'), 'utf8'));

// --- navegador de mentira, so o bastante para o arquivo carregar ---------
const els = {};
const novoEl = () => ({
    innerHTML: '', value: '', textContent: '', hidden: false, disabled: false,
    classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, checked: false,
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
    closest: () => null, focus() {}, appendChild() {}, style: {},
});
global.window = { PAINEL_MODO: 'auditoria', location: {} };
global.document = {
    getElementById: (id) => els[id] || (els[id] = novoEl()),
    addEventListener: (ev, fn) => { global.__ready = fn; },
    querySelectorAll: () => [], querySelector: () => null,
};
global.alert = () => {};
global.fetch = async (url) => {
    const u = String(url);
    const corpo =
        u.includes('/envios')         ? fx.envios :
        u.includes('/fechamentos')    ? fx.fechamentos :
        u.includes('/documentos')     ? fx.documentos :
        u.includes('/motivos')        ? fx.motivos :
        u.includes('/api/auditoria/') ? fx.detalhe : {};
    return { ok: true, status: 200, json: async () => corpo };
};

vm.runInThisContext(fs.readFileSync(ALVO, 'utf8'), { filename: ALVO });

// Recorta o bloco de UMA escola dentro da coluna de documentacao. O INEP
// tambem aparece na coluna "de"/"para", entao a ancora precisa ser a classe
// doc-inep: sem isso o recorte cai na celula errada e o teste passa a toa.
function blocoDaEscola(html, inep) {
    const ancora = `<div class="doc-inep">${inep}</div>`;
    const i = html.indexOf(ancora);
    if (i < 0) return null;
    const prox = html.indexOf('<div class="doc-escola">', i);
    return html.slice(i, prox > i ? prox : i + 1500);
}

(async () => {
    await global.__ready();                       // dispara a inicializacao
    const html = els['tbody'].innerHTML;
    const fechados = new Set((fx.fechamentos.fechamentos || []).map(f => String(f.inep)));

    let erros = 0;
    for (const lado of ['escola_a', 'escola_b']) {
        const inep = String(fx.detalhe.pares[0][lado].inep);
        const estaFechada = fechados.has(inep);
        const bloco = blocoDaEscola(html, inep);
        if (bloco === null) {
            console.log(`  INEP ${inep}: nao achei o bloco doc-inep no tbody`);
            erros++; continue;
        }
        const selo  = bloco.includes('fechada em');
        const botao = bloco.includes('Fechar montagem');
        const ok = estaFechada ? (selo && !botao) : (!selo && botao);
        console.log(`  INEP ${inep} (${estaFechada ? 'fechada' : 'pendente'} no banco):`
                  + ` selo=${selo} botao=${botao} -> ${ok ? 'ok' : 'ERRADO'}`);
        if (!ok) erros++;
    }
    console.log(erros === 0
        ? 'OK: a primeira pintura ja reflete os fechamentos.'
        : 'FALHOU: a primeira pintura nao reflete os fechamentos.');
    process.exit(erros === 0 ? 0 : 1);
})();
